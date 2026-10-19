# ReviewGuard — Setup Guide

Everything you need to take ReviewGuard from code to live. Total cost: **$0**.

## 1. Supabase (database) — 5 min

1. Create a free project at [supabase.com](https://supabase.com) (no card needed).
2. Open **SQL Editor** → paste the contents of `supabase/schema.sql` → Run.
3. Go to **Project Settings → API** and copy:
   - `Project URL` → `SUPABASE_URL`
   - `service_role` key → `SUPABASE_SERVICE_KEY` (**secret** — never the `anon` key in the Worker)

## 2. Groq (AI drafts) — 2 min

1. Sign up at [console.groq.com](https://console.groq.com) (free tier, no card).
2. **API Keys → Create API Key** → `GROQ_API_KEY`.
3. Model used: `llama-3.3-70b-versatile` (free tier).

## 3. Google Cloud + Business Profile API — 15 min + Google approval wait

This is the one step that needs Google's approval (free, but manual review).

1. [console.cloud.google.com](https://console.cloud.google.com) → create a project (e.g. `reviewguard`).
2. **APIs & Services → OAuth consent screen** → External → fill app name/support email → add scopes:
   - `openid`, `email`, `profile`
   - `https://www.googleapis.com/auth/business.manage`
   - Add your Gmail as a **test user** while in testing mode.
3. **Credentials → Create Credentials → OAuth client ID** → Web application:
   - Authorized redirect URI: `https://<your-worker>.workers.dev/api/auth/callback`
     (after first deploy; add the Pages domain too if you use one)
   - Copy **Client ID** → `GOOGLE_CLIENT_ID`, **Client secret** → `GOOGLE_CLIENT_SECRET`.
4. **Request GBP API access** (required — the API returns 403 without it):
   - Open the [Business Profile API contact form](https://developers.google.com/my-business/content/basic-setup),
     choose **Application for Basic API Access**, and submit with an email that is an
     **owner/manager** of the Business Profile.
   - Enable in your project: **My Business Business Information API**,
     **My Business Account Management API**, and the **Google My Business API** (v4 reviews).

## 4. WhatsApp Cloud API (approve-flow) — 10 min, optional but recommended

1. [developers.facebook.com](https://developers.facebook.com) → create an app → add **WhatsApp** product.
2. Use the **test number** first, or add your own business number.
3. Copy: **temporary/permanent token** → `WHATSAPP_TOKEN`,
   **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`.
4. Webhook: `https://<your-worker>.workers.dev/api/webhooks/whatsapp`
   - Verify token: any random string → `WHATSAPP_VERIFY_TOKEN` (must match Meta dashboard).
   - Subscribe to the **`messages`** field.
5. Get the **App Secret** (App Settings → Basic) → `WHATSAPP_APP_SECRET` (signature verification).
6. Free tier: 1,000 service conversations/month — plenty for the approve flow.

Without WhatsApp configured, approvals happen in the dashboard instead — the product still works.

## 5. Worker secrets

Generate two random strings (32+ chars) for `SESSION_SECRET` and `ENCRYPTION_KEY`:

```bash
cd worker
npx wrangler secret put SUPABASE_SERVICE_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET
npx wrangler secret put ENCRYPTION_KEY
npx wrangler secret put WHATSAPP_TOKEN
npx wrangler secret put WHATSAPP_PHONE_NUMBER_ID
npx wrangler secret put WHATSAPP_VERIFY_TOKEN
npx wrangler secret put WHATSAPP_APP_SECRET
# optional:
npx wrangler secret put RESEND_API_KEY   # weekly digest emails
```

`SUPABASE_URL` and `APP_URL` are non-secret vars — set them in `wrangler.toml` `[vars]`
(APP_URL = your Pages domain, e.g. `https://reviewguard.pages.dev`).

## 6. Quick self-test

```bash
curl https://<your-worker>.workers.dev/api/health
# → {"ok":true,"service":"reviewguard","configured":true,...}
```

Then open the frontend, click **Connect Google Business**, and approve the OAuth consent.
Use **Re-sync from Google** in Settings to pull your locations.

## What the owner must do (can't be automated)

- [ ] Google Cloud project + OAuth client (his Google account)
- [ ] GBP **Basic API Access** form (must come from a profile owner/manager email)
- [ ] Meta developer app for WhatsApp (his Facebook account)
- [ ] Add his WhatsApp number in Settings → WhatsApp alerts
- [ ] (Later) Stripe/Paddle for the $9/mo Pro checkout — tier gates are built, checkout is stubbed
