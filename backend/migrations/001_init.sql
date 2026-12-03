CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- admins
CREATE TABLE admins (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           text UNIQUE NOT NULL,
  password_hash   text NOT NULL,
  failed_attempts int  NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- albums (one per wedding)
CREATE TABLE albums (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title            text NOT NULL,
  bride_name       text NOT NULL,
  groom_name       text NOT NULL,
  event_date       date,
  venue            text,
  description      text,
  cover_photo_id   uuid,
  access_enabled   boolean NOT NULL DEFAULT true,
  passcode_hash    text,
  access_expires_at timestamptz,
  allow_downloads  boolean NOT NULL DEFAULT true,
  is_featured      boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- photos (metadata only; files live in object storage)
CREATE TABLE photos (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  album_id         uuid NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  original_name    text NOT NULL,
  content_type     text NOT NULL,
  size_bytes       bigint NOT NULL DEFAULT 0,
  original_key     text NOT NULL,
  thumb_key        text,
  preview_key      text,
  width            int,
  height           int,
  sha256           text,
  -- uploading -> queued -> processing -> ready | failed | duplicate
  status           text NOT NULL DEFAULT 'uploading'
                   CHECK (status IN ('uploading','queued','processing','ready','failed','duplicate')),
  attempts         int NOT NULL DEFAULT 0,
  last_error       text,
  face_count       int NOT NULL DEFAULT 0,
  run_after        timestamptz NOT NULL DEFAULT now(),
  locked_at        timestamptz,
  replacement_key  text,
  replacement_name text,
  replacement_type text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz
);
CREATE INDEX photos_album_status_idx ON photos (album_id, status);
CREATE INDEX photos_album_created_idx ON photos (album_id, created_at);
CREATE INDEX photos_queue_idx ON photos (run_after) WHERE status = 'queued';
CREATE INDEX photos_processing_idx ON photos (locked_at) WHERE status = 'processing';
-- The same image can only be indexed once per album (content hash). Duplicates are marked and skipped.
CREATE UNIQUE INDEX photos_album_sha_uidx ON photos (album_id, sha256)
  WHERE sha256 IS NOT NULL AND status <> 'duplicate';

-- ---------------------------------------------------------------- face index (embeddings never leave the server)
CREATE TABLE faces (
  id         bigserial PRIMARY KEY,
  photo_id   uuid NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  album_id   uuid NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  embedding  vector(512) NOT NULL,
  bbox       real[] NOT NULL,          -- x1,y1,x2,y2 as fractions of the image
  det_score  real NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Searches are scoped to one album, so an exact scan over that album's faces is fast and perfectly accurate.
CREATE INDEX faces_album_idx ON faces (album_id);
CREATE INDEX faces_photo_idx ON faces (photo_id);

-- ---------------------------------------------------------------- QR codes
CREATE TABLE qr_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  album_id    uuid NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  token       text UNIQUE NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  scan_count  int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
CREATE UNIQUE INDEX qr_one_active_per_album ON qr_codes (album_id) WHERE status = 'active';

-- ---------------------------------------------------------------- guest search sessions (no accounts)
CREATE TABLE guest_sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash     text UNIQUE NOT NULL,
  album_id       uuid NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  retain_consent boolean NOT NULL DEFAULT false,
  embeddings     jsonb,                 -- ONLY populated when the guest explicitly consented to retention
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL
);
CREATE INDEX guest_sessions_expires_idx ON guest_sessions (expires_at);

CREATE TABLE guest_matches (
  session_id uuid NOT NULL REFERENCES guest_sessions(id) ON DELETE CASCADE,
  photo_id   uuid NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  similarity real NOT NULL,
  PRIMARY KEY (session_id, photo_id)
);
CREATE INDEX guest_matches_order_idx ON guest_matches (session_id, similarity DESC);

-- Temporary ZIP download links
CREATE TABLE download_links (
  token_hash text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES guest_sessions(id) ON DELETE CASCADE,
  photo_ids  uuid[] NOT NULL,
  label      text,
  expires_at timestamptz NOT NULL
);
CREATE INDEX download_links_expires_idx ON download_links (expires_at);

-- Selfie-search rate limiting that works across several server instances (IP is stored only as a keyed hash)
CREATE TABLE search_events (
  id         bigserial PRIMARY KEY,
  ip_hash    text NOT NULL,
  album_id   uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX search_events_lookup_idx ON search_events (ip_hash, album_id, created_at);

-- ---------------------------------------------------------------- contact form
CREATE TABLE contact_messages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  email      text NOT NULL,
  phone      text,
  message    text NOT NULL,
  is_read    boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- storage objects waiting to be deleted by the worker
CREATE TABLE pending_deletions (
  key        text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
