export const MOMENT_TTL_MS = 24 * 60 * 60 * 1000; // Exactly 24 hours in milliseconds

export const ALLOWED_THEMES = new Set([
  'blue-purple',
  'cyan-blue',
  'magenta-purple',
  'orange-magenta',
  'deep-navy',
]);

/**
 * Deletes all expired Moments and their associated viewer rows from D1.
 * Strictly compares exact UTC epoch milliseconds (expires_at_ms <= nowMs).
 * Never touches normal chat messages.
 */
export async function purgeExpiredMoments(db: D1Database, nowMs = Date.now()): Promise<{ deletedMoments: number; deletedViews: number }> {
  // Delete viewer rows first (defensive alongside ON DELETE CASCADE)
  const viewRes = await db
    .prepare(
      `DELETE FROM moment_views
       WHERE moment_id IN (SELECT id FROM moments WHERE expires_at_ms <= ?1)`
    )
    .bind(nowMs)
    .run();

  const momentRes = await db
    .prepare(`DELETE FROM moments WHERE expires_at_ms <= ?1`)
    .bind(nowMs)
    .run();

  return {
    deletedMoments: momentRes.meta?.changes ?? 0,
    deletedViews: viewRes.meta?.changes ?? 0,
  };
}

export function validateMomentInput(raw: unknown):
  | { ok: true; text: string; theme: string }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid status payload.' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.text !== 'string') {
    return { ok: false, error: 'Text status content is required.' };
  }
  const text = obj.text.trim();
  if (text.length < 1 || text.length > 280) {
    return { ok: false, error: 'Status text must be between 1 and 280 characters.' };
  }
  // Photo/video uploads strictly rejected
  if ('media' in obj || 'image' in obj || 'video' in obj || 'file' in obj) {
    return { ok: false, error: 'Only text-only INXTAVERSE Moments are supported.' };
  }
  const rawTheme = typeof obj.theme === 'string' ? obj.theme : 'blue-purple';
  const theme = ALLOWED_THEMES.has(rawTheme) ? rawTheme : 'blue-purple';
  return { ok: true, text, theme };
}

export async function createMoment(
  db: D1Database,
  userId: string,
  text: string,
  theme: string,
  nowMs = Date.now()
) {
  // Purge already-expired records only; users can post unlimited Moments, each with its own exact 24h timer
  await purgeExpiredMoments(db, nowMs);

  const id = crypto.randomUUID();
  const expiresAtMs = nowMs + MOMENT_TTL_MS;

  await db
    .prepare(
      `INSERT INTO moments (id, user_id, text_content, theme_gradient, created_at_ms, expires_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
    .bind(id, userId, text, theme, nowMs, expiresAtMs)
    .run();

  return {
    id,
    userId,
    text,
    theme,
    createdAtMs: nowMs,
    expiresAtMs,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export async function getActiveMomentsForUser(db: D1Database, currentUserId: string, nowMs = Date.now()) {
  // Always purge expired statuses immediately before listing
  await purgeExpiredMoments(db, nowMs);

  const rows = await db
    .prepare(
      `SELECT m.id, m.user_id, m.text_content, m.theme_gradient, m.created_at_ms, m.expires_at_ms,
              u.username, u.display_name, u.avatar_color,
              EXISTS(SELECT 1 FROM moment_views mv WHERE mv.moment_id = m.id AND mv.viewer_id = ?1) AS has_viewed,
              (SELECT COUNT(*) FROM moment_views mv2 WHERE mv2.moment_id = m.id) AS view_count
       FROM moments m
       INNER JOIN users u ON u.id = m.user_id
       WHERE m.expires_at_ms > ?2
       ORDER BY m.created_at_ms DESC`
    )
    .bind(currentUserId, nowMs)
    .all<Record<string, unknown>>();

  return (rows.results || []).map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    text: String(r.text_content),
    theme: String(r.theme_gradient),
    createdAtMs: Number(r.created_at_ms),
    expiresAtMs: Number(r.expires_at_ms),
    createdAt: new Date(Number(r.created_at_ms)).toISOString(),
    expiresAt: new Date(Number(r.expires_at_ms)).toISOString(),
    author: {
      id: String(r.user_id),
      username: String(r.username),
      displayName: String(r.display_name),
      avatarColor: String(r.avatar_color),
    },
    viewed: Boolean(r.has_viewed),
    viewCount: Number(r.view_count || 0),
  }));
}

export async function getMomentById(db: D1Database, momentId: string, viewerId: string, nowMs = Date.now()) {
  // Immediate server-side expiration enforcement: direct old links/API calls return null
  await purgeExpiredMoments(db, nowMs);

  const row = await db
    .prepare(
      `SELECT m.id, m.user_id, m.text_content, m.theme_gradient, m.created_at_ms, m.expires_at_ms
       FROM moments m
       WHERE m.id = ?1 AND m.expires_at_ms > ?2`
    )
    .bind(momentId, nowMs)
    .first<{
      id: string;
      user_id: string;
      text_content: string;
      theme_gradient: string;
      created_at_ms: number;
      expires_at_ms: number;
    }>();

  if (!row) return null;

  // Record view only for other users
  if (row.user_id !== viewerId) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO moment_views (moment_id, viewer_id, viewed_at_ms)
         VALUES (?1, ?2, ?3)`
      )
      .bind(momentId, viewerId, nowMs)
      .run();
  }

  let viewers: Array<{ userId: string; displayName: string; username: string; viewedAt: string }> = [];
  if (row.user_id === viewerId) {
    const vRows = await db
      .prepare(
        `SELECT mv.viewer_id, mv.viewed_at_ms, u.display_name, u.username
         FROM moment_views mv
         INNER JOIN users u ON u.id = mv.viewer_id
         WHERE mv.moment_id = ?1
         ORDER BY mv.viewed_at_ms DESC`
      )
      .bind(momentId)
      .all<{ viewer_id: string; viewed_at_ms: number; display_name: string; username: string }>();

    viewers = (vRows.results || []).map((v) => ({
      userId: v.viewer_id,
      displayName: v.display_name,
      username: v.username,
      viewedAt: new Date(v.viewed_at_ms).toISOString(),
    }));
  }

  return {
    id: row.id,
    userId: row.user_id,
    text: row.text_content,
    theme: row.theme_gradient,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    createdAt: new Date(row.created_at_ms).toISOString(),
    expiresAt: new Date(row.expires_at_ms).toISOString(),
    viewers,
  };
}
