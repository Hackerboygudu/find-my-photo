"""
Face detection + embedding service for ENGINEERS PHOTOGRAPHY.

POST /detect  (multipart: image=<jpeg/png>, mode=photo|selfie)
  -> { "width": int, "height": int,
       "faces": [ { "bbox": [x1, y1, x2, y2], "det_score": float, "embedding": [512 floats, L2-normalised] } ] }

Engine: InsightFace (RetinaFace-class detector + ArcFace embeddings, 512-d).
NOTE: InsightFace's pretrained models are licensed for NON-COMMERCIAL research use. A commercial studio
must obtain a licence from the InsightFace authors or swap this service for a commercially licensed
engine. The HTTP contract above is the only thing the rest of the platform depends on.
"""
import hmac
import logging
import os
import threading
from typing import List, Optional

import cv2
import numpy as np
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from insightface.app import FaceAnalysis

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("face-service")

TOKEN = os.getenv("FACE_SERVICE_TOKEN", "")
MODEL_NAME = os.getenv("FACE_MODEL", "buffalo_l")
DET_SIZE = int(os.getenv("FACE_DET_SIZE", "1024"))
MIN_DET_SCORE = float(os.getenv("FACE_MIN_DET_SCORE", "0.55"))
MIN_FACE_PX = int(os.getenv("FACE_MIN_PX", "40"))
TILING = os.getenv("FACE_TILING", "1") == "1"
TILING_MIN_SIDE = int(os.getenv("FACE_TILING_MIN_SIDE", "1600"))
MAX_BYTES = int(os.getenv("FACE_MAX_IMAGE_MB", "25")) * 1024 * 1024

app = FastAPI(title="ENGINEERS PHOTOGRAPHY face service", docs_url=None, redoc_url=None)

_face_app: Optional[FaceAnalysis] = None
_lock = threading.Lock()  # one inference at a time per process; scale with more replicas / GPUs


def _providers() -> List[str]:
    try:
        import onnxruntime as ort

        available = ort.get_available_providers()
        if "CUDAExecutionProvider" in available:
            return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    except Exception:  # pragma: no cover
        pass
    return ["CPUExecutionProvider"]


@app.on_event("startup")
def load_model() -> None:
    global _face_app
    providers = _providers()
    log.info("Loading %s with providers %s (det_size=%s)", MODEL_NAME, providers, DET_SIZE)
    fa = FaceAnalysis(name=MODEL_NAME, providers=providers, allowed_modules=["detection", "recognition"])
    fa.prepare(ctx_id=0 if providers[0].startswith("CUDA") else -1, det_size=(DET_SIZE, DET_SIZE))
    _face_app = fa
    log.info("Model ready")


def _check_auth(authorization: Optional[str]) -> None:
    if not TOKEN:
        return
    expected = f"Bearer {TOKEN}"
    if not authorization or not hmac.compare_digest(authorization, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")


def _iou(a, b) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0:
        return 0.0
    area_a = (a[2] - a[0]) * (a[3] - a[1])
    area_b = (b[2] - b[0]) * (b[3] - b[1])
    return inter / (area_a + area_b - inter)


def _merge(faces: list, iou_threshold: float = 0.4) -> list:
    """Drop duplicate detections of the same face (full image pass + tile passes). Highest score wins."""
    kept: list = []
    for f in sorted(faces, key=lambda x: x["det_score"], reverse=True):
        if all(_iou(f["bbox"], k["bbox"]) < iou_threshold for k in kept):
            kept.append(f)
    return kept


def _to_dict(face, dx: int = 0, dy: int = 0) -> dict:
    x1, y1, x2, y2 = [float(v) for v in face.bbox]
    return {
        "bbox": [x1 + dx, y1 + dy, x2 + dx, y2 + dy],
        "det_score": float(face.det_score),
        "embedding": [float(v) for v in face.normed_embedding],
    }


def _touches_inner_edge(b, tw, th, x0, y0, w, h, margin=4) -> bool:
    """A face cut by an internal tile border is partial and would give a poor embedding: skip it."""
    x1, y1, x2, y2 = b
    return (
        (x0 > 0 and x1 <= margin)
        or (y0 > 0 and y1 <= margin)
        or (x0 + tw < w and x2 >= tw - margin)
        or (y0 + th < h and y2 >= th - margin)
    )


def _analyse(img: np.ndarray, tiling: bool) -> list:
    h, w = img.shape[:2]
    found = [_to_dict(f) for f in _face_app.get(img)]

    # Group photos: small faces get lost when a big image is shrunk to the detector size,
    # so also scan four overlapping tiles at higher effective resolution.
    if tiling and max(h, w) >= TILING_MIN_SIDE:
        tw, th = int(w * 0.625), int(h * 0.625)
        for y0 in (0, h - th):
            for x0 in (0, w - tw):
                tile = np.ascontiguousarray(img[y0 : y0 + th, x0 : x0 + tw])
                for f in _face_app.get(tile):
                    if _touches_inner_edge([float(v) for v in f.bbox], tw, th, x0, y0, w, h):
                        continue
                    found.append(_to_dict(f, x0, y0))

    good = [
        f
        for f in found
        if f["det_score"] >= MIN_DET_SCORE
        and min(f["bbox"][2] - f["bbox"][0], f["bbox"][3] - f["bbox"][1]) >= MIN_FACE_PX
    ]
    merged = _merge(good)
    merged.sort(key=lambda f: (f["bbox"][2] - f["bbox"][0]) * (f["bbox"][3] - f["bbox"][1]), reverse=True)
    return merged


@app.get("/healthz")
def healthz():
    if _face_app is None:
        raise HTTPException(status_code=503, detail="model not loaded")
    return {"ok": True, "model": MODEL_NAME}


@app.post("/detect")
def detect(
    image: UploadFile = File(...),
    mode: str = Form("photo"),
    authorization: Optional[str] = Header(default=None),
):
    _check_auth(authorization)
    if _face_app is None:
        raise HTTPException(status_code=503, detail="model not loaded")

    data = image.file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="image too large")
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail="could not decode image")

    h, w = img.shape[:2]
    with _lock:
        faces = _analyse(img, tiling=TILING and mode != "selfie")
    return {"width": int(w), "height": int(h), "faces": faces}
