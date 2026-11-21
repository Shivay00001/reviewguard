# ReviewGuard — AI Google-review responder for SMBs

Built by [VisionQuantech](https://visionquantech.com) — AI agents, apps & tools for small businesses.

**Pitch:** Every Google review answered within 24 hours — AI drafts it in the owner's voice, the owner taps approve.

## What was built (this build)

Full-stack, production-grade, per the B2B research spec:

| Piece | Path | Status |
|---|---|---|
| Worker API (all routes + 2 cron jobs) | `worker/index.js` | ✅ built, 23 integration tests pass |
| Pure helpers (sessions, tiers, prompts, crypto) | `worker/lib.js` | ✅ built, 23 unit tests pass |
| Dashboard (landing + app, real API client) | `frontend/index.html` + `frontend/app.js` | ✅ — every button calls the Worker API; no demo data |
| Wrangler config (crons: 15-min poll + weekly digest, `[assets]` single-origin deploy) | `worker/wrangler.toml` | ✅ |
| Supabase schema (9 tables, RLS) | `supabase/schema.sql` | ✅ |
| Setup guide (keys checklist) | `docs/SETUP.md` | ✅ |
| Deploy guide (single `wrangler deploy`, $0) | `docs/DEPLOY.md` | ✅ |
| Tests | `tests/` | ✅ 46/46 pass — `npm test` |

**Run tests:** `cd ~/workspace/reviewguard && npm test`

### API surface (worker)
- `GET /api/health` — config self-check
- `GET /api/auth/google` → OAuth start (GBP `business.manage` scope) · `GET /api/auth/callback` · `GET /api/auth/me` · `POST /api/auth/logout`
- `GET /api/locations` · `POST /api/locations/refresh` (pull from Google)
- `GET /api/reviews?filter=all|unanswered|pending` · `GET /api/reviews/pending` · `GET /api/stats`
- `POST /api/reviews` (manually add a review) · `DELETE /api/reviews/:id` (manual reviews only)
- `POST /api/drafts/generate` (Groq, **tier-gated**) · `POST /api/drafts/:id/approve` (posts to Google; manual reviews store locally) · `POST /api/drafts/:id/reject`
- `GET /api/approve/:token` — one-tap WhatsApp approve link (single-use, 7-day expiry)
- `GET/POST/DELETE /api/tone-samples` — owner voice training
- `POST /api/settings` — WhatsApp number (E.164 validated)
- `GET+POST /api/webhooks/whatsapp` — Meta verification + Approve-button replies (signature-verified)
- Cron `*/15 * * * *` — poll GBP → draft → WhatsApp alert; cron `0 4 * * 1` — weekly digest (Resend or dashboard)

### Security
- No secrets in code — everything via Worker env/secrets
- HMAC-signed session cookies (HttpOnly, SameSite=Lax, Secure)
- GBP OAuth tokens AES-256-GCM encrypted at rest
- WhatsApp webhook signature verification (`X-Hub-Signature-256`)
- Input validation on every endpoint; per-IP rate limiting; OAuth `state` CSRF check

### Tier gates (monetization-ready)
Free = 1 location + 10 drafts/mo; Pro ($9/mo) = 10 locations + unlimited + WhatsApp flow. Gates enforced in `checkTierLimit()` + `generateDraftForReview()` with monthly auto-reset. **Checkout not wired** — needs Stripe/Paddle/Razorpay keys (his step); see `docs/DEPLOY.md`.

## Architecture
Single-origin: `wrangler.toml`'s `[assets]` serves `frontend/` from the Worker, so the dashboard and the API share one origin — auth cookies and the OAuth redirect (`…/api/auth/callback`) work with no CORS setup. The dashboard (`frontend/app.js`) is a real API client: Connect goes through the **real Google OAuth flow** (`/api/auth/google`); if `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are missing the Worker returns an honest 503 setup page instead of faking a connection. Drafts are generated **server-side with Groq** — there is no client-side "template engine" fallback, no demo reviews, no localStorage data.

## What needs HIS keys/actions (cannot be automated)
1. **Supabase** project + run `supabase/schema.sql` + `SUPABASE_URL` / `SUPABASE_SERVICE_KEY`
2. **Groq** API key (free tier) → `GROQ_API_KEY` (without it, draft generation returns an honest error)
3. **Google Cloud** OAuth client (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`) **+ GBP Basic API Access approval** (Google form, owner/manager email — without this the reviews API returns 403)
4. **Meta** WhatsApp Cloud API app (`WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`) + webhook URL registration (optional — approvals work in the dashboard without it)
5. `SESSION_SECRET` + `ENCRYPTION_KEY` (random 32+ char strings)
6. (Later) payment provider for Pro checkout
7. Deploy: single command — `cd worker && wrangler deploy` (ships API + dashboard; sets `APP_URL` in `wrangler.toml` first, then add the callback URL to the Google OAuth client)