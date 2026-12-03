// Background worker: processes uploaded photos (hash -> derivatives -> face detection -> index)
// and performs housekeeping. Run as its own process (`npm run worker`) or inside the API
// when RUN_WORKER_IN_API=true. Any number of workers can run in parallel (SKIP LOCKED queue).
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { pool, q, tx } from './db.js';
import * as storage from './storage.js';
import { buildDerivatives } from './lib/images.js';
import { detectFaces } from './lib/faceClient.js';
import { runMigrations } from './lib/migrate.js';
import { randomToken, sleep, vec } from './lib/util.js';

const STALE_MINUTES = 10;

async function claim(limit) {
  const { rows } = await q(
    `UPDATE photos SET status = 'processing', locked_at = now(), attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM photos
         WHERE (status = 'queued' AND run_after <= now())
            OR (status = 'processing' AND locked_at < now() - make_interval(mins => $2) AND attempts < $3)
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT $1)
      RETURNING id, album_id, original_key, original_name, attempts`,
    [limit, STALE_MINUTES, config.maxAttempts]
  );
  return rows;
}

async function markDuplicate(photo) {
  await q(`UPDATE photos SET status = 'duplicate', last_error = 'Identical to a photo already in this album', locked_at = NULL WHERE id = $1`, [photo.id]);
  await q('INSERT INTO pending_deletions (key) VALUES ($1) ON CONFLICT DO NOTHING', [photo.original_key]);
}

async function processPhoto(photo) {
  const started = Date.now();
  const original = await storage.getObjectBuffer(photo.original_key);

  // 1) Never process the same image twice in an album: content hash + unique index.
  const sha = crypto.createHash('sha256').update(original).digest('hex');
  try {
    await q('UPDATE photos SET sha256 = $2 WHERE id = $1', [photo.id, sha]);
  } catch (err) {
    if (err.code === '23505') {
      await markDuplicate(photo);
      console.log(`[worker] duplicate skipped ${photo.original_name}`);
      return;
    }
    throw err;
  }

  // 2) Thumbnails/preview (the original stays untouched in storage).
  const d = await buildDerivatives(original);
  const rand = randomToken(12);
  const thumbKey = `derivatives/${photo.album_id}/${photo.id}/${rand}-thumb.webp`;
  const previewKey = `derivatives/${photo.album_id}/${photo.id}/${rand}-preview.webp`;
  await Promise.all([
    storage.putObject(thumbKey, d.thumb, 'image/webp'),
    storage.putObject(previewKey, d.preview, 'image/webp'),
  ]);

  // 3) Face detection + embeddings.
  const result = await detectFaces(d.faceInput, 'photo');
  const imgW = result.width || 1;
  const imgH = result.height || 1;

  // 4) Persist atomically; re-processing replaces any older faces for this photo (idempotent).
  const saved = await tx(async (c) => {
    const upd = await c.query(
      `UPDATE photos SET status = 'ready', thumb_key = $2, preview_key = $3, width = $4, height = $5,
              face_count = $6, processed_at = now(), last_error = NULL, locked_at = NULL
        WHERE id = $1 AND status = 'processing' RETURNING id`,
      [photo.id, thumbKey, previewKey, d.width, d.height, result.faces.length]
    );
    if (!upd.rowCount) return false; // photo was deleted/replaced while we worked
    await c.query('DELETE FROM faces WHERE photo_id = $1', [photo.id]);
    for (const f of result.faces) {
      const [x1, y1, x2, y2] = f.bbox;
      await c.query(
        'INSERT INTO faces (photo_id, album_id, embedding, bbox, det_score) VALUES ($1, $2, $3::vector, $4, $5)',
        [photo.id, photo.album_id, vec(f.embedding), [x1 / imgW, y1 / imgH, x2 / imgW, y2 / imgH], f.det_score]
      );
    }
    await c.query('UPDATE albums SET cover_photo_id = $2 WHERE id = $1 AND cover_photo_id IS NULL', [photo.album_id, photo.id]);
    return true;
  });

  if (!saved) {
    await storage.deleteKeys([thumbKey, previewKey]).catch(() => {});
    return;
  }
  console.log(`[worker] ready ${photo.original_name} (${result.faces.length} faces, ${Date.now() - started}ms)`);
}

async function handleFailure(photo, err) {
  if (err.transient) {
    // Face service down etc: try again later without burning an attempt.
    console.warn(`[worker] transient error for ${photo.original_name}: ${err.message}`);
    await q(
      `UPDATE photos SET status = 'queued', attempts = GREATEST(attempts - 1, 0), run_after = now() + interval '60 seconds',
              last_error = $2, locked_at = NULL WHERE id = $1 AND status = 'processing'`,
      [photo.id, err.message.slice(0, 500)]
    );
    return;
  }
  const exhausted = err.permanent || photo.attempts >= config.maxAttempts;
  console.error(`[worker] ${exhausted ? 'FAILED' : 'retrying'} ${photo.original_name}: ${err.message}`);
  if (exhausted) {
    await q(`UPDATE photos SET status = 'failed', last_error = $2, locked_at = NULL WHERE id = $1 AND status = 'processing'`, [
      photo.id,
      err.message.slice(0, 500),
    ]);
  } else {
    await q(
      `UPDATE photos SET status = 'queued', run_after = now() + make_interval(secs => $3), last_error = $2, locked_at = NULL
        WHERE id = $1 AND status = 'processing'`,
      [photo.id, err.message.slice(0, 500), photo.attempts * 30]
    );
  }
}

async function maintenance() {
  // Guest data: sessions (and their matches / links) expire automatically.
  await q('DELETE FROM guest_sessions WHERE expires_at < now()');
  await q('DELETE FROM download_links WHERE expires_at < now()');
  await q(`DELETE FROM search_events WHERE created_at < now() - interval '2 days'`);

  // Uploads that never completed.
  await q(
    `WITH s AS (DELETE FROM photos WHERE status = 'uploading' AND created_at < now() - interval '24 hours'
                RETURNING original_key, replacement_key)
     INSERT INTO pending_deletions (key)
     SELECT k FROM s, LATERAL (VALUES (s.original_key), (s.replacement_key)) v(k) WHERE k IS NOT NULL
     ON CONFLICT DO NOTHING`
  );

  // Jobs that kept crashing the worker.
  await q(
    `UPDATE photos SET status = 'failed', last_error = 'Processing timed out', locked_at = NULL
      WHERE status = 'processing' AND locked_at < now() - make_interval(mins => $1) AND attempts >= $2`,
    [STALE_MINUTES, config.maxAttempts]
  );

  // Delete storage objects of removed photos/albums.
  for (;;) {
    const { rows } = await q('SELECT key FROM pending_deletions ORDER BY created_at LIMIT 1000');
    if (!rows.length) break;
    const keys = rows.map((r) => r.key);
    await storage.deleteKeys(keys);
    await q('DELETE FROM pending_deletions WHERE key = ANY($1)', [keys]);
    if (rows.length < 1000) break;
  }
}

export function startWorker() {
  let stopping = false;
  let running = 0;
  let lastMaintenance = 0;

  const loop = (async () => {
    console.log(`[worker] started (concurrency ${config.workerConcurrency})`);
    while (!stopping) {
      let claimed = 0;
      try {
        if (Date.now() - lastMaintenance > 5 * 60 * 1000) {
          lastMaintenance = Date.now();
          await maintenance().catch((e) => console.error('[worker] maintenance error:', e.message));
        }
        const free = config.workerConcurrency - running;
        if (free > 0) {
          const jobs = await claim(free);
          claimed = jobs.length;
          for (const job of jobs) {
            running += 1;
            processPhoto(job)
              .catch((err) => handleFailure(job, err).catch((e) => console.error('[worker] failure handler error:', e.message)))
              .finally(() => { running -= 1; });
          }
        }
      } catch (err) {
        console.error('[worker] loop error:', err.message);
      }
      await sleep(claimed ? 200 : 1500);
    }
    const deadline = Date.now() + 30000;
    while (running > 0 && Date.now() < deadline) await sleep(250);
  })();

  return async function stop() {
    stopping = true;
    await loop;
  };
}

// Run directly: node src/worker.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    if (config.autoMigrate) await runMigrations();
    if (config.ensureBucket) await storage.ensureBucket().catch((e) => console.warn('[worker] ensureBucket:', e.message));
    const stop = startWorker();
    const shutdown = async () => {
      console.log('[worker] shutting down...');
      await stop();
      await pool.end();
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
