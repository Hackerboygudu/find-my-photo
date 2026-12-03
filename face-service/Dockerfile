FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 INSIGHTFACE_HOME=/models

# insightface compiles a small Cython extension; opencv needs libglib
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential g++ libglib2.0-0 libgl1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt

# Download the model into the image so containers start fast and offline.
# (See the licence note at the top of app.py before using this commercially.)
ARG FACE_MODEL=buffalo_l
RUN python -c "from insightface.app import FaceAnalysis; \
fa = FaceAnalysis(name='${FACE_MODEL}', providers=['CPUExecutionProvider'], allowed_modules=['detection','recognition']); \
fa.prepare(ctx_id=-1, det_size=(640, 640))"

COPY app.py .
EXPOSE 8000
# One worker process: the model is large. Scale by running more replicas.
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
