import express from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import archiver from 'archiver';
import rateLimit from 'express-rate-limit';
import { q, tx } from '../db.js';
import { config } from '../config.js';
import * as storage from '../storage.js';
import { detectFaces } from '../lib/faceClient.js';
import { normalizeSelfie } from '../lib/images.js';
import { signAlbumAccess, verifyAlbumAccess } from '../lib/auth.js';
import {
  asyncH, httpError, isUuid, uuidList, cleanStr, sha256, hmac, randomToken, vec, flag, uniqueNamer,
} from '../lib/util.js';

export const publicRouter = express.Router();

const TOKEN_RE = /^[A-Za-z0-9_-]{8,40}$/;
const MIN_SELFIE_SCORE = 0.6;

const upload = multer({
  storage: multer.memoryStorage(), // selfies live only in memory and are never written anywhere
  limits: { fileSize: 12 * 1024 * 1024, files: 3, fields: 10 },
  fileFilter: (_req, file, cb) =>
    /^image\//.test(file.mimetype) ? cb(null, true) : cb(httpError(415, 'Please upload an image file.')),
});

// ------------------------------------------------------------------ helpers
async function loadAlbum(token) {
  if (!TOKEN_RE.test(String(token))) throw httpError(404, 'This album is not available right now.', 'ALBUM_UNAVAILABLE');
  const { rows: [a] } = await q(
    `SELECT a.* FROM qr_codes qr JOIN albums a ON a.id = qr.album_id WHERE qr.token = $1 AND qr.status = 'active'`,
    [token]
  );
  const expired = a?.access_expires_at && new Date(a.access_expires_at) < new Date();
  if (!a || !a.access_enabled || expired) throw httpError(404, 'This album is not available right now.', 'ALBUM_UNAVAILABLE');
  return a;
}

const hasAlbumAccess = (req, album) =>
  !album.passcode_hash || verifyAlbumAccess(req.get('x-album-access') || '', album.id);

function requireAlbumAccess(req, album) {
  if (!hasAlbumAccess(req, album)) throw httpError(401, 'Please enter the album passcode.', 'PASSCODE_REQUIRED');
}

async function albumStats(albumId) {
  const { rows: [c] } = await q(
    `SELECT count(*) FILTER (WHERE status = 'ready') AS ready,
            count(*) FILTER (WHERE status IN ('uploading','queued','processing')) AS pending
       FROM photos WHERE album_id = $1`,
    [albumId]
  );
  return c;
}

async function coverUrl(album) {
  const { rows: [r] } = await q(
    `SELECT preview_key FROM photos WHERE album_id = $1 AND status = 'ready' ORDER BY (id = $2::uuid) DESC, created_at LIMIT 1`,
    [album.id, album.cover_photo_id]
  );
  return storage.derivativeUrl(r?.preview_key);
}

async function publicAlbumInfo(req, album) {
  const stats = await albumStats(album.id);
  const unlocked = hasAlbumAccess(req, album);
  return {
    title: album.title,
    brideName: album.bride_name,
    groomName: album.groom_name,
    eventDate: album.event_date,
    venue: album.venue || '',
    description: album.description || '',
    passcodeRequired: Boolean(album.passcode_hash),
    unlocked,
    coverUrl: unlocked ? await coverUrl(album) : null,
    photoCount: stats.ready,
    pendingCount: stats.pending,
    downloadsEnabled: album.allow_downloads,
    sessionHours: config.sessionHours,
    retainDays: config.retainDays,
  };
}

async function checkSearchRate(req, albumId) {
  const ipHash = hmac(config.jwtSecret, String(req.ip)).slice(0, 32);
  const { rows: [r] } = await q(
    `SELECT count(*) AS c FROM search_events WHERE ip_hash = $1 AND album_id = $2 AND created_at > now() - interval '1 hour'`,
    [ipHash, albumId]
  );
  if (r.c >= config.searchesPerHour) {
    throw httpError(429, 'You have searched many times in the last hour. Please wait a little and try again.', 'RATE_LIMITED');
  }
  await q('INSERT INTO search_events (ip_hash, album_id) VALUES ($1, $2)', [ipHash, albumId]);
}

/** Exact cosine search over this album's face index. Returns [{ photoId, sim }] best first. */
async function searchFaces(albumId, embeddings) {
  const best = new Map();
  for (const emb of embeddings) {
    const { rows } = await q(
      `SELECT photo_id, MAX(sim) AS sim FROM (
         SELECT f.photo_id, 1 - (f.embedding <=> $1::vector) AS sim FROM faces f WHERE f.album_id = $2
       ) t WHERE sim >= $3 GROUP BY photo_id`,
      [vec(emb), albumId, config.face.matchThreshold]
    );
    for (const r of rows) {
      const s = Number(r.sim);
      if (!best.has(r.photo_id) || best.get(r.photo_id) < s) best.set(r.photo_id, s);
    }
  }
  return [...best]
    .map(([photoId, sim]) => ({ photoId, sim }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, config.maxMatches);
}

async function storeMatches(client, sessionId, matches) {
  if (!matches.length) return;
  await client.query(
    `INSERT INTO guest_matches (session_id, photo_id, similarity)
     SELECT $1::uuid, t.pid, t.sim FROM unnest($2::uuid[], $3::real[]) AS t(pid, sim)`,
    [sessionId, matches.map((m) => m.photoId), matches.map((m) => m.sim)]
  );
}

const faceArea = (f) => Math.max(0, f.bbox[2] - f.bbox[0]) * Math.max(0, f.bbox[3] - f.bbox[1]);

// ------------------------------------------------------------------ site / featured / contact
publicRouter.get('/site', (_req, res) => res.json({ ...config.site, sessionHours: config.sessionHours, retainDays: config.retainDays }));

publicRouter.get('/featured', asyncH(async (_req, res) => {
  const { rows } = await q(
    `SELECT a.title, a.bride_name, a.groom_name, a.event_date, (a.passcode_hash IS NOT NULL) AS locked, qr.token,
            cp.thumb_key,
            (SELECT count(*) FROM photos p WHERE p.album_id = a.id AND p.status = 'ready') AS photo_count
       FROM albums a
       JOIN qr_codes qr ON qr.album_id = a.id AND qr.status = 'active'
       LEFT JOIN photos cp ON cp.id = COALESCE(a.cover_photo_id,
            (SELECT x.id FROM photos x WHERE x.album_id = a.id AND x.status = 'ready' ORDER BY x.created_at LIMIT 1))
      WHERE a.is_featured AND a.access_enabled AND (a.access_expires_at IS NULL OR a.access_expires_at > now())
      ORDER BY a.event_date DESC NULLS LAST, a.created_at DESC
      LIMIT 12`
  );
  const albums = await Promise.all(rows.map(async (r) => ({
    token: r.token,
    title: r.title,
    brideName: r.bride_name,
    groomName: r.groom_name,
    eventDate: r.event_date,
    locked: r.locked,
    photoCount: r.photo_count,
    coverUrl: r.locked ? null : await storage.derivativeUrl(r.thumb_key),
  })));
  res.json({ albums });
}));

const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many messages from this device. Please try again later.' },
});

publicRouter.post('/contact', contactLimiter, asyncH(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot: bots fill this in
  const name = cleanStr(b.name, { required: true, max: 120, label: 'Name' });
  const email = cleanStr(b.email, { required: true, max: 200, label: 'Email' });
  const phone = cleanStr(b.phone, { max: 40 });
  const message = cleanStr(b.message, { required: true, max: 3000, label: 'Message' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'Please enter a valid email address.');
  await q('INSERT INTO contact_messages (name, email, phone, message) VALUES ($1, $2, $3, $4)', [name, email, phone || null, message]);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ album landing / passcode
publicRouter.get('/albums/:token', asyncH(async (req, res) => {
  const album = await loadAlbum(req.params.token);
  q(`UPDATE qr_codes SET scan_count = scan_count + 1 WHERE token = $1`, [req.params.token]).catch(() => {});
  res.json(await publicAlbumInfo(req, album));
}));

const unlockLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please try again in a few minutes.' },
});

publicRouter.post('/albums/:token/unlock', unlockLimiter, asyncH(async (req, res) => {
  const album = await loadAlbum(req.params.token);
  if (!album.passcode_hash) return res.json({ accessToken: null });
  const ok = await bcrypt.compare(String(req.body?.passcode || ''), album.passcode_hash);
  if (!ok) throw httpError(401, 'That passcode is not correct.', 'BAD_PASSCODE');
  res.json({ accessToken: signAlbumAccess(album.id) });
}));

// ------------------------------------------------------------------ selfie search
publicRouter.post('/albums/:token/search', upload.array('selfie', 3), asyncH(async (req, res) => {
  const album = await loadAlbum(req.params.token);
  requireAlbumAccess(req, album);
  if (!flag(req.body?.consent)) {
    throw httpError(400, 'Please agree to the facial matching notice to continue.', 'CONSENT_REQUIRED');
  }
  const retain = flag(req.body?.retain);
  const files = req.files || [];
  if (!files.length) throw httpError(400, 'Please add a selfie first.');
  await checkSearchRate(req, album.id);

  const embeddings = [];
  const warnings = [];
  for (const file of files) {
    const jpeg = await normalizeSelfie(file.buffer);
    let result;
    try {
      result = await detectFaces(jpeg, 'selfie');
    } catch (err) {
      console.error('[search] face service error:', err.message);
      throw httpError(503, 'Face matching is temporarily unavailable. Please try again in a minute.', 'FACE_SERVICE_DOWN');
    }
    const faces = (result.faces || []).filter((f) => f.det_score >= MIN_SELFIE_SCORE).sort((a, b) => faceArea(b) - faceArea(a));
    if (!faces.length) continue;
    if (faces.length > 1 && !warnings.length) warnings.push('We found more than one face in your selfie and used the most prominent one.');
    embeddings.push(faces[0].embedding);
  }
  if (!embeddings.length) {
    throw httpError(422, 'We could not find a clear face in your selfie. Try a well-lit, front-facing photo without sunglasses or heavy filters.', 'NO_FACE');
  }

  const matches = await searchFaces(album.id, embeddings);
  const token = randomToken(32);
  const ttlMs = (retain ? config.retainDays * 24 : config.sessionHours) * 3600 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs);

  await tx(async (c) => {
    const { rows: [s] } = await c.query(
      `INSERT INTO guest_sessions (token_hash, album_id, retain_consent, embeddings, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id`,
      [sha256(token), album.id, retain, retain ? JSON.stringify(embeddings) : null, expiresAt]
    );
    await storeMatches(c, s.id, matches);
  });

  const stats = await albumStats(album.id);
  res.json({ sessionToken: token, total: matches.length, retain, expiresAt, pendingCount: stats.pending, warnings });
}));

// ------------------------------------------------------------------ guest session (header: X-Guest-Session)
const sessionRouter = express.Router();
publicRouter.use('/session', sessionRouter);

sessionRouter.param('photoId', (_req, _res, next, id) => (isUuid(id) ? next() : next(httpError(404, 'Not found.'))));

sessionRouter.use(asyncH(async (req, _res, next) => {
  const token = req.get('x-guest-session') || '';
  const expired = () => httpError(401, 'Your search session has expired. Please upload a selfie again.', 'SESSION_EXPIRED');
  if (!token || token.length > 100) throw expired();
  const { rows: [s] } = await q(
    `SELECT gs.id, gs.album_id, gs.retain_consent, gs.embeddings, gs.expires_at,
            a.title, a.bride_name, a.groom_name, a.event_date, a.venue, a.allow_downloads, a.access_enabled, a.access_expires_at
       FROM guest_sessions gs JOIN albums a ON a.id = gs.album_id
      WHERE gs.token_hash = $1 AND gs.expires_at > now()`,
    [sha256(token)]
  );
  const albumGone = !s || !s.access_enabled || (s.access_expires_at && new Date(s.access_expires_at) < new Date());
  if (albumGone) throw expired();
  req.guest = s;
  next();
}));

const matchTotal = async (sessionId) => {
  const { rows: [r] } = await q(
    `SELECT count(*) AS c FROM guest_matches gm JOIN photos p ON p.id = gm.photo_id WHERE gm.session_id = $1 AND p.status = 'ready'`,
    [sessionId]
  );
  return r.c;
};

sessionRouter.get('/me', asyncH(async (req, res) => {
  const g = req.guest;
  const stats = await albumStats(g.album_id);
  res.json({
    album: { title: g.title, brideName: g.bride_name, groomName: g.groom_name, eventDate: g.event_date, venue: g.venue || '' },
    total: await matchTotal(g.id),
    retain: g.retain_consent,
    expiresAt: g.expires_at,
    pendingCount: stats.pending,
    downloadsEnabled: g.allow_downloads,
  });
}));

sessionRouter.get('/photos', asyncH(async (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 48));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const { rows } = await q(
    `SELECT p.id, p.original_name, p.size_bytes, p.width, p.height, p.thumb_key, p.preview_key
       FROM guest_matches gm JOIN photos p ON p.id = gm.photo_id
      WHERE gm.session_id = $1 AND p.status = 'ready'
      ORDER BY gm.similarity DESC, p.id
      LIMIT $2 OFFSET $3`,
    [req.guest.id, limit, (page - 1) * limit]
  );
  const photos = await Promise.all(rows.map(async (r) => ({
    id: r.id,
    name: r.original_name,
    size: r.size_bytes,
    width: r.width,
    height: r.height,
    thumbUrl: await storage.derivativeUrl(r.thumb_key),
    previewUrl: await storage.derivativeUrl(r.preview_key),
  })));
  res.json({ total: await matchTotal(req.guest.id), page, limit, photos });
}));

function requireDownloads(req) {
  if (!req.guest.allow_downloads) throw httpError(403, 'Downloads are turned off for this album.', 'DOWNLOADS_DISABLED');
}

// One original photo, straight from private storage via a 5-minute link. The bytes are never re-encoded.
sessionRouter.post('/photos/:photoId/download', asyncH(async (req, res) => {
  requireDownloads(req);
  const { rows: [p] } = await q(
    `SELECT p.original_key, p.original_name FROM guest_matches gm JOIN photos p ON p.id = gm.photo_id
      WHERE gm.session_id = $1 AND p.id = $2 AND p.status = 'ready'`,
    [req.guest.id, req.params.photoId]
  );
  if (!p) throw httpError(404, 'Photo not found.');
  res.json({ url: await storage.presignOriginalDownload(p.original_key, p.original_name), filename: p.original_name });
}));

// Several photos (or all) -> one or more temporary ZIP links. Parts keep each ZIP under ~3.5 GB for compatibility.
sessionRouter.post('/zip-link', asyncH(async (req, res) => {
  requireDownloads(req);
  const wanted = req.body?.photoIds === undefined || req.body?.photoIds === null ? null : uuidList(req.body.photoIds, 5000);
  const { rows } = await q(
    `SELECT p.id, p.size_bytes FROM guest_matches gm JOIN photos p ON p.id = gm.photo_id
      WHERE gm.session_id = $1 AND p.status = 'ready' AND ($2::uuid[] IS NULL OR p.id = ANY($2))
      ORDER BY gm.similarity DESC, p.id`,
    [req.guest.id, wanted]
  );
  if (!rows.length) throw httpError(404, 'No photos to download.');

  const parts = [];
  let cur = { ids: [], bytes: 0 };
  for (const r of rows) {
    if (cur.ids.length && (cur.ids.length >= config.zipMaxPhotos || cur.bytes + r.size_bytes > config.zipMaxBytes)) {
      parts.push(cur);
      cur = { ids: [], bytes: 0 };
    }
    cur.ids.push(r.id);
    cur.bytes += r.size_bytes;
  }
  parts.push(cur);

  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    const token = randomToken(32);
    const label = parts.length > 1 ? `part-${i + 1}-of-${parts.length}` : 'photos';
    await q(
      'INSERT INTO download_links (token_hash, session_id, photo_ids, label, expires_at) VALUES ($1, $2, $3::uuid[], $4, $5)',
      [sha256(token), req.guest.id, parts[i].ids, label, expiresAt]
    );
    out.push({ url: `/api/public/zip/${token}`, count: parts[i].ids.length, bytes: parts[i].bytes, part: i + 1 });
  }
  res.json({ parts: out });
}));

// Re-run the search with the face fingerprint the guest agreed to keep (e.g. after more photos were processed).
sessionRouter.post('/refresh', asyncH(async (req, res) => {
  const g = req.guest;
  if (!g.retain_consent || !Array.isArray(g.embeddings) || !g.embeddings.length) {
    throw httpError(400, 'Refreshing needs the option to keep your face search for later. Please upload a selfie again.', 'NO_RETAINED_DATA');
  }
  await checkSearchRate(req, g.album_id);
  const matches = await searchFaces(g.album_id, g.embeddings);
  await tx(async (c) => {
    await c.query('DELETE FROM guest_matches WHERE session_id = $1', [g.id]);
    await storeMatches(c, g.id, matches);
  });
  res.json({ total: matches.length });
}));

// "Delete my face-search data": removes the session, matches, download links and any retained fingerprint.
sessionRouter.delete('/', asyncH(async (req, res) => {
  await q('DELETE FROM guest_sessions WHERE id = $1', [req.guest.id]);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ ZIP streaming (token in the URL is the secret)
publicRouter.get('/zip/:token', asyncH(async (req, res) => {
  const gone = () => res.status(410).type('text/plain').send('This download link has expired. Go back to your photos and tap download again.');
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(req.params.token)) return gone();
  const { rows: [link] } = await q(
    `SELECT dl.photo_ids, dl.label, a.title, a.allow_downloads, a.access_enabled, a.access_expires_at
       FROM download_links dl
       JOIN guest_sessions gs ON gs.id = dl.session_id
       JOIN albums a ON a.id = gs.album_id
      WHERE dl.token_hash = $1 AND dl.expires_at > now() AND gs.expires_at > now()`,
    [sha256(req.params.token)]
  );
  const albumGone = !link || !link.allow_downloads || !link.access_enabled || (link.access_expires_at && new Date(link.access_expires_at) < new Date());
  if (albumGone) return gone();

  const { rows: photos } = await q(
    `SELECT id, original_key, original_name, created_at FROM photos
      WHERE id = ANY($1::uuid[]) AND status = 'ready' ORDER BY array_position($1::uuid[], id)`,
    [link.photo_ids]
  );
  if (!photos.length) return gone();

  const slug = String(link.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'wedding';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="engineers-photography-${slug}-${link.label}.zip"`);
  res.setHeader('Cache-Control', 'private, no-store');

  // JPEG/PNG/WebP are already compressed: STORE (no recompression) keeps the original bytes and metadata intact and is fast.
  const archive = archiver('zip', { store: true });
  let aborted = false;
  const abort = () => {
    if (aborted) return;
    aborted = true;
    archive.abort();
  };
  res.on('close', () => { if (!res.writableFinished) abort(); });
  archive.on('warning', (err) => console.warn('[zip] warning:', err.message));
  archive.on('error', (err) => { console.error('[zip] error:', err.message); abort(); res.destroy(err); });
  archive.pipe(res);

  const nameFor = uniqueNamer();
  try {
    for (const p of photos) {
      if (aborted) return;
      let body;
      try {
        body = await storage.getObjectStream(p.original_key);
      } catch (err) {
        console.error(`[zip] could not read ${p.id}:`, err.message);
        continue;
      }
      const entryDone = new Promise((resolve, reject) => {
        archive.once('entry', resolve);
        body.once('error', reject);
      });
      archive.append(body, { name: nameFor(p.original_name), date: p.created_at });
      await entryDone;
    }
    await archive.finalize();
  } catch (err) {
    console.error('[zip] failed:', err.message);
    abort();
    res.destroy(err);
  }
}));
