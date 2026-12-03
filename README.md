# ENGINEERS PHOTOGRAPHY: AI Wedding Photo Finder

Photographers upload a wedding's photos once. Every album gets a QR code. Guests scan it, take a selfie, and instantly get a private gallery of every photo they appear in, downloadable as the **untouched original files**.

## Architecture

```
Browser ──► API (Node/Express) ──► PostgreSQL + pgvector   (metadata, face index, QR, sessions)
   │            │  └──────────────► Face service (Python, InsightFace)  detect + 512-d embeddings
   │            └─ presigned URLs
   └──────────► Object storage (S3 / R2 / RustFS)   originals (private) + thumbnails/previews
Worker (Node) ◄── Postgres job queue (SKIP LOCKED) ── hashes, thumbnails, face detection, indexing
```

| Requirement | How it is done |
|---|---|
| Bulk upload of thousands | Browser uploads **directly to storage** via presigned URLs (4 parallel, 100-file batches, per-file retry, progress bar, cancel/retry). Photos never pass through the API. |
| Originals untouched | Stored byte-for-byte. Downloads are 5-minute presigned links to the original (forced download, original filename). ZIPs use *store* mode (no recompression, metadata intact) and split into parts above 3.5 GB. |
| Thumbnails / CDN | Worker makes a 640px WebP thumb and a 2048px WebP preview. Set `CDN_BASE_URL` to serve those via a CDN. Originals are never CDN-served. |
| Face AI | InsightFace `buffalo_l` (RetinaFace-class detector + ArcFace). Large photos are also scanned in 4 overlapping tiles so small faces in **group shots** are found. Up to 3 selfies per search to cover angles/lighting. |
| Fast search | Exact cosine search over the album's faces in pgvector, scoped per album. Thousands of photos return in well under a second. |
| No duplicate processing | SHA-256 per photo + unique index per album. Duplicates are flagged, skipped and removable. Re-processing replaces faces (idempotent). |
| Scalable background work | Postgres queue, any number of workers (`docker compose up --scale worker=3`), retries with backoff, crash recovery, face-service outage tolerance. |
| QR codes | Random token per album, error-correction level H. PNG and printable A4 PDF. Disable or regenerate (old code dies immediately). Valid regardless of photo count. |
| Privacy | Selfie held in memory only, never saved. Embeddings never leave the server. Guest results expire (24 h default). "Keep my search" is opt-in (30 days). One-tap *Delete my face-search data*. Explicit consent required before any search. |
| Security | bcrypt admin login with lockout and rate limit, httpOnly SameSite=Strict cookie, CSRF header and origin check, strict CSP, no-referrer, private bucket, per-IP selfie-search rate limit (DB-backed), optional album passcode and expiry, album on/off, downloads on/off. |

## Quick start (local, Docker)

```bash
cp .env.example .env        # set JWT_SECRET, POSTGRES_PASSWORD, MINIO_ROOT_PASSWORD, ADMIN_EMAIL, ADMIN_PASSWORD
docker compose up --build
```

Open http://localhost:3000 (site) and http://localhost:3000/admin (dashboard). The first start downloads/builds the face model into the image, which takes a few minutes.

1. Sign in with `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
2. **New wedding album** → fill in the names/date → **Upload** photos.
3. Watch AI processing progress at the top of the album. When it says *Album ready*, open **QR code & sharing** to download the PNG/PDF.
4. Scan the QR with a phone (or open the link) and try *Find My Photos*.

To test QR scanning from a phone, set `PUBLIC_BASE_URL` and `S3_PUBLIC_ENDPOINT` to your computer's LAN address (e.g. `http://192.168.1.20:3000` and `:9000`). The selfie camera needs **HTTPS** on most phones outside localhost, so use a tunnel or a real domain.

## Production

* **Domain + HTTPS** are required (reverse proxy such as Caddy/nginx/Cloudflare). Set `PUBLIC_BASE_URL=https://yourdomain`, `NODE_ENV=production`, `TRUST_PROXY=1` (so rate limiting sees real client IPs).
* **Storage**: use AWS S3 / Cloudflare R2 / Backblaze B2. Keep the bucket **private**. Set `S3_*` variables (R2: set `S3_ENDPOINT`). The app applies a CORS rule allowing `PUT` from your site; if your provider rejects that call, add the rule manually (AllowedOrigins = your site, Methods PUT/GET/HEAD, Headers `*`).
* **CDN**: put a CDN in front of the bucket restricted to the `derivatives/` prefix only, then set `CDN_BASE_URL`. Never expose `originals/`.
* **Database**: any Postgres 14+ with the `vector` extension (Neon, Supabase, RDS, pgvector image). Set `DATABASE_URL` (+ `DATABASE_SSL=true` if needed). Migrations run automatically.
* **Workers**: run one or more `node src/worker.js` processes (`RUN_WORKER_IN_API=true` runs one inside the API for tiny setups). The face service is the heavy part: roughly 1 to 2 s per photo on a modern CPU core, much faster with a GPU (`onnxruntime-gpu`). 5,000 photos finish in about an hour on one CPU worker, or minutes with several replicas or a GPU.
* **Hero image**: drop your own wedding photo at `frontend/assets/hero.jpg` and it replaces the default gradient backdrop.
* **Backups**: back up Postgres and the bucket. Face data can always be rebuilt by re-queuing photos.

## Tuning accuracy

`FACE_MATCH_THRESHOLD` (default `0.40` cosine similarity): raise to `0.45` for fewer false matches; lower to `0.35` to catch hard angles. Guests can add up to three selfies from different angles.

## Important notes

* **Face model licence.** InsightFace's pretrained models are licensed for **non-commercial research**. A commercial studio must license them or replace the engine. The platform only depends on the HTTP contract of `face-service/app.py`, so any engine returning the same JSON (512-d normalised embeddings) works. Change the `vector(512)` size in the migration if the embedding size differs.
* **Biometric law.** Face fingerprints are biometric data in many jurisdictions (India's DPDP Act, GDPR, Illinois BIPA, etc.). The app collects explicit consent, deletes selfies immediately and expires data, but you should add your own privacy policy and confirm your legal obligations with the couple/guests.
* Admin accounts: create or reset with `cd backend && npm run create-admin -- you@example.com 'long-password'`.

## Layout

```
backend/        Express API, worker, migrations, scripts
face-service/   FastAPI + InsightFace
frontend/       Static site: index.html, album.html (guest), admin/ (dashboard)
docker-compose.yml  .env.example
```
