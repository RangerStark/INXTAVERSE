-- INXTAVERSE Moments (24-Hour Text-Only Status) Schema
-- Strict 24-hour rolling expiration using UTC epoch milliseconds (created_at_ms + 86400000).
-- Normal chat messages are NEVER affected or auto-deleted.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS moments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  text_content TEXT NOT NULL CHECK (length(text_content) BETWEEN 1 AND 280),
  theme_gradient TEXT NOT NULL DEFAULT 'blue-purple',
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  CHECK (expires_at_ms = created_at_ms + 86400000),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_moments_expires_at ON moments(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_moments_user_expires ON moments(user_id, expires_at_ms DESC);

CREATE TABLE IF NOT EXISTS moment_views (
  moment_id TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  viewed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (moment_id, viewer_id),
  FOREIGN KEY (moment_id) REFERENCES moments(id) ON DELETE CASCADE,
  FOREIGN KEY (viewer_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_moment_views_moment ON moment_views(moment_id, viewed_at_ms DESC);
