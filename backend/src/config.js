// Central configuration. Everything comes from environment variables (see .env.example).
const env = process.env;

const num = (key, fallback) => {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
  return n;
};
const bool = (key, fallback = false) => {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};
const need = (key) => {
  const v = env[key];
  if (!v) throw new Error(`Missing required environment variable: ${key}`);
  return v;
};
const originOf = (u) => {
  try { return new URL(u).origin; } catch { return null; }
};

const port = num('PORT', 3000);
const publicBaseUrl = (env.PUBLIC_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, '');

const jwtSecret = need('JWT_SECRET');
if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters long');

const region = env.S3_REGION || 'us-east-1';
const bucket = need('S3_BUCKET');
const s3Endpoint = env.S3_ENDPOINT || '';
const s3PublicEndpoint = env.S3_PUBLIC_ENDPOINT || '';
const cdnBaseUrl = (env.CDN_BASE_URL || '').replace(/\/+$/, '');
const usingAwsDefault = !(s3PublicEndpoint || s3Endpoint);

// Origins the browser is allowed to load images from / PUT uploads to (used for the CSP header).
const storageOrigins = [
  ...new Set(
    [
      originOf(cdnBaseUrl),
      originOf(s3PublicEndpoint || s3Endpoint),
      usingAwsDefault ? `https://${bucket}.s3.${region}.amazonaws.com` : null,
      usingAwsDefault ? `https://s3.${region}.amazonaws.com` : null,
      ...(env.CSP_EXTRA_ORIGINS || '').split(',').map((s) => s.trim()),
    ].filter(Boolean)
  ),
];

export const config = {
  env: env.NODE_ENV || 'development',
  isProd: env.NODE_ENV === 'production',
  port,
  publicBaseUrl,
  secureCookies: publicBaseUrl.startsWith('https://'),
  trustProxy: env.TRUST_PROXY ?? (env.NODE_ENV === 'production' ? '1' : 'false'),
  jwtSecret,

  databaseUrl: need('DATABASE_URL'),
  databaseSsl: bool('DATABASE_SSL', false),
  dbPoolMax: num('DB_POOL_MAX', 10),
  autoMigrate: bool('AUTO_MIGRATE', true),

  runWorkerInApi: bool('RUN_WORKER_IN_API', false),
  ensureBucket: bool('ENSURE_BUCKET', true),

  admin: { email: (env.ADMIN_EMAIL || '').trim().toLowerCase(), password: env.ADMIN_PASSWORD || '' },

  s3: {
    endpoint: s3Endpoint,
    publicEndpoint: s3PublicEndpoint,
    region,
    bucket,
    accessKeyId: need('S3_ACCESS_KEY_ID'),
    secretAccessKey: need('S3_SECRET_ACCESS_KEY'),
    forcePathStyle: bool('S3_FORCE_PATH_STYLE', Boolean(s3Endpoint)),
  },
  cdnBaseUrl,
  storageOrigins,

  face: {
    url: (env.FACE_SERVICE_URL || 'http://localhost:8000').replace(/\/+$/, ''),
    token: env.FACE_SERVICE_TOKEN || '',
    timeoutMs: num('FACE_TIMEOUT_MS', 120000),
    // Cosine similarity needed to call two faces "the same person" (ArcFace embeddings).
    matchThreshold: num('FACE_MATCH_THRESHOLD', 0.4),
  },

  maxUploadBytes: num('MAX_UPLOAD_MB', 100) * 1024 * 1024,
  workerConcurrency: Math.max(1, num('WORKER_CONCURRENCY', 2)),
  maxAttempts: 3,

  sessionHours: num('SESSION_HOURS', 24),
  retainDays: num('RETAIN_DAYS', 30),
  searchesPerHour: num('SEARCHES_PER_HOUR', 30),
  publicRateLimit: num('PUBLIC_RATE_LIMIT', 1500),
  maxMatches: num('MAX_MATCHES', 5000),
  zipMaxPhotos: Math.max(1, num('ZIP_MAX_PHOTOS', 500)),
  // Keep each ZIP below 4 GB so it opens everywhere without ZIP64 quirks; larger selections are split into parts.
  zipMaxBytes: Math.floor(num('ZIP_MAX_GB', 3.5) * 1024 * 1024 * 1024),

  pdfFontPath: env.PDF_FONT_PATH || '',

  site: {
    name: env.SITE_NAME || 'ENGINEERS PHOTOGRAPHY',
    email: env.SITE_EMAIL || '',
    phone: env.SITE_PHONE || '',
    whatsapp: env.SITE_WHATSAPP || '',
    instagram: env.SITE_INSTAGRAM || '',
    address: env.SITE_ADDRESS || '',
  },
};
