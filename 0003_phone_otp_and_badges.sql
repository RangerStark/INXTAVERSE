-- INXTAVERSE Migration 0003: Real Phone OTP Auth + Open Public Accounts + Ranger Stark First-7 Badge
-- First 7 registered accounts automatically earn has_ranger_badge = 1.
-- Permanent chat messages and 24-hour Moments remain intact.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS otp_codes (
  phone TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  resend_after_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phone_accounts (
  id TEXT PRIMARY KEY,
  account_number INTEGER NOT NULL UNIQUE,
  phone TEXT NOT NULL UNIQUE,
  handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT 'Hey! I am on INXTAVERSE.',
  avatar_color TEXT NOT NULL DEFAULT 'linear-gradient(135deg, #2563eb, #7c3aed)',
  banner_theme TEXT NOT NULL DEFAULT 'linear-gradient(120deg, #06b6d4, #2563eb, #7c3aed, #ec4899)',
  photo_data TEXT,
  has_ranger_badge INTEGER NOT NULL DEFAULT 0 CHECK (has_ranger_badge IN (0, 1)),
  followers_count INTEGER NOT NULL DEFAULT 0,
  is_public INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_phone_accounts_number ON phone_accounts(account_number ASC);
CREATE INDEX IF NOT EXISTS idx_phone_accounts_phone ON phone_accounts(phone);
CREATE INDEX IF NOT EXISTS idx_phone_accounts_badge ON phone_accounts(has_ranger_badge);

CREATE TABLE IF NOT EXISTS phone_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES phone_accounts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS account_follows (
  follower_id TEXT NOT NULL,
  following_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (follower_id, following_id),
  FOREIGN KEY (follower_id) REFERENCES phone_accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (following_id) REFERENCES phone_accounts(id) ON DELETE CASCADE
);
