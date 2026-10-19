-- ============================================================================
-- ReviewGuard — AI Google-review responder (B2B) — Supabase schema
-- Run this in the Supabase SQL Editor (free tier). Idempotent-ish: uses
-- IF NOT EXISTS where possible; drop tables first for a clean reinstall.
-- ============================================================================

-- --------------------------------------------------------------------------
-- Users (business owners). Auth is Google OAuth via the Worker; Supabase Auth
-- is NOT required. `id` here is our own UUID, linked to the Google subject.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  google_sub    TEXT UNIQUE,
  name          TEXT,
  whatsapp_number TEXT,                       -- E.164, e.g. +919876543210
  plan          TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro','enterprise')),
  drafts_used   INT  NOT NULL DEFAULT 0,      -- drafts generated in usage_month
  usage_month   TEXT NOT NULL DEFAULT to_char(NOW(),'YYYY-MM'),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------------
-- Encrypted Google OAuth tokens per user (access + refresh). Encrypted with
-- AES-256-GCM in the Worker using ENCRYPTION_KEY; stored as iv:cipher b64.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gbp_tokens (
  user_id          UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL,
  expires_at       TIMESTAMPTZ NOT NULL,
  scope            TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------------
-- Connected Google Business Profile locations.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS locations (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id   TEXT NOT NULL,
  location_id  TEXT NOT NULL,
  name         TEXT NOT NULL,
  address      TEXT,
  review_link  TEXT,                          -- public "write a review" URL for QR
  last_poll_at TIMESTAMPTZ,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, account_id, location_id)
);

-- --------------------------------------------------------------------------
-- Owner tone samples — 3+ example replies the owner has written. Used to
-- steer the AI draft voice.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tone_samples (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sample_text TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------------
-- Reviews: synced from GBP (gbp_name set) or manually added by the owner
-- (gbp_name NULL — synced reviews can't be deleted from the dashboard, and
-- approve() on a manual review stores the reply locally without posting).
-- If this table already exists with NOT NULL, run:
--   ALTER TABLE reviews ALTER COLUMN gbp_name DROP NOT NULL;
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reviews (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  location_id     UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  gbp_name        TEXT UNIQUE,                -- accounts/{a}/locations/{l}/reviews/{r}; NULL for manual
  author_name     TEXT,
  rating          INT CHECK (rating BETWEEN 1 AND 5),
  text            TEXT,
  published_at    TIMESTAMPTZ,
  has_owner_reply BOOLEAN NOT NULL DEFAULT FALSE,
  owner_reply_text TEXT,
  owner_reply_at  TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------------
-- AI-generated reply drafts + approval lifecycle.
-- status: pending → approved|edited → posted   |   rejected | failed
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS drafts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id   UUID NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  draft_text  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending','approved','edited','posted','rejected','failed')),
  final_text  TEXT,                            -- text actually posted (may be edited)
  decided_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------------
-- One-tap WhatsApp approval tokens (7-day expiry, single use).
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS approval_tokens (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id   UUID NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  token      TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ
);

-- --------------------------------------------------------------------------
-- WhatsApp send log (debugging + delivery proof).
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS whatsapp_log (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  draft_id      UUID REFERENCES drafts(id) ON DELETE SET NULL,
  wa_message_id TEXT,
  status        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------------
-- Weekly digest history.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS digest_log (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end   DATE NOT NULL,
  stats        JSONB NOT NULL,
  sent_via     TEXT NOT NULL DEFAULT 'dashboard',  -- 'email' | 'dashboard'
  sent_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------------
-- Indexes
-- --------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_locations_user      ON locations(user_id);
CREATE INDEX IF NOT EXISTS idx_tone_user           ON tone_samples(user_id);
CREATE INDEX IF NOT EXISTS idx_reviews_location    ON reviews(location_id);
CREATE INDEX IF NOT EXISTS idx_reviews_published   ON reviews(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_unanswered  ON reviews(location_id)
  WHERE has_owner_reply = FALSE;
CREATE INDEX IF NOT EXISTS idx_drafts_review       ON drafts(review_id);
CREATE INDEX IF NOT EXISTS idx_drafts_pending      ON drafts(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_approval_token      ON approval_tokens(token) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_digest_user         ON digest_log(user_id, sent_at DESC);

-- --------------------------------------------------------------------------
-- Row Level Security — the Worker uses the SERVICE key (bypasses RLS), so
-- these policies are defense-in-depth for any anon-key usage. Keep them
-- restrictive: no direct client access expected.
-- --------------------------------------------------------------------------
ALTER TABLE users            ENABLE ROW LEVEL SECURITY;
ALTER TABLE gbp_tokens        ENABLE ROW LEVEL SECURITY;
ALTER TABLE locations         ENABLE ROW LEVEL SECURITY;
ALTER TABLE tone_samples      ENABLE ROW LEVEL SECURITY;
ALTER TABLE reviews           ENABLE ROW LEVEL SECURITY;
ALTER TABLE drafts            ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_tokens   ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_log      ENABLE ROW LEVEL SECURITY;
ALTER TABLE digest_log        ENABLE ROW LEVEL SECURITY;
-- No permissive policies are created on purpose: only the service role
-- (the Worker) may read/write. Add policies later if a client ever needs
-- direct Supabase access.
