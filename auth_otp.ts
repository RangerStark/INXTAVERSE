import { constantTimeEqual, sha256Hex } from './security';

export const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const OTP_RESEND_COOLDOWN_MS = 30 * 1000; // 30 seconds
export const OTP_MAX_ATTEMPTS = 5;
export const RANGER_STARK_AUTO_BADGE_LIMIT = 7; // First 7 accounts get Ranger Stark badge automatically

export interface OtpEnv {
  DB: D1Database;
  // Optional real SMS provider secrets (configured via `wrangler secret put`, NEVER committed)
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM_NUMBER?: string;
  MSG91_AUTH_KEY?: string;
  MSG91_TEMPLATE_ID?: string;
}

export function normalizeE164Phone(raw: unknown): { ok: true; phone: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'Phone number is required.' };
  const cleaned = raw.trim().replace(/[\s\-()]/g, '');
  const normalized = cleaned.startsWith('+') ? cleaned : `+91${cleaned}`;
  if (!/^\+[1-9]\d{9,14}$/.test(normalized)) {
    return { ok: false, error: 'Enter a valid mobile number with country code (e.g. +919876543210).' };
  }
  return { ok: true, phone: normalized };
}

function generateSixDigitOtp(): string {
  const arr = crypto.getRandomValues(new Uint32Array(1));
  const num = arr[0] % 1_000_000;
  return String(num).padStart(6, '0');
}

function randomSalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashOtp(phone: string, code: string, salt: string): Promise<string> {
  return sha256Hex(`${salt}:${phone}:${code}`);
}

/**
 * Sends a real 6-digit OTP using configured SMS provider (MSG91 or Twilio) if secrets are present.
 * When no SMS provider secret is configured yet, stores the real hashed OTP in D1 and returns
 * deliveryMode: 'dev' with devOtp so the full server-verified flow can be tested at ₹0 cost.
 */
export async function issuePhoneOtp(
  env: OtpEnv,
  phone: string,
  nowMs = Date.now()
): Promise<{
  ok: true;
  deliveryMode: 'msg91' | 'twilio' | 'dev';
  expiresInSec: number;
  resendInSec: number;
  devOtp?: string;
} | {
  ok: false;
  error: string;
  retryAfterSec?: number;
}> {
  const existing = await env.DB.prepare(
    `SELECT resend_after_ms FROM otp_codes WHERE phone = ?1`
  )
    .bind(phone)
    .first<{ resend_after_ms: number }>();

  if (existing && existing.resend_after_ms > nowMs) {
    const retryAfterSec = Math.ceil((existing.resend_after_ms - nowMs) / 1000);
    return { ok: false, error: `Please wait ${retryAfterSec}s before requesting another OTP.`, retryAfterSec };
  }

  const code = generateSixDigitOtp();
  const salt = randomSalt();
  const codeHash = await hashOtp(phone, code, salt);
  const expiresAtMs = nowMs + OTP_TTL_MS;
  const resendAfterMs = nowMs + OTP_RESEND_COOLDOWN_MS;

  await env.DB.prepare(
    `INSERT INTO otp_codes (phone, code_hash, salt, attempts, created_at_ms, expires_at_ms, resend_after_ms)
     VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)
     ON CONFLICT(phone) DO UPDATE SET
       code_hash = ?2,
       salt = ?3,
       attempts = 0,
       created_at_ms = ?4,
       expires_at_ms = ?5,
       resend_after_ms = ?6`
  )
    .bind(phone, codeHash, salt, nowMs, expiresAtMs, resendAfterMs)
    .run();

  // Optional 1: MSG91 (popular & affordable in India)
  if (env.MSG91_AUTH_KEY && env.MSG91_TEMPLATE_ID) {
    try {
      const mobileDigits = phone.replace(/^\+/, '');
      const res = await fetch('https://control.msg91.com/api/v5/otp', {
        method: 'POST',
        headers: {
          authkey: env.MSG91_AUTH_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          template_id: env.MSG91_TEMPLATE_ID,
          mobile: mobileDigits,
          otp: code,
        }),
      });
      if (res.ok) {
        return { ok: true, deliveryMode: 'msg91', expiresInSec: OTP_TTL_MS / 1000, resendInSec: OTP_RESEND_COOLDOWN_MS / 1000 };
      }
    } catch {
      return { ok: false, error: 'SMS gateway failed. Please try again.' };
    }
  }

  // Optional 2: Twilio SMS
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER) {
    try {
      const auth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
      const form = new URLSearchParams({
        To: phone,
        From: env.TWILIO_FROM_NUMBER,
        Body: `Your INXTAVERSE verification code is ${code}. Valid for 5 minutes.`,
      });
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
        }
      );
      if (res.ok) {
        return { ok: true, deliveryMode: 'twilio', expiresInSec: OTP_TTL_MS / 1000, resendInSec: OTP_RESEND_COOLDOWN_MS / 1000 };
      }
    } catch {
      return { ok: false, error: 'SMS delivery failed. Please try again.' };
    }
  }

  // Free test mode (no SMS secret configured yet): real hashed D1 OTP verified server-side
  return {
    ok: true,
    deliveryMode: 'dev',
    expiresInSec: OTP_TTL_MS / 1000,
    resendInSec: OTP_RESEND_COOLDOWN_MS / 1000,
    devOtp: code,
  };
}

export async function verifyPhoneOtp(
  db: D1Database,
  phone: string,
  codeInput: string,
  nowMs = Date.now()
): Promise<{ ok: true } | { ok: false; error: string }> {
  const code = codeInput.trim();
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, error: 'Enter the 6-digit OTP code.' };
  }

  const row = await db
    .prepare(`SELECT code_hash, salt, attempts, expires_at_ms FROM otp_codes WHERE phone = ?1`)
    .bind(phone)
    .first<{ code_hash: string; salt: string; attempts: number; expires_at_ms: number }>();

  if (!row) {
    return { ok: false, error: 'No active OTP found. Please request a new OTP.' };
  }

  if (row.expires_at_ms <= nowMs) {
    await db.prepare(`DELETE FROM otp_codes WHERE phone = ?1`).bind(phone).run();
    return { ok: false, error: 'OTP expired. Please request a new code.' };
  }

  if (row.attempts >= OTP_MAX_ATTEMPTS) {
    return { ok: false, error: 'Too many invalid attempts. Request a new OTP.' };
  }

  const computed = await hashOtp(phone, code, row.salt);
  if (!constantTimeEqual(computed, row.code_hash)) {
    await db.prepare(`UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = ?1`).bind(phone).run();
    return { ok: false, error: 'Incorrect OTP code.' };
  }

  // Consume OTP immediately so it cannot be replayed
  await db.prepare(`DELETE FROM otp_codes WHERE phone = ?1`).bind(phone).run();
  return { ok: true };
}

/**
 * Registers a new open public account or returns the existing account for that phone number.
 * Automatically awards the official Ranger Stark badge to the FIRST 7 ACCOUNTS (account_number <= 7).
 */
export async function findOrCreatePhoneAccount(
  db: D1Database,
  phone: string,
  profile?: { displayName?: string; handle?: string; bio?: string }
) {
  const existing = await db
    .prepare(`SELECT * FROM phone_accounts WHERE phone = ?1`)
    .bind(phone)
    .first<Record<string, unknown>>();

  if (existing) {
    return { isNew: false, account: existing };
  }

  const nextNumRow = await db
    .prepare(`SELECT COALESCE(MAX(account_number), 0) + 1 AS next_num FROM phone_accounts`)
    .first<{ next_num: number }>();
  const accountNumber = Number(nextNumRow?.next_num ?? 1);
  const hasRangerBadge = accountNumber <= RANGER_STARK_AUTO_BADGE_LIMIT ? 1 : 0;

  const id = crypto.randomUUID();
  const displayName = (profile?.displayName || `User ${accountNumber}`).trim().slice(0, 40);
  const rawHandle = (profile?.handle || `user_${accountNumber}`).trim().replace(/^@+/, '').toLowerCase();
  const handle = `@${rawHandle.replace(/[^a-z0-9_.-]/g, '') || `user_${accountNumber}`}`;
  const bio = (profile?.bio || 'Hey! I am on INXTAVERSE.').trim().slice(0, 160);
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO phone_accounts (id, account_number, phone, handle, display_name, bio, has_ranger_badge, last_seen_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
    )
    .bind(id, accountNumber, phone, handle, displayName, bio, hasRangerBadge, nowIso, nowIso)
    .run();

  const created = await db
    .prepare(`SELECT * FROM phone_accounts WHERE id = ?1`)
    .bind(id)
    .first<Record<string, unknown>>();

  return { isNew: true, account: created! };
}
