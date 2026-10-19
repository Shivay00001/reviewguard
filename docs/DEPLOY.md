# ReviewGuard — Deploy Guide ($0)

## Architecture

```
Cloudflare Worker →  worker/index.js + [assets] frontend/   (API + cron + dashboard, one origin)
Supabase          →  Postgres (free tier)
Groq              →  Llama 3.3 70B drafts (free tier)
Meta WhatsApp     →  approve-flow alerts (free tier)
Google            →  Business Profile API (free, needs approval)
```

## Deploy the Worker

```bash
cd ~/workspace/reviewguard/worker
npm i -g wrangler        # once
wrangler login
# set secrets first (see docs/SETUP.md), then:
wrangler deploy
# → https://reviewguard-api.<you>.workers.dev
```

**Single deploy:** `wrangler.toml` has `[assets] directory = "../frontend"`, so
`wrangler deploy` ships the API **and** the dashboard together. The Worker serves
`frontend/` for every non-`/api` path, so auth cookies and the OAuth redirect
(`…/api/auth/callback`) work on one origin with no CORS setup. The dashboard
calls the API same-origin by default.

Cron triggers are in `wrangler.toml`:
- `*/15 * * * *` — review polling
- `0 4 * * 1` — weekly digest (Mon 09:30 IST)

Verify crons attached: `wrangler deployments list` / dashboard → Triggers.

## (Optional) Split deploy: frontend on Cloudflare Pages

If you prefer two tiers, deploy `frontend/` to Pages separately:

```bash
cd ~/workspace/reviewguard/frontend
npx wrangler pages deploy . --project-name reviewguard
# → https://reviewguard.pages.dev
```

Then point the dashboard at the Worker — uncomment at the top of `frontend/index.html`:

```html
<script>window.RG_CONFIG = { API_BASE: "https://reviewguard-api.<you>.workers.dev" };</script>
```

**Warning for the split setup:** session cookies are set on the Worker origin, so
the browser must treat `reviewguard.pages.dev` as trusted for cross-origin
credentials, and the Worker's CORS headers need your Pages domain instead of
`*`. Same-origin (default) avoids all of this.

## Post-deploy checklist

1. `GET /api/health` → `"configured": true`, no `missing` keys.
2. Update `APP_URL` in `wrangler.toml` → `wrangler deploy` again.
3. Add the Worker callback URL to the Google OAuth client redirect URIs:
   `https://reviewguard-api.<you>.workers.dev/api/auth/callback`
4. Meta WhatsApp webhook → `https://reviewguard-api.<you>.workers.dev/api/webhooks/whatsapp`
5. Connect GBP from the landing page, **Settings → Re-sync from Google**.
6. Add 3 tone samples (**Your voice** tab).
7. Post a test review on your own listing → within 15 min you get a WhatsApp
   draft → tap **Approve** → reply goes live on Google.

## The $9/mo Pro checkout (not yet wired)

Tier gates (`checkTierLimit`, `drafts_used`, plan checks) are live in the Worker.
To collect money, add one of:

- **Paddle** (recommended for India — handles GST): create a $9/mo product,
  add a webhook route `/api/billing/paddle` that flips `users.plan` to `pro`.
- **Razorpay** subscriptions (INR billing).

This is the only piece waiting on his accounts/keys — everything else is done.

## Rollback

Workers: `wrangler rollback`. Pages: dashboard → Deployments → Rollback.
Database: schema is additive; keep a `pg_dump` before major changes.
