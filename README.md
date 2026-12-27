# INXTAVERSE — Private Messaging, Audio & Video Calling

**INXTAVERSE** is a clean, lightweight, dark-theme 1:1 messaging, audio calling, and video calling web application built from scratch for **Cloudflare Workers Free Plan**, **Cloudflare D1**, **SQLite-backed Durable Objects**, and **WebRTC**.

---

## Strict Product Rules
- **1:1 Private Text Messaging Only** — Permanent storage in Cloudflare D1 (never auto-deletes). Sender can soft-delete their own messages.
- **1:1 Audio & Video Calls via WebRTC** — Direct peer-to-peer media (zero audio/video recording, zero server-side media storage). Only call metadata (caller, callee, type, status, timestamps, duration) is saved.
- **Excluded by Design** — No group calls, no stories/status updates, no photo/video uploads, no file sharing, no call recording.
- **Free-Tier First** — Designed for an initial target of **~100 users** on Cloudflare's Free Plan (`$0/month` base) with built-in daily quota tracking, 80% warning banners, and graceful `429` pausing at 98%.

---

## Project Structure

```
inxtaverse/
├── public/
│   ├── index.html                  # Responsive UI shell (splash, auth, chat, calls, profile)
│   ├── manifest.webmanifest        # PWA install manifest
│   ├── css/styles.css              # Premium dark-theme INXTAVERSE styling
│   ├── js/
│   │   ├── api.js                  # REST API client
│   │   ├── webrtc.js               # 1:1 WebRTC audio/video CallManager
│   │   └── app.js                  # Real-time WebSocket & UI controller
│   └── assets/
│       ├── logo.png                # Official 3D logo (512×512)
│       ├── icon-192.png            # PWA icon (192×192)
│       ├── apple-touch-icon.png    # iOS icon (180×180)
│       ├── favicon-32x32.png       # Browser favicon (32×32)
│       ├── favicon-16x16.png       # Browser favicon (16×16)
│       └── favicon.ico             # Multi-size favicon (16×16 + 32×32)
├── src/
│   ├── index.ts                    # Main Cloudflare Worker API router + static assets
│   ├── hub.ts                      # SQLite-backed Durable Object (WebSocket Hibernation)
│   ├── security.ts                 # PBKDF2 hashing, HttpOnly sessions, validation, CSP headers
│   ├── quota.ts                    # Daily free-tier usage monitor & soft cap protection
│   └── types.ts                    # Shared TypeScript interfaces
├── migrations/
│   └── 0001_initial.sql            # Cloudflare D1 schema
├── tests/
│   └── smoke.test.mjs              # Automated asset, config, schema & security tests
├── wrangler.jsonc                  # Cloudflare deployment config (Free Plan compatible)
├── tsconfig.json
├── package.json
└── .dev.vars.example
```

---

## Cloudflare Free Plan Limits & TURN Cost Disclosure

| Service | Free Plan Allowance | How INXTAVERSE Uses It |
| --- | --- | --- |
| **Workers** | 100,000 requests/day | Static assets + REST API + WebSocket upgrade |
| **D1 Database** | 5M row reads/day, 100k row writes/day, 5 GB total (500 MB/DB) | Users, hashed sessions, chats, permanent messages, call metadata |
| **Durable Objects (SQLite)** | 100,000 requests/day, 13,000 GB-s/day, 5 GB storage | WebSocket Hibernation hub for presence, messages & WebRTC signaling |
| **Cloudflare STUN** | Free & unlimited (`stun.cloudflare.com:3478`) | Default ICE server for direct peer-to-peer calls |
| **Cloudflare Realtime TURN** | 1,000 GB/month free outbound (shared with SFU), then **$0.05/GB** | **Optional**. Disabled by default so no payment method is required |

> **Important Note on Calls & TURN**: Most home Wi-Fi and mobile-to-Wi-Fi calls connect directly using free STUN. Calls between two users behind strict corporate firewalls or symmetric carrier-grade NAT (CGNAT) may fail without a TURN relay. INXTAVERSE **never** enables paid billing automatically. If you later decide to enable Cloudflare Realtime TURN, you can add `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` as Worker secrets without changing any code.

---

## Step-by-Step Setup: Local, GitHub & Cloudflare

### 1. Install Dependencies & Verify Locally
```bash
npm install
npm test
npm run typecheck
```

### 2. Create a GitHub Repository
```bash
git init
git add .
git commit -m "Initial INXTAVERSE app"
git branch -M main
git remote add origin https://github.com/<your-username>/inxtaverse.git
git push -u origin main
```

### 3. Create Your Cloudflare D1 Database
Log in with Wrangler (free Cloudflare account, no card required for Workers/D1/SQLite DO Free Plan):
```bash
npx wrangler login
npx wrangler d1 create inxtaverse-db
```
Copy the printed `database_id` into `wrangler.jsonc`, replacing `REPLACE_WITH_YOUR_D1_DATABASE_ID`.

### 4. Apply Database Migrations
```bash
# Local dev database
npm run db:migrate:local

# Production remote D1 database
npm run db:migrate:remote
```

### 5. Run Locally & Deploy to Cloudflare
```bash
# Local development server
npm run dev

# Deploy to Cloudflare Workers Free Plan
npm run deploy
```

### 6. (Optional) Connect GitHub Auto-Deploy in Cloudflare Dashboard
1. Open the **Cloudflare Dashboard → Workers & Pages → inxtaverse → Settings → Builds**.
2. Connect your GitHub repository `inxtaverse` (`main` branch).
3. Set build command to `npm run typecheck` and deploy command to `npx wrangler deploy`.
4. Never commit `.dev.vars` or TURN secrets to GitHub.

### 7. (Optional) Enable Cloudflare Realtime TURN Later
Only if you encounter strict-NAT call drops and explicitly approve enabling Realtime TURN in Cloudflare:
```bash
npx wrangler secret put CF_TURN_KEY_ID
npx wrangler secret put CF_TURN_API_TOKEN
```

---

## Security Highlights
- **Salted PBKDF2-SHA256** (100,000 iterations) via Web Crypto API for password hashing.
- **Opaque SHA-256-hashed session tokens** stored in D1 with `HttpOnly`, `Secure` (HTTPS), `SameSite=Lax` cookies.
- **Strict Same-Origin checks** on all mutating API requests.
- **Parameterized SQL queries** everywhere to prevent SQL injection.
- **Zero `innerHTML` with user-supplied data** — strict `textContent` rendering prevents XSS.
- **Content-Security-Policy**, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Permissions-Policy`.

---

## Pre-Launch Quality Checklist (Two Real Devices)
- [ ] Register two distinct accounts (`@user1` and `@user2`) on desktop and Android Chrome.
- [ ] Verify login persists across page refresh and logout clears session.
- [ ] Send messages both ways and verify instant delivery, timestamps, and `✓` → `✓✓` → cyan `✓✓` ticks.
- [ ] Refresh both devices and confirm all messages remain permanently saved.
- [ ] Delete your own message and confirm it becomes *"This message was deleted"* on both screens.
- [ ] Start a 1:1 **Audio Call** between two devices: verify incoming screen, accept/reject, mute/unmute, speaker toggle, live timer, end call, and call history entry.
- [ ] Start a 1:1 **Video Call** between two devices: verify camera/mic permission prompt, remote video, self-view PiP, camera on/off, front/back flip (on Android), and clean disconnection.
- [ ] Check browser DevTools console for zero errors and verify mobile layout responsiveness.

## Open Public Accounts & Ranger Stark First-7 Badge
- Every account created via Phone OTP is **open/public** by default (`is_public = 1`): anyone can view, message, audio call, or video call anyone directly.
- The **first 7 accounts ever registered** (`account_number <= 7`) automatically earn the official **Ranger Stark badge** (`has_ranger_badge = 1`), rendered next to their name across Chats, Groups, Open Profiles, Moments, and Calls. Account 8 onwards starts with `has_ranger_badge = 0`.
- Payment/subscription billing for badges is intentionally deferred for later.

## Real Phone OTP Setup (Optional SMS Providers)
- Migration `migrations/0003_phone_otp_and_badges.sql` stores salted SHA-256 OTP hashes in Cloudflare D1 with 5-minute expiry, 30s resend cooldown, and 5-attempt lockout.
- **Free Test Mode (₹0 cost):** Works immediately out of the box when no SMS secrets are set. `/api/auth/send-otp` returns `deliveryMode: "dev"` with `devOtp` so you can verify the real server-side OTP check end-to-end.
- **Live Carrier SMS (Production):** Configure either **MSG91** (recommended for India) or **Twilio** as Cloudflare Worker Secrets (never commit keys to GitHub):
  ```bash
  # Option A: MSG91 (India)
  npx wrangler secret put MSG91_AUTH_KEY
  npx wrangler secret put MSG91_TEMPLATE_ID

  # Option B: Twilio SMS
  npx wrangler secret put TWILIO_ACCOUNT_SID
  npx wrangler secret put TWILIO_AUTH_TOKEN
  npx wrangler secret put TWILIO_FROM_NUMBER
  ```
