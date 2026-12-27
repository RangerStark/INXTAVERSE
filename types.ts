export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  USER_HUB: DurableObjectNamespace;
  APP_NAME: string;
  DAILY_REQUEST_LIMIT: string;
  DAILY_WRITE_LIMIT: string;
  QUOTA_WARN_RATIO: string;
  // Optional server-side secrets for Cloudflare Realtime TURN (never exposed to clients)
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  // Optional real SMS OTP provider secrets (configured via `wrangler secret put`, NEVER committed)
  MSG91_AUTH_KEY?: string;
  MSG91_TEMPLATE_ID?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM_NUMBER?: string;
}

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  password_salt: string;
  bio: string;
  avatar_color: string;
  last_seen_at: string;
  created_at: string;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  bio: string;
  avatarColor: string;
  lastSeenAt: string;
  createdAt: string;
  online?: boolean;
  accountNumber?: number;
  hasRangerBadge?: boolean;
}

export interface PhoneAccountRow {
  id: string;
  account_number: number;
  phone: string;
  handle: string;
  display_name: string;
  bio: string;
  avatar_color: string;
  banner_theme: string;
  photo_data: string | null;
  has_ranger_badge: number;
  followers_count: number;
  is_public: number;
  last_seen_at: string;
  created_at: string;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  sender_id: string;
  recipient_id: string;
  body: string;
  status: 'sent' | 'delivered' | 'read';
  deleted_at: string | null;
  created_at: string;
  delivered_at: string | null;
  read_at: string | null;
}

export interface PublicMessage {
  id: string;
  conversationId: string;
  senderId: string;
  recipientId: string;
  body: string;
  status: 'sent' | 'delivered' | 'read';
  deleted: boolean;
  createdAt: string;
  deliveredAt: string | null;
  readAt: string | null;
}

export interface CallRow {
  id: string;
  caller_id: string;
  callee_id: string;
  call_type: 'audio' | 'video';
  status: 'ringing' | 'answered' | 'missed' | 'rejected' | 'ended' | 'failed';
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  duration_sec: number;
}

export interface QuotaStatus {
  day: string;
  apiRequests: number;
  dbWrites: number;
  messagesSent: number;
  callsStarted: number;
  requestLimit: number;
  writeLimit: number;
  warnRatio: number;
  warning: boolean;
  exhausted: boolean;
  warningMessage: string | null;
}

export type WsClientMessage =
  | { type: 'ping' }
  | { type: 'typing'; toUserId: string; active: boolean }
  | { type: 'call:invite'; callId: string; toUserId: string; callType: 'audio' | 'video' }
  | { type: 'call:offer'; callId: string; toUserId: string; callType: 'audio' | 'video'; sdp: unknown }
  | { type: 'call:answer'; callId: string; toUserId: string; sdp: unknown }
  | { type: 'call:ice'; callId: string; toUserId: string; candidate: unknown }
  | { type: 'call:accept'; callId: string; toUserId: string }
  | { type: 'call:reject'; callId: string; toUserId: string; reason?: string }
  | { type: 'call:end'; callId: string; toUserId: string; durationSec?: number }
  | { type: 'call:busy'; callId: string; toUserId: string }
  | { type: 'presence:query'; userIds: string[] };
