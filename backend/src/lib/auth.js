import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { httpError } from './util.js';

const ADMIN_COOKIE = 'ep_admin';
const ADMIN_TTL_SECONDS = 12 * 60 * 60;
const siteOrigin = new URL(config.publicBaseUrl).origin;

export function signAdmin(admin) {
  return jwt.sign({ typ: 'admin', email: admin.email }, config.jwtSecret, {
    algorithm: 'HS256',
    subject: admin.id,
    expiresIn: ADMIN_TTL_SECONDS,
  });
}

export function setAdminCookie(res, token) {
  res.cookie(ADMIN_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.secureCookies,
    maxAge: ADMIN_TTL_SECONDS * 1000,
    path: '/',
  });
}

export function clearAdminCookie(res) {
  res.clearCookie(ADMIN_COOKIE, { httpOnly: true, sameSite: 'strict', secure: config.secureCookies, path: '/' });
}

export function requireAdmin(req, _res, next) {
  const token = req.cookies?.[ADMIN_COOKIE];
  if (!token) return next(httpError(401, 'Please sign in.', 'UNAUTHENTICATED'));
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    if (payload.typ !== 'admin') throw new Error('wrong token type');
    req.admin = { id: payload.sub, email: payload.email };
    return next();
  } catch {
    return next(httpError(401, 'Your session has expired. Please sign in again.', 'UNAUTHENTICATED'));
  }
}

/** CSRF defence for cookie-authenticated admin calls: custom header + same-origin check (plus SameSite=Strict cookie). */
export function csrfGuard(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('x-requested-with') !== 'ep-admin') return next(httpError(403, 'Invalid request.'));
  const origin = req.get('origin');
  if (origin && origin !== siteOrigin) return next(httpError(403, 'Invalid request origin.'));
  return next();
}

// Short-lived token proving a guest entered the album passcode.
export function signAlbumAccess(albumId) {
  return jwt.sign({ typ: 'album', aid: albumId }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '12h' });
}

export function verifyAlbumAccess(token, albumId) {
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    return p.typ === 'album' && p.aid === albumId;
  } catch {
    return false;
  }
}
