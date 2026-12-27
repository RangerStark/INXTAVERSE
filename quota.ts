import { Env, QuotaStatus } from './types';

function utcDayString(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function recordQuotaEvent(
  env: Env,
  kind: 'api' | 'message' | 'call',
  estimatedWrites = 1
): Promise<QuotaStatus> {
  const day = utcDayString();
  const requestLimit = parseInt(env.DAILY_REQUEST_LIMIT || '90000', 10);
  const writeLimit = parseInt(env.DAILY_WRITE_LIMIT || '90000', 10);
  const warnRatio = parseFloat(env.QUOTA_WARN_RATIO || '0.8');

  const msgInc = kind === 'message' ? 1 : 0;
  const callInc = kind === 'call' ? 1 : 0;

  try {
    await env.DB.prepare(
      `INSERT INTO quota_usage (day, api_requests, db_writes, messages_sent, calls_started)
       VALUES (?1, 1, ?2, ?3, ?4)
       ON CONFLICT(day) DO UPDATE SET
         api_requests = api_requests + 1,
         db_writes = db_writes + ?2,
         messages_sent = messages_sent + ?3,
         calls_started = calls_started + ?4`
    )
      .bind(day, estimatedWrites, msgInc, callInc)
      .run();

    const row = await env.DB.prepare(
      `SELECT api_requests, db_writes, messages_sent, calls_started FROM quota_usage WHERE day = ?1`
    )
      .bind(day)
      .first<{
        api_requests: number;
        db_writes: number;
        messages_sent: number;
        calls_started: number;
      }>();

    const apiRequests = row?.api_requests ?? 1;
    const dbWrites = row?.db_writes ?? estimatedWrites;
    const messagesSent = row?.messages_sent ?? msgInc;
    const callsStarted = row?.calls_started ?? callInc;

    const reqRatio = apiRequests / requestLimit;
    const writeRatio = dbWrites / writeLimit;
    const maxRatio = Math.max(reqRatio, writeRatio);
    const exhausted = maxRatio >= 0.98;
    const warning = maxRatio >= warnRatio;

    let warningMessage: string | null = null;
    if (exhausted) {
      warningMessage =
        'Daily Cloudflare free-tier safety limit reached (resets at 00:00 UTC). Non-essential writes are temporarily paused to prevent billing.';
    } else if (warning) {
      const pct = Math.round(maxRatio * 100);
      warningMessage = `Approaching daily free-tier limit (${pct}% used). Resets at 00:00 UTC.`;
    }

    return {
      day,
      apiRequests,
      dbWrites,
      messagesSent,
      callsStarted,
      requestLimit,
      writeLimit,
      warnRatio,
      warning,
      exhausted,
      warningMessage,
    };
  } catch {
    // Fail open on quota tracking read/write glitch rather than taking down auth
    return {
      day,
      apiRequests: 0,
      dbWrites: 0,
      messagesSent: 0,
      callsStarted: 0,
      requestLimit,
      writeLimit,
      warnRatio,
      warning: false,
      exhausted: false,
      warningMessage: null,
    };
  }
}

export async function getQuotaStatus(env: Env): Promise<QuotaStatus> {
  const day = utcDayString();
  const requestLimit = parseInt(env.DAILY_REQUEST_LIMIT || '90000', 10);
  const writeLimit = parseInt(env.DAILY_WRITE_LIMIT || '90000', 10);
  const warnRatio = parseFloat(env.QUOTA_WARN_RATIO || '0.8');

  const row = await env.DB.prepare(
    `SELECT api_requests, db_writes, messages_sent, calls_started FROM quota_usage WHERE day = ?1`
  )
    .bind(day)
    .first<{
      api_requests: number;
      db_writes: number;
      messages_sent: number;
      calls_started: number;
    }>();

  const apiRequests = row?.api_requests ?? 0;
  const dbWrites = row?.db_writes ?? 0;
  const messagesSent = row?.messages_sent ?? 0;
  const callsStarted = row?.calls_started ?? 0;

  const maxRatio = Math.max(apiRequests / requestLimit, dbWrites / writeLimit);
  const exhausted = maxRatio >= 0.98;
  const warning = maxRatio >= warnRatio;

  let warningMessage: string | null = null;
  if (exhausted) {
    warningMessage =
      'Daily Cloudflare free-tier safety limit reached (resets at 00:00 UTC). Non-essential writes are temporarily paused.';
  } else if (warning) {
    warningMessage = `Approaching daily free-tier limit (${Math.round(maxRatio * 100)}% used). Resets at 00:00 UTC.`;
  }

  return {
    day,
    apiRequests,
    dbWrites,
    messagesSent,
    callsStarted,
    requestLimit,
    writeLimit,
    warnRatio,
    warning,
    exhausted,
    warningMessage,
  };
}
