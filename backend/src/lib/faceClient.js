import { config } from '../config.js';

/**
 * Calls the face service (face-service/app.py).
 * Returns { width, height, faces: [{ bbox:[x1,y1,x2,y2] (pixels), det_score, embedding:number[512] }] }
 * Errors are tagged: err.transient (retry later) or err.permanent (don't retry).
 */
export async function detectFaces(jpegBuffer, mode = 'photo') {
  let res;
  try {
    const form = new FormData();
    form.append('image', new Blob([jpegBuffer], { type: 'image/jpeg' }), 'image.jpg');
    form.append('mode', mode);
    res = await fetch(`${config.face.url}/detect`, {
      method: 'POST',
      body: form,
      headers: config.face.token ? { Authorization: `Bearer ${config.face.token}` } : {},
      signal: AbortSignal.timeout(config.face.timeoutMs),
    });
  } catch (err) {
    const e = new Error(`Face service unreachable: ${err.message}`);
    e.transient = true;
    throw e;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const e = new Error(`Face service responded ${res.status}: ${text.slice(0, 200)}`);
    if (res.status >= 500 || res.status === 429) e.transient = true;
    else e.permanent = true;
    throw e;
  }
  return res.json();
}
