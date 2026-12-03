import crypto from 'node:crypto';

export const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.expose = true;
  return err;
}

export const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
export const hmac = (secret, v) => crypto.createHmac('sha256', secret).update(v).digest('hex');
export const randomToken = (bytes = 9) => crypto.randomBytes(bytes).toString('base64url');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** pgvector text literal for a number[] */
export const vec = (arr) => `[${arr.join(',')}]`;

export const isUuid = (v) =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

export function uuidList(arr, max = 1000) {
  if (!Array.isArray(arr) || arr.length === 0 || arr.length > max || !arr.every(isUuid)) {
    throw httpError(400, 'Invalid list of ids.');
  }
  return [...new Set(arr)];
}

export function cleanStr(v, { max = 255, required = false, label = 'Field' } = {}) {
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (required && !s) throw httpError(400, `${label} is required.`);
  if (s.length > max) throw httpError(400, `${label} is too long (max ${max} characters).`);
  return s;
}

export function cleanDate(v) {
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw httpError(400, 'Invalid date.');
  return s;
}

export const flag = (v) => ['true', '1', 'on', 'yes'].includes(String(v).toLowerCase());

/** RFC 6266 Content-Disposition value that is safe for any filename. */
export function contentDisposition(filename, type = 'attachment') {
  const ascii = String(filename).replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Make unique file names inside a ZIP: photo.jpg, photo (2).jpg ... */
export function uniqueNamer() {
  const seen = new Map();
  return (name) => {
    const clean = String(name || 'photo.jpg').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 200) || 'photo.jpg';
    const key = clean.toLowerCase();
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    if (n === 1) return clean;
    const dot = clean.lastIndexOf('.');
    return dot > 0 ? `${clean.slice(0, dot)} (${n})${clean.slice(dot)}` : `${clean} (${n})`;
  };
}

export const qrUrlFor = (baseUrl, token) => `${baseUrl}/a/${token}`;
