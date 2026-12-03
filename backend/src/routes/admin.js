import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import QRCode from 'qrcode';
import PDFDocument from 'pdfkit';
import { q, tx } from '../db.js';
import { config } from '../config.js';
import * as storage from '../storage.js';
import { requireAdmin, signAdmin, setAdminCookie, clearAdminCookie } from '../lib/auth.js';
import {
  asyncH, httpError, isUuid, uuidList, cleanStr, cleanDate, randomToken, qrUrlFor, flag,
} from '../lib/util.js';

export const adminRouter = express.Router();

const ALLOWED_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

adminRouter.param('id', (_req, _res, next, id) => (isUuid(id) ? next() : next(httpError(404, 'Not found.'))));
adminRouter.param('photoId', (_req, _res, next, id) => (isUuid(id) ? next() : next(httpError(404, 'Not found.'))));

// ------------------------------------------------------------------ auth
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Please try again in a few minutes.' },
});

adminRouter.post('/login', loginLimiter, asyncH(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const { rows: [admin] } = await q('SELECT * FROM admins WHERE email = $1', [email]);
  if (admin?.locked_until && new Date(admin.locked_until) > new Date()) {
    throw httpError(429, 'Too many failed attempts. This account is locked for 15 minutes.');
  }
  const ok = await bcrypt.compare(password, admin?.password_hash || DUMMY_HASH);
  if (!admin || !ok) {
    if (admin) {
      await q(
        `UPDATE admins SET
           failed_attempts = CASE WHEN failed_attempts + 1 >= 8 THEN 0 ELSE failed_attempts + 1 END,
           locked_until = CASE WHEN failed_attempts + 1 >= 8 THEN now() + interval '15 minutes' ELSE locked_until END
         WHERE id = $1`,
        [admin.id]
      );
    }
    throw httpError(401, 'Invalid email or password.');
  }
  await q('UPDATE admins SET failed_attempts = 0, locked_until = NULL WHERE id = $1', [admin.id]);
  setAdminCookie(res, signAdmin(admin));
  res.json({ ok: true, email: admin.email });
}));

adminRouter.post('/logout', (_req, res) => {
  clearAdminCookie(res);
  res.json({ ok: true });
});

// Everything below requires a signed-in admin.
adminRouter.use(requireAdmin);

adminRouter.get('/me', (req, res) => res.json({ email: req.admin.email }));

adminRouter.post('/change-password', asyncH(async (req, res) => {
  const current = String(req.body?.currentPassword || '');
  const next = String(req.body?.newPassword || '');
  if (next.length < 10) throw httpError(400, 'New password must be at least 10 characters.');
  const { rows: [admin] } = await q('SELECT * FROM admins WHERE id = $1', [req.admin.id]);
  if (!admin || !(await bcrypt.compare(current, admin.password_hash))) throw httpError(400, 'Current password is incorrect.');
  await q('UPDATE admins SET password_hash = $2 WHERE id = $1', [admin.id, await bcrypt.hash(next, 12)]);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ helpers
const COUNTS_SQL = `
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE status <> 'duplicate')                  AS total,
           count(*) FILTER (WHERE status = 'ready')                       AS ready,
           count(*) FILTER (WHERE status = 'uploading')                   AS uploading,
           count(*) FILTER (WHERE status IN ('queued','processing'))      AS processing,
           count(*) FILTER (WHERE status = 'failed')                      AS failed,
           count(*) FILTER (WHERE status = 'duplicate')                   AS duplicates,
           COALESCE(sum(size_bytes) FILTER (WHERE status <> 'duplicate'), 0) AS bytes,
           COALESCE(sum(face_count), 0)                                   AS faces
      FROM photos WHERE album_id = a.id) c ON true
  LEFT JOIN qr_codes qr ON qr.album_id = a.id AND qr.status = 'active'
  LEFT JOIN photos cp ON cp.id = COALESCE(a.cover_photo_id,
        (SELECT x.id FROM photos x WHERE x.album_id = a.id AND x.status = 'ready' ORDER BY x.created_at LIMIT 1))`;

const ALBUM_SELECT = `SELECT a.*, c.total, c.ready, c.uploading, c.processing, c.failed, c.duplicates, c.bytes, c.faces,
       qr.token AS qr_token, qr.scan_count AS qr_scans, cp.thumb_key AS cover_thumb_key FROM albums a ${COUNTS_SQL}`;

async function mapAlbum(r) {
  return {
    id: r.id,
    title: r.title,
    brideName: r.bride_name,
    groomName: r.groom_name,
    eventDate: r.event_date,
    venue: r.venue || '',
    description: r.description || '',
    accessEnabled: r.access_enabled,
    hasPasscode: Boolean(r.passcode_hash),
    accessExpiresAt: r.access_expires_at,
    allowDownloads: r.allow_downloads,
    isFeatured: r.is_featured,
    coverPhotoId: r.cover_photo_id,
    coverUrl: await storage.derivativeUrl(r.cover_thumb_key),
    createdAt: r.created_at,
    counts: {
      total: r.total, ready: r.ready, uploading: r.uploading, processing: r.processing,
      failed: r.failed, duplicates: r.duplicates, bytes: r.bytes, faces: r.faces,
    },
    qr: {
      active: Boolean(r.qr_token),
      token: r.qr_token || null,
      url: r.qr_token ? qrUrlFor(config.publicBaseUrl, r.qr_token) : null,
      scans: r.qr_scans || 0,
    },
  };
}

async function loadAlbumRow(id) {
  const { rows: [row] } = await q(`${ALBUM_SELECT} WHERE a.id = $1`, [id]);
  if (!row) throw httpError(404, 'Album not found.');
  return row;
}

const albumBasics = async (id) => {
  const { rows: [a] } = await q('SELECT id, title, bride_name, groom_name, event_date FROM albums WHERE id = $1', [id]);
  if (!a) throw httpError(404, 'Album not found.');
  return a;
};

// SQL that moves every storage key of the selected photos into the deletion queue.
const QUEUE_KEYS_FOR_PHOTOS = `
  INSERT INTO pending_deletions (key)
  SELECT k FROM (
    SELECT original_key AS k FROM photos WHERE album_id = $1 AND id = ANY($2)
    UNION SELECT thumb_key FROM photos WHERE album_id = $1 AND id = ANY($2)
    UNION SELECT preview_key FROM photos WHERE album_id = $1 AND id = ANY($2)
    UNION SELECT replacement_key FROM photos WHERE album_id = $1 AND id = ANY($2)
  ) t WHERE k IS NOT NULL ON CONFLICT DO NOTHING`;

async function deletePhotos(albumId, ids) {
  return tx(async (c) => {
    await c.query(QUEUE_KEYS_FOR_PHOTOS, [albumId, ids]);
    await c.query('UPDATE albums SET cover_photo_id = NULL WHERE id = $1 AND cover_photo_id = ANY($2)', [albumId, ids]);
    const r = await c.query('DELETE FROM photos WHERE album_id = $1 AND id = ANY($2)', [albumId, ids]);
    return r.rowCount;
  });
}

// ------------------------------------------------------------------ overview
adminRouter.get('/stats', asyncH(async (_req, res) => {
  const { rows: [s] } = await q(`
    SELECT (SELECT count(*) FROM albums)                                           AS albums,
           (SELECT count(*) FROM photos WHERE status = 'ready')                    AS ready,
           (SELECT count(*) FROM photos WHERE status IN ('queued','processing'))   AS processing,
           (SELECT count(*) FROM photos WHERE status = 'failed')                   AS failed,
           (SELECT COALESCE(sum(size_bytes), 0) FROM photos WHERE status <> 'duplicate') AS bytes,
           (SELECT count(*) FROM faces)                                            AS faces,
           (SELECT count(*) FROM contact_messages WHERE NOT is_read)               AS unread`);
  res.json(s);
}));

// ------------------------------------------------------------------ albums
adminRouter.get('/albums', asyncH(async (_req, res) => {
  const { rows } = await q(`${ALBUM_SELECT} ORDER BY a.created_at DESC`);
  res.json({ albums: await Promise.all(rows.map(mapAlbum)) });
}));

adminRouter.post('/albums', asyncH(async (req, res) => {
  const b = req.body || {};
  const data = {
    title: cleanStr(b.title, { required: true, label: 'Album name', max: 140 }),
    bride: cleanStr(b.brideName, { required: true, label: "Bride's name", max: 80 }),
    groom: cleanStr(b.groomName, { required: true, label: "Groom's name", max: 80 }),
    date: cleanDate(b.eventDate),
    venue: cleanStr(b.venue, { max: 200 }),
    description: cleanStr(b.description, { max: 2000 }),
  };
  const id = await tx(async (c) => {
    const { rows: [a] } = await c.query(
      `INSERT INTO albums (title, bride_name, groom_name, event_date, venue, description)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [data.title, data.bride, data.groom, data.date, data.venue || null, data.description || null]
    );
    await c.query('INSERT INTO qr_codes (album_id, token) VALUES ($1, $2)', [a.id, randomToken(9)]);
    return a.id;
  });
  res.status(201).json({ album: await mapAlbum(await loadAlbumRow(id)) });
}));

adminRouter.get('/albums/:id', asyncH(async (req, res) => {
  res.json({ album: await mapAlbum(await loadAlbumRow(req.params.id)) });
}));

adminRouter.patch('/albums/:id', asyncH(async (req, res) => {
  const b = req.body || {};
  await loadAlbumRow(req.params.id);
  const sets = [];
  const vals = [req.params.id];
  const add = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

  if (b.title !== undefined) add('title', cleanStr(b.title, { required: true, label: 'Album name', max: 140 }));
  if (b.brideName !== undefined) add('bride_name', cleanStr(b.brideName, { required: true, label: "Bride's name", max: 80 }));
  if (b.groomName !== undefined) add('groom_name', cleanStr(b.groomName, { required: true, label: "Groom's name", max: 80 }));
  if (b.eventDate !== undefined) add('event_date', cleanDate(b.eventDate));
  if (b.venue !== undefined) add('venue', cleanStr(b.venue, { max: 200 }) || null);
  if (b.description !== undefined) add('description', cleanStr(b.description, { max: 2000 }) || null);
  if (b.accessEnabled !== undefined) add('access_enabled', Boolean(b.accessEnabled));
  if (b.allowDownloads !== undefined) add('allow_downloads', Boolean(b.allowDownloads));
  if (b.isFeatured !== undefined) add('is_featured', Boolean(b.isFeatured));
  if (b.accessExpiresAt !== undefined) {
    const d = b.accessExpiresAt ? new Date(b.accessExpiresAt) : null;
    if (d && Number.isNaN(d.getTime())) throw httpError(400, 'Invalid expiry date.');
    add('access_expires_at', d);
  }
  if (b.clearPasscode) add('passcode_hash', null);
  else if (b.passcode) {
    const pass = cleanStr(b.passcode, { max: 64, label: 'Passcode' });
    if (pass.length < 4) throw httpError(400, 'Passcode must be at least 4 characters.');
    add('passcode_hash', await bcrypt.hash(pass, 10));
  }
  if (b.coverPhotoId !== undefined) {
    if (b.coverPhotoId === null) add('cover_photo_id', null);
    else {
      if (!isUuid(b.coverPhotoId)) throw httpError(400, 'Invalid cover photo.');
      const { rowCount } = await q(`SELECT 1 FROM photos WHERE id = $1 AND album_id = $2 AND status = 'ready'`, [b.coverPhotoId, req.params.id]);
      if (!rowCount) throw httpError(400, 'Cover photo must be a processed photo from this album.');
      add('cover_photo_id', b.coverPhotoId);
    }
  }
  if (!sets.length) throw httpError(400, 'Nothing to update.');
  await q(`UPDATE albums SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, vals);
  res.json({ album: await mapAlbum(await loadAlbumRow(req.params.id)) });
}));

adminRouter.delete('/albums/:id', asyncH(async (req, res) => {
  await albumBasics(req.params.id);
  await tx(async (c) => {
    await c.query(
      `INSERT INTO pending_deletions (key)
       SELECT k FROM (
         SELECT original_key AS k FROM photos WHERE album_id = $1
         UNION SELECT thumb_key FROM photos WHERE album_id = $1
         UNION SELECT preview_key FROM photos WHERE album_id = $1
         UNION SELECT replacement_key FROM photos WHERE album_id = $1
       ) t WHERE k IS NOT NULL ON CONFLICT DO NOTHING`,
      [req.params.id]
    );
    await c.query('DELETE FROM albums WHERE id = $1', [req.params.id]); // cascades photos, faces, QR codes, guest data
  });
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ photos
adminRouter.get('/albums/:id/photos', asyncH(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(120, Math.max(1, parseInt(req.query.limit, 10) || 60));
  const status = String(req.query.status || '');
  const statusSql = {
    ready: `status = 'ready'`,
    processing: `status IN ('queued','processing','uploading')`,
    failed: `status = 'failed'`,
    duplicate: `status = 'duplicate'`,
  }[status] || `status <> 'duplicate'`;

  const { rows: [{ total }] } = await q(`SELECT count(*) AS total FROM photos WHERE album_id = $1 AND ${statusSql}`, [req.params.id]);
  const { rows } = await q(
    `SELECT p.id, p.original_name, p.size_bytes, p.status, p.face_count, p.last_error, p.width, p.height, p.thumb_key,
            (a.cover_photo_id = p.id) AS is_cover
       FROM photos p JOIN albums a ON a.id = p.album_id
      WHERE p.album_id = $1 AND ${statusSql.replace(/status/g, 'p.status')}
      ORDER BY p.created_at, p.original_name
      LIMIT $2 OFFSET $3`,
    [req.params.id, limit, (page - 1) * limit]
  );
  const photos = await Promise.all(rows.map(async (r) => ({
    id: r.id, name: r.original_name, size: r.size_bytes, status: r.status, faces: r.face_count,
    error: r.last_error, width: r.width, height: r.height, isCover: Boolean(r.is_cover),
    thumbUrl: await storage.derivativeUrl(r.thumb_key),
  })));
  res.json({ total, page, limit, photos });
}));

// Step 1 of an upload: create rows + presigned PUT URLs so the browser uploads straight to storage.
adminRouter.post('/albums/:id/uploads/presign', asyncH(async (req, res) => {
  await albumBasics(req.params.id);
  const files = Array.isArray(req.body?.files) ? req.body.files : [];
  if (!files.length || files.length > 200) throw httpError(400, 'Send between 1 and 200 files per request.');

  const rows = [];
  const results = files.map((f) => {
    const name = cleanStr(f?.name, { max: 255 }) || 'photo';
    const ext = path.extname(name).toLowerCase();
    const type = ALLOWED_TYPES[ext];
    const size = Number(f?.size) || 0;
    if (!type) return { error: 'Only JPG, JPEG, PNG and WebP files are supported.' };
    if (size <= 0) return { error: 'File is empty.' };
    if (size > config.maxUploadBytes) return { error: `File is larger than ${Math.round(config.maxUploadBytes / 1048576)} MB.` };
    const id = crypto.randomUUID();
    const key = `originals/${req.params.id}/${id}${ext}`;
    rows.push({ id, name, type, size, key });
    return { photoId: id, contentType: type, key };
  });

  if (rows.length) {
    await q(
      `INSERT INTO photos (id, album_id, original_name, content_type, size_bytes, original_key, status)
       SELECT t.id, $2, t.name, t.type, t.size, t.key, 'uploading'
         FROM unnest($1::uuid[], $3::text[], $4::text[], $5::bigint[], $6::text[]) AS t(id, name, type, size, key)`,
      [rows.map((r) => r.id), req.params.id, rows.map((r) => r.name), rows.map((r) => r.type), rows.map((r) => r.size), rows.map((r) => r.key)]
    );
  }
  const out = await Promise.all(results.map(async (r) => {
    if (r.error) return r;
    return { photoId: r.photoId, contentType: r.contentType, url: await storage.presignPut(r.key, r.contentType) };
  }));
  res.json({ files: out });
}));

// Step 2: browser reports finished uploads; we verify they exist in storage and queue them for AI processing.
adminRouter.post('/albums/:id/uploads/complete', asyncH(async (req, res) => {
  const ids = uuidList(req.body?.photoIds, 200);
  const { rows } = await q(`SELECT id, original_key FROM photos WHERE album_id = $1 AND id = ANY($2) AND status = 'uploading'`, [req.params.id, ids]);
  let queued = 0;
  let failed = 0;
  const pool = [...rows];
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (pool.length) {
      const row = pool.pop();
      const head = await storage.headObject(row.original_key).catch(() => null);
      if (head) {
        await q(`UPDATE photos SET status = 'queued', size_bytes = $2, run_after = now() WHERE id = $1`, [row.id, head.ContentLength || 0]);
        queued += 1;
      } else {
        await q(`UPDATE photos SET status = 'failed', last_error = 'The upload did not reach storage.' WHERE id = $1`, [row.id]);
        failed += 1;
      }
    }
  }));
  res.json({ queued, failed });
}));

adminRouter.post('/albums/:id/photos/delete', asyncH(async (req, res) => {
  const ids = uuidList(req.body?.photoIds, 1000);
  res.json({ deleted: await deletePhotos(req.params.id, ids) });
}));

adminRouter.delete('/albums/:id/photos/:photoId', asyncH(async (req, res) => {
  res.json({ deleted: await deletePhotos(req.params.id, [req.params.photoId]) });
}));

adminRouter.post('/albums/:id/photos/retry-failed', asyncH(async (req, res) => {
  const r = await q(
    `UPDATE photos SET status = 'queued', attempts = 0, last_error = NULL, run_after = now()
      WHERE album_id = $1 AND status = 'failed'
        AND last_error IS DISTINCT FROM 'The upload did not reach storage.'`,
    [req.params.id]
  );
  res.json({ requeued: r.rowCount });
}));

adminRouter.post('/albums/:id/photos/delete-duplicates', asyncH(async (req, res) => {
  const { rows } = await q(`SELECT id FROM photos WHERE album_id = $1 AND status = 'duplicate'`, [req.params.id]);
  if (!rows.length) return res.json({ deleted: 0 });
  res.json({ deleted: await deletePhotos(req.params.id, rows.map((r) => r.id)) });
}));

// Replace the file of an existing photo (same photo record, new image, faces re-indexed).
adminRouter.post('/albums/:id/photos/:photoId/replace/presign', asyncH(async (req, res) => {
  const name = cleanStr(req.body?.name, { required: true, max: 255, label: 'File name' });
  const ext = path.extname(name).toLowerCase();
  const type = ALLOWED_TYPES[ext];
  const size = Number(req.body?.size) || 0;
  if (!type) throw httpError(400, 'Only JPG, JPEG, PNG and WebP files are supported.');
  if (size > config.maxUploadBytes) throw httpError(400, 'File is too large.');
  const key = `originals/${req.params.id}/${req.params.photoId}-${randomToken(6)}${ext}`;
  const r = await q(
    `UPDATE photos SET replacement_key = $3, replacement_name = $4, replacement_type = $5
      WHERE id = $2 AND album_id = $1 AND status IN ('ready','failed','duplicate') RETURNING id`,
    [req.params.id, req.params.photoId, key, name, type]
  );
  if (!r.rowCount) throw httpError(409, 'This photo cannot be replaced right now (it may still be processing).');
  res.json({ url: await storage.presignPut(key, type), contentType: type });
}));

adminRouter.post('/albums/:id/photos/:photoId/replace/complete', asyncH(async (req, res) => {
  const { rows: [p] } = await q(
    'SELECT * FROM photos WHERE id = $2 AND album_id = $1 AND replacement_key IS NOT NULL',
    [req.params.id, req.params.photoId]
  );
  if (!p) throw httpError(404, 'No replacement upload found for this photo.');
  const head = await storage.headObject(p.replacement_key);
  if (!head) throw httpError(400, 'The new file has not been uploaded yet.');
  await tx(async (c) => {
    await c.query(
      `INSERT INTO pending_deletions (key) SELECT k FROM (VALUES ($1), ($2), ($3)) v(k) WHERE k IS NOT NULL ON CONFLICT DO NOTHING`,
      [p.original_key, p.thumb_key, p.preview_key]
    );
    await c.query('DELETE FROM faces WHERE photo_id = $1', [p.id]);
    await c.query(
      `UPDATE photos SET original_key = replacement_key, original_name = replacement_name, content_type = replacement_type,
              size_bytes = $2, thumb_key = NULL, preview_key = NULL, sha256 = NULL, width = NULL, height = NULL,
              face_count = 0, attempts = 0, last_error = NULL, status = 'queued', run_after = now(),
              replacement_key = NULL, replacement_name = NULL, replacement_type = NULL
        WHERE id = $1`,
      [p.id, head.ContentLength || 0]
    );
  });
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ QR codes
adminRouter.post('/albums/:id/qr/regenerate', asyncH(async (req, res) => {
  await albumBasics(req.params.id);
  await tx(async (c) => {
    await c.query(`UPDATE qr_codes SET status = 'disabled', disabled_at = now() WHERE album_id = $1 AND status = 'active'`, [req.params.id]);
    await c.query('INSERT INTO qr_codes (album_id, token) VALUES ($1, $2)', [req.params.id, randomToken(9)]);
  });
  res.json({ album: await mapAlbum(await loadAlbumRow(req.params.id)) });
}));

adminRouter.post('/albums/:id/qr/disable', asyncH(async (req, res) => {
  await albumBasics(req.params.id);
  await q(`UPDATE qr_codes SET status = 'disabled', disabled_at = now() WHERE album_id = $1 AND status = 'active'`, [req.params.id]);
  res.json({ album: await mapAlbum(await loadAlbumRow(req.params.id)) });
}));

async function activeQr(albumId) {
  const { rows: [r] } = await q(`SELECT token FROM qr_codes WHERE album_id = $1 AND status = 'active'`, [albumId]);
  if (!r) throw httpError(404, 'This album has no active QR code. Generate a new one first.');
  return qrUrlFor(config.publicBaseUrl, r.token);
}

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'album';

function qrPng(url, width = 1200) {
  return QRCode.toBuffer(url, {
    errorCorrectionLevel: 'H',
    type: 'png',
    margin: 2,
    width,
    color: { dark: '#111111', light: '#ffffff' },
  });
}

adminRouter.get('/albums/:id/qr.png', asyncH(async (req, res) => {
  const album = await albumBasics(req.params.id);
  const url = await activeQr(req.params.id);
  const size = Math.min(3000, Math.max(300, parseInt(req.query.size, 10) || 1200));
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="qr-${slugify(album.title)}.png"`);
  res.send(await qrPng(url, size));
}));

function buildQrPdf({ album, url, png }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `QR code - ${album.title}`, Author: config.site.name } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    let serif = 'Times-Roman';
    let sans = 'Helvetica';
    if (config.pdfFontPath) {
      doc.registerFont('Custom', config.pdfFontPath);
      serif = 'Custom';
      sans = 'Custom';
    }
    const W = doc.page.width;
    const H = doc.page.height;
    const gold = '#B8923F';

    doc.rect(0, 0, W, H).fill('#FBF8F3');
    doc.rect(24, 24, W - 48, H - 48).lineWidth(1).stroke(gold);
    doc.fillColor('#14110F').font(sans).fontSize(10).text(config.site.name.toUpperCase(), 0, 70, { align: 'center', characterSpacing: 4 });
    doc.moveTo(W / 2 - 30, 98).lineTo(W / 2 + 30, 98).lineWidth(1).stroke(gold);
    doc.fillColor('#14110F').font(serif).fontSize(34).text(`${album.bride_name} & ${album.groom_name}`, 60, 130, { align: 'center', width: W - 120 });
    if (album.event_date) {
      const d = new Date(`${album.event_date}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
      doc.fillColor(gold).font(sans).fontSize(12).text(d.toUpperCase(), 0, doc.y + 10, { align: 'center', characterSpacing: 3 });
    }
    const qrSize = 330;
    doc.image(png, (W - qrSize) / 2, 270, { width: qrSize });
    doc.fillColor('#14110F').font(serif).fontSize(28).text('Scan to find your photos', 0, 625, { align: 'center' });
    doc.fillColor('#4A433D').font(sans).fontSize(11).text(
      'Open your phone camera and point it at the code. Upload a selfie and our AI will find every wedding photo you appear in.',
      100, 668, { align: 'center', width: W - 200 }
    );
    doc.fillColor('#8A8178').fontSize(9).text(url, 0, 765, { align: 'center' });
    doc.end();
  });
}

adminRouter.get('/albums/:id/qr.pdf', asyncH(async (req, res) => {
  const album = await albumBasics(req.params.id);
  const url = await activeQr(req.params.id);
  const pdf = await buildQrPdf({ album, url, png: await qrPng(url, 1400) });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `attachment; filename="qr-${slugify(album.title)}.pdf"`);
  res.send(pdf);
}));

// ------------------------------------------------------------------ contact messages
adminRouter.get('/messages', asyncH(async (_req, res) => {
  const { rows } = await q('SELECT id, name, email, phone, message, is_read, created_at FROM contact_messages ORDER BY created_at DESC LIMIT 200');
  res.json({ messages: rows.map((m) => ({ id: m.id, name: m.name, email: m.email, phone: m.phone, message: m.message, isRead: m.is_read, createdAt: m.created_at })) });
}));

adminRouter.patch('/messages/:id', asyncH(async (req, res) => {
  await q('UPDATE contact_messages SET is_read = $2 WHERE id = $1', [req.params.id, flag(req.body?.isRead ?? true)]);
  res.json({ ok: true });
}));

adminRouter.delete('/messages/:id', asyncH(async (req, res) => {
  await q('DELETE FROM contact_messages WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));
