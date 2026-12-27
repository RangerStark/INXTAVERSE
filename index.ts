import {
  RANGER_STARK_AUTO_BADGE_LIMIT,
  findOrCreatePhoneAccount,
  issuePhoneOtp,
  normalizeE164Phone,
  verifyPhoneOtp,
} from './auth_otp';
import { UserHub } from './hub';
import { createMoment, getActiveMomentsForUser, getMomentById, purgeExpiredMoments, validateMomentInput } from './moments';
import { getQuotaStatus, recordQuotaEvent } from './quota';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  applySecurityHeaders,
  buildClearSessionCookie,
  buildSessionCookie,
  canonicalPair,
  generateOpaqueToken,
  hashPassword,
  jsonResponse,
  parseCookie,
  pickAvatarColor,
  sha256Hex,
  validateBio,
  validateDisplayName,
  validateMessageBody,
  validatePassword,
  validateUsername,
  verifyPassword,
} from './security';
import { CallRow, Env, MessageRow, PhoneAccountRow, PublicMessage, PublicUser, UserRow } from './types';

export { UserHub };

function toPublicUser(row: UserRow, online?: boolean): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio,
    avatarColor: row.avatar_color,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    ...(online !== undefined ? { online } : {}),
  };
}

function toPublicMessage(row: MessageRow): PublicMessage {
  const deleted = row.deleted_at !== null;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    body: deleted ? '' : row.body,
    status: row.status,
    deleted,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
  };
}

function getHubStub(env: Env): DurableObjectStub {
  const id = env.USER_HUB.idFromName('global-hub');
  return env.USER_HUB.get(id);
}

async function getOnlineUserSet(env: Env): Promise<Set<string>> {
  try {
    const res = await getHubStub(env).fetch('https://hub.internal/internal/presence');
    const data = (await res.json()) as { onlineUserIds: string[] };
    return new Set(data.onlineUserIds || []);
  } catch {
    return new Set();
  }
}

async function pushToUsers(env: Env, userIds: string[], event: unknown): Promise<number> {
  try {
    const res = await getHubStub(env).fetch('https://hub.internal/internal/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds, event }),
    });
    const data = (await res.json()) as { deliveredSockets: number };
    return data.deliveredSockets || 0;
  } catch {
    return 0;
  }
}

async function authenticate(request: Request, env: Env): Promise<UserRow | null> {
  const token = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (!token || token.length < 20) return null;

  const tokenHash = await sha256Hex(token);
  const nowEpoch = Math.floor(Date.now() / 1000);

  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?1 AND s.expires_at > ?2`
  )
    .bind(tokenHash, nowEpoch)
    .first<UserRow>();

  return row ?? null;
}

async function createSession(env: Env, userId: string): Promise<string> {
  const token = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(token);
  const nowEpoch = Math.floor(Date.now() / 1000);
  const expiresAt = nowEpoch + SESSION_TTL_SECONDS;
  const nowIso = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)`
  )
    .bind(tokenHash, userId, expiresAt, nowIso)
    .run();

  return token;
}

function toPublicPhoneAccount(row: PhoneAccountRow, online?: boolean, isFollowing?: boolean) {
  return {
    id: row.id,
    accountNumber: row.account_number,
    handle: row.handle,
    displayName: row.display_name,
    bio: row.bio,
    avatarColor: row.avatar_color,
    bannerTheme: row.banner_theme,
    photoData: row.photo_data,
    hasRangerBadge: row.has_ranger_badge === 1,
    followersCount: row.followers_count,
    isPublic: row.is_public === 1,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    ...(online !== undefined ? { online } : {}),
    ...(isFollowing !== undefined ? { isFollowing } : {}),
  };
}

async function authenticatePhoneAccount(request: Request, env: Env): Promise<PhoneAccountRow | null> {
  const token = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (!token || token.length < 20) return null;
  const tokenHash = await sha256Hex(token);
  const nowEpoch = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `SELECT a.* FROM phone_sessions s
     INNER JOIN phone_accounts a ON a.id = s.account_id
     WHERE s.token_hash = ?1 AND s.expires_at > ?2`
  )
    .bind(tokenHash, nowEpoch)
    .first<PhoneAccountRow>();
  return row ?? null;
}

async function createPhoneSession(env: Env, accountId: string): Promise<string> {
  const token = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(token);
  const nowEpoch = Math.floor(Date.now() / 1000);
  const expiresAt = nowEpoch + SESSION_TTL_SECONDS;
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO phone_sessions (token_hash, account_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)`
  )
    .bind(tokenHash, accountId, expiresAt, nowIso)
    .run();
  return token;
}

async function parseJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isSameOriginMutation(request: Request): boolean {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
    return true;
  }
  const origin = request.headers.get('Origin');
  if (!origin) return true; // Non-browser clients / same-origin fetch without Origin header
  try {
    const reqUrl = new URL(request.url);
    const originUrl = new URL(origin);
    return reqUrl.host === originUrl.host;
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // WebSocket upgrade for authenticated users
    if (path === '/ws') {
      const user = await authenticate(request, env);
      if (!user) {
        return jsonResponse({ error: 'Authentication required.' }, 401);
      }
      const headers = new Headers(request.headers);
      headers.set('X-User-Id', user.id);
      headers.set('X-Username', user.username);
      headers.set('X-Display-Name', user.display_name);
      headers.set('X-Avatar-Color', user.avatar_color);
      const wsRequest = new Request('https://hub.internal/ws', { headers });
      return getHubStub(env).fetch(wsRequest);
    }

    // API routing
    if (path.startsWith('/api/')) {
      if (!isSameOriginMutation(request)) {
        return jsonResponse({ error: 'Cross-origin request denied.' }, 403);
      }

      try {
        // ---- Health Check ----
        if (path === '/api/health' && request.method === 'GET') {
          return jsonResponse({ ok: true, app: env.APP_NAME || 'INXTAVERSE' });
        }

        // ---- Register ----
        if (path === '/api/auth/register' && request.method === 'POST') {
          const quota = await recordQuotaEvent(env, 'api', 3);
          if (quota.exhausted) {
            return jsonResponse({ error: quota.warningMessage, quota }, 429);
          }

          const body = await parseJson(request);
          if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);

          const u = validateUsername(body.username);
          if (!u.ok) return jsonResponse({ error: u.error }, 400);
          const d = validateDisplayName(body.displayName ?? body.username);
          if (!d.ok) return jsonResponse({ error: d.error }, 400);
          const p = validatePassword(body.password);
          if (!p.ok) return jsonResponse({ error: p.error }, 400);
          const b = validateBio(body.bio);
          if (!b.ok) return jsonResponse({ error: b.error }, 400);

          const existing = await env.DB.prepare(`SELECT id FROM users WHERE username = ?1`)
            .bind(u.value)
            .first<{ id: string }>();
          if (existing) {
            return jsonResponse({ error: 'That username is already taken.' }, 409);
          }

          const { hash, salt } = await hashPassword(p.value);
          const userId = crypto.randomUUID();
          const nowIso = new Date().toISOString();
          const avatarColor = pickAvatarColor(u.value);

          await env.DB.prepare(
            `INSERT INTO users (id, username, display_name, password_hash, password_salt, bio, avatar_color, last_seen_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
          )
            .bind(userId, u.value, d.value, hash, salt, b.value, avatarColor, nowIso, nowIso)
            .run();

          const sessionToken = await createSession(env, userId);
          const user: PublicUser = {
            id: userId,
            username: u.value,
            displayName: d.value,
            bio: b.value,
            avatarColor,
            lastSeenAt: nowIso,
            createdAt: nowIso,
            online: true,
          };

          return jsonResponse(
            { user, quota },
            201,
            { 'Set-Cookie': buildSessionCookie(sessionToken, request.url) }
          );
        }

        // ---- Login ----
        if (path === '/api/auth/login' && request.method === 'POST') {
          const body = await parseJson(request);
          if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);

          const u = validateUsername(body.username);
          const password = typeof body.password === 'string' ? body.password : '';
          if (!u.ok || !password) {
            return jsonResponse({ error: 'Invalid username or password.' }, 401);
          }

          const userRow = await env.DB.prepare(`SELECT * FROM users WHERE username = ?1`)
            .bind(u.value)
            .first<UserRow>();
          if (!userRow) {
            return jsonResponse({ error: 'Invalid username or password.' }, 401);
          }

          const valid = await verifyPassword(password, userRow.password_hash, userRow.password_salt);
          if (!valid) {
            return jsonResponse({ error: 'Invalid username or password.' }, 401);
          }

          const sessionToken = await createSession(env, userRow.id);
          const nowIso = new Date().toISOString();
          await env.DB.prepare(`UPDATE users SET last_seen_at = ?1 WHERE id = ?2`)
            .bind(nowIso, userRow.id)
            .run();
          userRow.last_seen_at = nowIso;

          const quota = await getQuotaStatus(env);
          return jsonResponse(
            { user: toPublicUser(userRow, true), quota },
            200,
            { 'Set-Cookie': buildSessionCookie(sessionToken, request.url) }
          );
        }

        // ---- Phone OTP: Send Code ----
        if (path === '/api/auth/send-otp' && request.method === 'POST') {
          const body = await parseJson(request);
          if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);
          const p = normalizeE164Phone(body.phone);
          if (!p.ok) return jsonResponse({ error: p.error }, 400);

          const issued = await issuePhoneOtp(env, p.phone, Date.now());
          if (!issued.ok) {
            return jsonResponse({ error: issued.error, retryAfterSec: issued.retryAfterSec }, 429);
          }

          return jsonResponse({
            ok: true,
            phone: p.phone,
            deliveryMode: issued.deliveryMode,
            expiresInSec: issued.expiresInSec,
            resendInSec: issued.resendInSec,
            ...(issued.deliveryMode === 'dev' ? { devOtp: issued.devOtp } : {}),
            note:
              issued.deliveryMode === 'dev'
                ? 'Free test mode active (no SMS provider secret configured yet). Use the returned devOtp to verify server-side.'
                : 'OTP sent to your mobile number.',
          });
        }

        // ---- Phone OTP: Verify & Auto-Assign First-5 Ranger Stark Badge ----
        if (path === '/api/auth/verify-otp' && request.method === 'POST') {
          const body = await parseJson(request);
          if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);
          const p = normalizeE164Phone(body.phone);
          if (!p.ok) return jsonResponse({ error: p.error }, 400);
          const code = typeof body.code === 'string' ? body.code : '';

          const verified = await verifyPhoneOtp(env.DB, p.phone, code, Date.now());
          if (!verified.ok) return jsonResponse({ error: verified.error }, 401);

          const { isNew, account } = await findOrCreatePhoneAccount(env.DB, p.phone, {
            displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
            handle: typeof body.handle === 'string' ? body.handle : undefined,
            bio: typeof body.bio === 'string' ? body.bio : undefined,
          });
          const accRow = account as unknown as PhoneAccountRow;
          const token = await createPhoneSession(env, accRow.id);

          return jsonResponse(
            {
              ok: true,
              isNew,
              account: toPublicPhoneAccount(accRow, true, false),
              badgeInfo: {
                autoBadgeLimit: RANGER_STARK_AUTO_BADGE_LIMIT,
                earned: accRow.has_ranger_badge === 1,
                accountNumber: accRow.account_number,
              },
            },
            isNew ? 201 : 200,
            { 'Set-Cookie': buildSessionCookie(token, request.url) }
          );
        }

        // ---- Open Public Account Directory (Everyone visible, no private lock) ----
        if (path === '/api/accounts' && request.method === 'GET') {
          const q = (url.searchParams.get('q') || '').trim().toLowerCase();
          const mePhone = await authenticatePhoneAccount(request, env);
          const onlineSet = await getOnlineUserSet(env);

          let rows: D1Result<PhoneAccountRow>;
          if (q.length > 0) {
            const pattern = `%${q}%`;
            rows = await env.DB.prepare(
              `SELECT * FROM phone_accounts
               WHERE is_public = 1 AND (lower(handle) LIKE ?1 OR lower(display_name) LIKE ?1 OR lower(bio) LIKE ?1)
               ORDER BY account_number ASC
               LIMIT 100`
            )
              .bind(pattern)
              .all<PhoneAccountRow>();
          } else {
            rows = await env.DB.prepare(
              `SELECT * FROM phone_accounts
               WHERE is_public = 1
               ORDER BY account_number ASC
               LIMIT 100`
            ).all<PhoneAccountRow>();
          }

          let followingIds = new Set<string>();
          if (mePhone) {
            const fRows = await env.DB.prepare(
              `SELECT following_id FROM account_follows WHERE follower_id = ?1`
            )
              .bind(mePhone.id)
              .all<{ following_id: string }>();
            followingIds = new Set((fRows.results || []).map((r) => r.following_id));
          }

          return jsonResponse({
            autoBadgeLimit: RANGER_STARK_AUTO_BADGE_LIMIT,
            accounts: (rows.results || []).map((r) =>
              toPublicPhoneAccount(r, onlineSet.has(r.id), followingIds.has(r.id))
            ),
          });
        }

        // ---- Toggle Follow on Open Public Account ----
        const followMatch = path.match(/^\/api\/accounts\/([^/]+)\/follow$/);
        if (followMatch && request.method === 'POST') {
          const mePhone = await authenticatePhoneAccount(request, env);
          if (!mePhone) return jsonResponse({ error: 'Phone login required.' }, 401);
          const targetId = decodeURIComponent(followMatch[1]);
          if (targetId === mePhone.id) {
            return jsonResponse({ error: 'Cannot follow yourself.' }, 400);
          }

          const target = await env.DB.prepare(`SELECT id, followers_count FROM phone_accounts WHERE id = ?1`)
            .bind(targetId)
            .first<{ id: string; followers_count: number }>();
          if (!target) return jsonResponse({ error: 'Account not found.' }, 404);

          const existing = await env.DB.prepare(
            `SELECT 1 AS ok FROM account_follows WHERE follower_id = ?1 AND following_id = ?2`
          )
            .bind(mePhone.id, targetId)
            .first<{ ok: number }>();

          let isFollowing: boolean;
          if (existing) {
            await env.DB.prepare(`DELETE FROM account_follows WHERE follower_id = ?1 AND following_id = ?2`)
              .bind(mePhone.id, targetId)
              .run();
            await env.DB.prepare(`UPDATE phone_accounts SET followers_count = MAX(0, followers_count - 1) WHERE id = ?1`)
              .bind(targetId)
              .run();
            isFollowing = false;
          } else {
            await env.DB.prepare(
              `INSERT INTO account_follows (follower_id, following_id, created_at) VALUES (?1, ?2, ?3)`
            )
              .bind(mePhone.id, targetId, new Date().toISOString())
              .run();
            await env.DB.prepare(`UPDATE phone_accounts SET followers_count = followers_count + 1 WHERE id = ?1`)
              .bind(targetId)
              .run();
            isFollowing = true;
          }

          const updated = await env.DB.prepare(`SELECT followers_count FROM phone_accounts WHERE id = ?1`)
            .bind(targetId)
            .first<{ followers_count: number }>();

          return jsonResponse({
            ok: true,
            accountId: targetId,
            isFollowing,
            followersCount: Number(updated?.followers_count ?? 0),
          });
        }

        // ---- Logout ----
        if (path === '/api/auth/logout' && request.method === 'POST') {
          const token = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
          if (token) {
            const tokenHash = await sha256Hex(token);
            await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?1`).bind(tokenHash).run();
            await env.DB.prepare(`DELETE FROM phone_sessions WHERE token_hash = ?1`).bind(tokenHash).run();
          }
          return jsonResponse(
            { ok: true },
            200,
            { 'Set-Cookie': buildClearSessionCookie(request.url) }
          );
        }

        // ---- Everything below requires authentication ----
        const me = await authenticate(request, env);
        if (!me) {
          return jsonResponse({ error: 'Authentication required.' }, 401);
        }

        // ---- Current User ----
        if (path === '/api/auth/me' && request.method === 'GET') {
          const quota = await getQuotaStatus(env);
          return jsonResponse({ user: toPublicUser(me, true), quota });
        }

        // ---- Quota Status ----
        if (path === '/api/quota' && request.method === 'GET') {
          const quota = await getQuotaStatus(env);
          return jsonResponse({ quota });
        }

        // ---- Update Profile ----
        if (path === '/api/profile' && request.method === 'PATCH') {
          const body = await parseJson(request);
          if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);

          const d = validateDisplayName(body.displayName ?? me.display_name);
          if (!d.ok) return jsonResponse({ error: d.error }, 400);
          const b = validateBio(body.bio ?? me.bio);
          if (!b.ok) return jsonResponse({ error: b.error }, 400);

          await env.DB.prepare(`UPDATE users SET display_name = ?1, bio = ?2 WHERE id = ?3`)
            .bind(d.value, b.value, me.id)
            .run();

          const updated: UserRow = { ...me, display_name: d.value, bio: b.value };
          return jsonResponse({ user: toPublicUser(updated, true) });
        }

        // ---- List / Search Users ----
        if (path === '/api/users' && request.method === 'GET') {
          const q = (url.searchParams.get('q') || '').trim().toLowerCase();
          const onlineSet = await getOnlineUserSet(env);

          let rows: D1Result<UserRow>;
          if (q.length > 0) {
            const pattern = `%${q}%`;
            rows = await env.DB.prepare(
              `SELECT * FROM users
               WHERE id != ?1 AND (lower(username) LIKE ?2 OR lower(display_name) LIKE ?2)
               ORDER BY display_name ASC
               LIMIT 50`
            )
              .bind(me.id, pattern)
              .all<UserRow>();
          } else {
            rows = await env.DB.prepare(
              `SELECT * FROM users WHERE id != ?1 ORDER BY last_seen_at DESC LIMIT 50`
            )
              .bind(me.id)
              .all<UserRow>();
          }

          return jsonResponse({
            users: (rows.results || []).map((r) => toPublicUser(r, onlineSet.has(r.id))),
          });
        }

        // ---- Chat List ----
        if (path === '/api/chats' && request.method === 'GET') {
          const onlineSet = await getOnlineUserSet(env);

          const convRows = await env.DB.prepare(
            `SELECT c.id AS conv_id, c.last_message_at,
                    CASE WHEN c.user_a_id = ?1 THEN c.user_b_id ELSE c.user_a_id END AS peer_id,
                    u.username, u.display_name, u.bio, u.avatar_color, u.last_seen_at, u.created_at,
                    m.id AS msg_id, m.sender_id AS msg_sender_id, m.recipient_id AS msg_recipient_id,
                    m.body AS msg_body, m.status AS msg_status, m.deleted_at AS msg_deleted_at,
                    m.created_at AS msg_created_at,
                    (SELECT COUNT(*) FROM messages um
                     WHERE um.conversation_id = c.id
                       AND um.recipient_id = ?1
                       AND um.status != 'read'
                       AND um.deleted_at IS NULL) AS unread_count
             FROM conversations c
             INNER JOIN users u ON u.id = CASE WHEN c.user_a_id = ?1 THEN c.user_b_id ELSE c.user_a_id END
             LEFT JOIN messages m ON m.id = c.last_message_id
             WHERE c.user_a_id = ?1 OR c.user_b_id = ?1
             ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
             LIMIT 100`
          )
            .bind(me.id)
            .all<Record<string, unknown>>();

          const chats = (convRows.results || []).map((r) => {
            const peerId = String(r.peer_id);
            const hasMsg = r.msg_id !== null && r.msg_id !== undefined;
            const deleted = r.msg_deleted_at !== null && r.msg_deleted_at !== undefined;
            return {
              conversationId: String(r.conv_id),
              peer: {
                id: peerId,
                username: String(r.username),
                displayName: String(r.display_name),
                bio: String(r.bio || ''),
                avatarColor: String(r.avatar_color || '#2563EB'),
                lastSeenAt: String(r.last_seen_at),
                createdAt: String(r.created_at),
                online: onlineSet.has(peerId),
              },
              lastMessage: hasMsg
                ? {
                    id: String(r.msg_id),
                    senderId: String(r.msg_sender_id),
                    body: deleted ? '' : String(r.msg_body || ''),
                    deleted,
                    status: String(r.msg_status || 'sent'),
                    createdAt: String(r.msg_created_at),
                  }
                : null,
              unreadCount: Number(r.unread_count || 0),
            };
          });

          return jsonResponse({ chats });
        }

        // ---- Get Messages with Peer ----
        const messagesMatch = path.match(/^\/api\/chats\/([^/]+)\/messages$/);
        if (messagesMatch && request.method === 'GET') {
          const peerId = decodeURIComponent(messagesMatch[1]);
          const peer = await env.DB.prepare(`SELECT * FROM users WHERE id = ?1`).bind(peerId).first<UserRow>();
          if (!peer) return jsonResponse({ error: 'User not found.' }, 404);

          const [userA, userB] = canonicalPair(me.id, peerId);
          const conv = await env.DB.prepare(
            `SELECT id FROM conversations WHERE user_a_id = ?1 AND user_b_id = ?2`
          )
            .bind(userA, userB)
            .first<{ id: string }>();

          const onlineSet = await getOnlineUserSet(env);
          if (!conv) {
            return jsonResponse({
              conversationId: null,
              peer: toPublicUser(peer, onlineSet.has(peer.id)),
              messages: [],
              hasMore: false,
            });
          }

          const limit = Math.min(100, Math.max(10, parseInt(url.searchParams.get('limit') || '60', 10)));
          const before = url.searchParams.get('before');

          let rows: D1Result<MessageRow>;
          if (before) {
            rows = await env.DB.prepare(
              `SELECT * FROM messages
               WHERE conversation_id = ?1 AND created_at < ?2
               ORDER BY created_at DESC
               LIMIT ?3`
            )
              .bind(conv.id, before, limit + 1)
              .all<MessageRow>();
          } else {
            rows = await env.DB.prepare(
              `SELECT * FROM messages
               WHERE conversation_id = ?1
               ORDER BY created_at DESC
               LIMIT ?2`
            )
              .bind(conv.id, limit + 1)
              .all<MessageRow>();
          }

          const list = rows.results || [];
          const hasMore = list.length > limit;
          const sliced = hasMore ? list.slice(0, limit) : list;
          sliced.reverse(); // chronological order for chat UI

          return jsonResponse({
            conversationId: conv.id,
            peer: toPublicUser(peer, onlineSet.has(peer.id)),
            messages: sliced.map(toPublicMessage),
            hasMore,
          });
        }

        // ---- Send Message to Peer (Permanent Storage) ----
        if (messagesMatch && request.method === 'POST') {
          const peerId = decodeURIComponent(messagesMatch[1]);
          if (peerId === me.id) {
            return jsonResponse({ error: 'Cannot start a chat with yourself.' }, 400);
          }

          const quota = await recordQuotaEvent(env, 'message', 3);
          if (quota.exhausted) {
            return jsonResponse({ error: quota.warningMessage, quota }, 429);
          }

          const peer = await env.DB.prepare(`SELECT * FROM users WHERE id = ?1`).bind(peerId).first<UserRow>();
          if (!peer) return jsonResponse({ error: 'Recipient not found.' }, 404);

          const body = await parseJson(request);
          if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);
          const validated = validateMessageBody(body.body);
          if (!validated.ok) return jsonResponse({ error: validated.error }, 400);

          const [userA, userB] = canonicalPair(me.id, peerId);
          const nowIso = new Date().toISOString();

          let conv = await env.DB.prepare(
            `SELECT id FROM conversations WHERE user_a_id = ?1 AND user_b_id = ?2`
          )
            .bind(userA, userB)
            .first<{ id: string }>();

          if (!conv) {
            const convId = crypto.randomUUID();
            await env.DB.prepare(
              `INSERT INTO conversations (id, user_a_id, user_b_id, created_at) VALUES (?1, ?2, ?3, ?4)`
            )
              .bind(convId, userA, userB, nowIso)
              .run();
            conv = { id: convId };
          }

          const messageId = crypto.randomUUID();
          await env.DB.prepare(
            `INSERT INTO messages (id, conversation_id, sender_id, recipient_id, body, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'sent', ?6)`
          )
            .bind(messageId, conv.id, me.id, peerId, validated.value, nowIso)
            .run();

          await env.DB.prepare(
            `UPDATE conversations SET last_message_id = ?1, last_message_at = ?2 WHERE id = ?3`
          )
            .bind(messageId, nowIso, conv.id)
            .run();

          const msg: PublicMessage = {
            id: messageId,
            conversationId: conv.id,
            senderId: me.id,
            recipientId: peerId,
            body: validated.value,
            status: 'sent',
            deleted: false,
            createdAt: nowIso,
            deliveredAt: null,
            readAt: null,
          };

          // Push in real time to recipient; if delivered to an active socket, upgrade status to 'delivered'
          const deliveredSockets = await pushToUsers(env, [peerId], {
            type: 'msg:new',
            message: msg,
            sender: toPublicUser(me, true),
          });

          if (deliveredSockets > 0) {
            const deliveredAt = new Date().toISOString();
            msg.status = 'delivered';
            msg.deliveredAt = deliveredAt;
            await env.DB.prepare(
              `UPDATE messages SET status = 'delivered', delivered_at = ?1 WHERE id = ?2 AND status = 'sent'`
            )
              .bind(deliveredAt, messageId)
              .run();
          }

          // Mirror to sender's other open tabs/devices
          await pushToUsers(env, [me.id], {
            type: 'msg:new',
            message: msg,
            sender: toPublicUser(me, true),
          });

          return jsonResponse({ message: msg, quota }, 201);
        }

        // ---- Mark Conversation Read ----
        const readMatch = path.match(/^\/api\/chats\/([^/]+)\/read$/);
        if (readMatch && request.method === 'POST') {
          const peerId = decodeURIComponent(readMatch[1]);
          const [userA, userB] = canonicalPair(me.id, peerId);
          const conv = await env.DB.prepare(
            `SELECT id FROM conversations WHERE user_a_id = ?1 AND user_b_id = ?2`
          )
            .bind(userA, userB)
            .first<{ id: string }>();

          if (!conv) return jsonResponse({ ok: true, updated: 0 });

          const readAt = new Date().toISOString();
          const result = await env.DB.prepare(
            `UPDATE messages
             SET status = 'read',
                 read_at = ?1,
                 delivered_at = COALESCE(delivered_at, ?1)
             WHERE conversation_id = ?2
               AND recipient_id = ?3
               AND status != 'read'
               AND deleted_at IS NULL`
          )
            .bind(readAt, conv.id, me.id)
            .run();

          if ((result.meta?.changes || 0) > 0) {
            await pushToUsers(env, [peerId], {
              type: 'msg:read',
              conversationId: conv.id,
              readerId: me.id,
              readAt,
            });
          }

          return jsonResponse({ ok: true, updated: result.meta?.changes || 0, readAt });
        }

        // ---- Delete Own Message ----
        const delMsgMatch = path.match(/^\/api\/messages\/([^/]+)$/);
        if (delMsgMatch && request.method === 'DELETE') {
          const messageId = decodeURIComponent(delMsgMatch[1]);
          const existing = await env.DB.prepare(`SELECT * FROM messages WHERE id = ?1`)
            .bind(messageId)
            .first<MessageRow>();

          if (!existing) return jsonResponse({ error: 'Message not found.' }, 404);
          if (existing.sender_id !== me.id) {
            return jsonResponse({ error: 'You can only delete your own messages.' }, 403);
          }

          const deletedAt = new Date().toISOString();
          await env.DB.prepare(
            `UPDATE messages SET body = '', deleted_at = ?1 WHERE id = ?2 AND sender_id = ?3`
          )
            .bind(deletedAt, messageId, me.id)
            .run();

          await pushToUsers(env, [existing.sender_id, existing.recipient_id], {
            type: 'msg:deleted',
            conversationId: existing.conversation_id,
            messageId,
            deletedAt,
          });

          return jsonResponse({ ok: true, messageId, deletedAt });
        }


        // ---- INXTAVERSE Moments (24-Hour Text-Only Status) ----
        if (path === '/api/moments' && request.method === 'GET') {
          const moments = await getActiveMomentsForUser(env.DB, me.id, Date.now());
          return jsonResponse({ moments });
        }

        if (path === '/api/moments' && request.method === 'POST') {
          const quota = await recordQuotaEvent(env, 'api', 2);
          if (quota.exhausted) {
            return jsonResponse({ error: quota.warningMessage, quota }, 429);
          }
          const body = await parseJson(request);
          const validated = validateMomentInput(body);
          if (!validated.ok) return jsonResponse({ error: validated.error }, 400);
          const moment = await createMoment(env.DB, me.id, validated.text, validated.theme, Date.now());
          return jsonResponse({ moment, quota }, 201);
        }

        const momentIdMatch = path.match(/^\/api\/moments\/([^/]+)$/);
        if (momentIdMatch && request.method === 'GET') {
          const momentId = decodeURIComponent(momentIdMatch[1]);
          const moment = await getMomentById(env.DB, momentId, me.id, Date.now());
          if (!moment) return jsonResponse({ error: 'Moment not found or expired.' }, 404);
          return jsonResponse({ moment });
        }

        if (momentIdMatch && request.method === 'DELETE') {
          const momentId = decodeURIComponent(momentIdMatch[1]);
          await env.DB.prepare(`DELETE FROM moments WHERE id = ?1 AND user_id = ?2`).bind(momentId, me.id).run();
          return jsonResponse({ ok: true, deletedId: momentId });
        }

        // ---- Call History (Metadata Only — ZERO Media Stored) ----
        if (path === '/api/calls/history' && request.method === 'GET') {
          const rows = await env.DB.prepare(
            `SELECT c.*,
                    CASE WHEN c.caller_id = ?1 THEN u2.username ELSE u1.username END AS peer_username,
                    CASE WHEN c.caller_id = ?1 THEN u2.display_name ELSE u1.display_name END AS peer_display_name,
                    CASE WHEN c.caller_id = ?1 THEN u2.avatar_color ELSE u1.avatar_color END AS peer_avatar_color,
                    CASE WHEN c.caller_id = ?1 THEN c.callee_id ELSE c.caller_id END AS peer_id
             FROM calls c
             INNER JOIN users u1 ON u1.id = c.caller_id
             INNER JOIN users u2 ON u2.id = c.callee_id
             WHERE c.caller_id = ?1 OR c.callee_id = ?1
             ORDER BY c.started_at DESC
             LIMIT 100`
          )
            .bind(me.id)
            .all<CallRow & {
              peer_id: string;
              peer_username: string;
              peer_display_name: string;
              peer_avatar_color: string;
            }>();

          const history = (rows.results || []).map((c) => ({
            id: c.id,
            direction: c.caller_id === me.id ? 'outgoing' : 'incoming',
            peer: {
              id: c.peer_id,
              username: c.peer_username,
              displayName: c.peer_display_name,
              avatarColor: c.peer_avatar_color,
            },
            callType: c.call_type,
            status: c.status,
            startedAt: c.started_at,
            answeredAt: c.answered_at,
            endedAt: c.ended_at,
            durationSec: c.duration_sec,
          }));

          return jsonResponse({ calls: history });
        }

        // ---- ICE Servers (Free STUN + Optional Server-Side Cloudflare Realtime TURN) ----
        if (path === '/api/ice-servers' && request.method === 'GET') {
          const defaultStun = [
            { urls: ['stun:stun.cloudflare.com:3478'] },
            { urls: ['stun:stun.l.google.com:19302'] },
          ];

          // Optional TURN relay — only activated if operator configures secrets explicitly
          if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
            try {
              const turnRes = await fetch(
                `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID)}/credentials/generate`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ ttl: 3600 }),
                }
              );
              if (turnRes.ok) {
                const turnData = (await turnRes.json()) as { iceServers?: unknown };
                if (turnData.iceServers) {
                  return jsonResponse({
                    iceServers: Array.isArray(turnData.iceServers)
                      ? turnData.iceServers
                      : [turnData.iceServers],
                    mode: 'stun+turn',
                    notice: null,
                  });
                }
              }
            } catch {
              // Fall back cleanly to free STUN
            }
          }

          return jsonResponse({
            iceServers: defaultStun,
            mode: 'stun-only',
            notice:
              'Using free STUN servers (zero cost). Most direct calls connect automatically; strict NAT/corporate networks may need optional Cloudflare Realtime TURN.',
          });
        }

        return jsonResponse({ error: 'API endpoint not found.' }, 404);
      } catch (err) {
        console.error('INXTAVERSE API error:', err);
        return jsonResponse({ error: 'Internal server error.' }, 500);
      }
    }

    // Serve static frontend assets via Cloudflare Workers Static Assets
    const assetResponse = await env.ASSETS.fetch(request);
    return applySecurityHeaders(assetResponse);
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await purgeExpiredMoments(env.DB, Date.now());
  },
};
