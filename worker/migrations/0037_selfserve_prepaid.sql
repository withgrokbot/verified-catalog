-- Self-serve check API keys + prepaid check credits (Phase 1). LOCAL ONLY in this PR: needs owner deploy OK before
-- it is applied to production D1, and the routes stay 404 until SELF_SERVE = "1".
-- Privacy: no raw key, no raw email, no wallet, no tx hash. Hashes use the Worker secret HOSTED_KEY_PEPPER (or CLIENT_SALT).
-- key_hash   = sha256(pepper ":" secret), the same scheme as hosted integrator keys (hosted.js keyHash).
-- email_hash = sha256(pepper | "ss-email|" | lowercased email); one self-serve key per email.
-- credits    = prepaid check credits (1 credit = 1 check or 1 cached batch result). Never negative (CHECK + guarded UPDATE).
CREATE TABLE IF NOT EXISTS selfserve_keys (
  id TEXT PRIMARY KEY,              -- 8 hex, the id inside 402x_live_<id>_<secret>
  key_hash TEXT NOT NULL UNIQUE,
  email_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- pending email verification (same pattern as render_signups): token_hash = sha256(pepper | "ss-verify|" | token).
-- The raw token is only in the email. Expires after 30 minutes; one live link per address.
CREATE TABLE IF NOT EXISTS selfserve_signups (
  token_hash TEXT PRIMARY KEY,
  email_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS selfserve_signups_email ON selfserve_signups (email_hash);

-- prepaid top-up replay guard: one row per settled x402 payment (pay_key = the settlement idempotency key, a sha256;
-- never the raw header). INSERT OR IGNORE on the primary key is what makes a replayed payment credit nothing twice.
CREATE TABLE IF NOT EXISTS prepaid_topups (
  pay_key TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  credits INTEGER NOT NULL,
  amount_atomic TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prepaid_topups_key ON prepaid_topups (key_id, created_at);

-- prepaid usage ledger: one row per debited check / batch (counts only).
CREATE TABLE IF NOT EXISTS prepaid_debits (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  credits INTEGER NOT NULL,
  product TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prepaid_debits_key ON prepaid_debits (key_id, created_at);
