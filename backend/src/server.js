import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { pool, q } from './db.js';
import * as storage from './storage.js';
import { runMigrations } from './lib/migrate.js';
import { csrfGuard } from './lib/auth.js';
import { adminRouter } from './routes/admin.js';
import { publicRouter } from './routes/public.js';
import { startWorker } from './worker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.join(here, '..', '..', 'frontend');

const app = express();
const tp = String(config.trustProxy);
app.set('trust proxy', tp === 'false' ? false : /^\d+$/.test(tp) ? Number(tp) : tp);
app.disable('x-powered-by');

app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', ...config.storageOrigins],
        connectSrc: ["'self'", ...config.storageOrigins],
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        ...(config.secureCookies ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    // Album links contain a secret token and download links are signed: never leak them via the Referer header.
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginEmbedderPolicy: false,
  })
);
app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
  next();
});

app.use(cookieParser());
app.use(express.json({ limit: '256kb' }));

// ---- API
app.get('/healthz', async (_req, res) => {
  try {
    await q('SELECT 1');
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.publicRateLimit,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down and try again shortly.' },
});

app.use('/api/admin', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); }, csrfGuard, adminRouter);
app.use('/api/public', (req, res, next) => { if (!req.path.startsWith('/zip/')) res.setHeader('Cache-Control', 'no-store'); next(); }, publicLimiter, publicRouter);
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));

// ---- Frontend (static, no build step)
const noIndex = (res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-cache');
};
app.get('/a/:token', (_req, res) => { noIndex(res); res.sendFile(path.join(frontendDir, 'album.html')); });
app.get('/admin', (_req, res) => { noIndex(res); res.sendFile(path.join(frontendDir, 'admin', 'index.html')); });
app.get('/admin/login', (_req, res) => { noIndex(res); res.sendFile(path.join(frontendDir, 'admin', 'login.html')); });
app.use(
  express.static(frontendDir, {
    index: 'index.html',
    maxAge: '1h',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
      if (filePath.includes(`${path.sep}admin${path.sep}`)) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    },
  })
);

// ---- Errors
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = {
      LIMIT_FILE_SIZE: 'That image is too large (max 12 MB).',
      LIMIT_FILE_COUNT: 'Please upload at most 3 selfies.',
      LIMIT_UNEXPECTED_FILE: 'Unexpected upload field.',
    }[err.code] || 'Upload failed.';
    return res.status(400).json({ error: msg });
  }
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request body.' });
  const status = err.status || 500;
  if (status >= 500) console.error('[api] error:', err);
  res.status(status).json({
    error: err.expose || status < 500 ? err.message : 'Something went wrong on our side. Please try again.',
    code: err.code,
  });
});

async function bootstrapAdmin() {
  const { rows: [{ c }] } = await q('SELECT count(*) AS c FROM admins');
  if (c > 0) return;
  const { email, password } = config.admin;
  if (!email || !password) {
    console.warn('[admin] No admin account exists yet. Set ADMIN_EMAIL and ADMIN_PASSWORD, or run: npm run create-admin');
    return;
  }
  if (password.length < 10) {
    console.warn('[admin] ADMIN_PASSWORD must be at least 10 characters; admin was not created.');
    return;
  }
  await q('INSERT INTO admins (email, password_hash) VALUES ($1, $2)', [email, await bcrypt.hash(password, 12)]);
  console.log(`[admin] created admin account ${email}`);
}

async function main() {
  if (config.autoMigrate) await runMigrations();
  if (config.ensureBucket) await storage.ensureBucket().catch((e) => console.warn('[storage] ensureBucket:', e.message));
  await bootstrapAdmin();

  const stopWorker = config.runWorkerInApi ? startWorker() : null;
  const server = app.listen(config.port, () => console.log(`[api] ${config.site.name} listening on ${config.publicBaseUrl} (port ${config.port})`));
  server.requestTimeout = 0; // ZIP downloads and large uploads can take a long time
  server.keepAliveTimeout = 65000;

  const shutdown = async () => {
    console.log('[api] shutting down...');
    server.close();
    if (stopWorker) await stopWorker();
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
