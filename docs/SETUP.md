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
   - Authorized redirect URIs (add **both**):
     - `https://reviewguard.visionquantech.com/api/auth/callback` ← primary (custom domain, via the `/api/*` worker route — see §6)
     - `https://reviewguard-api.shivaysinghrajputofficial.workers.dev/api/auth/callback` (fallback/direct)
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
4. Webhook: `https://reviewguard.visionquantech.com/api/webhooks/whatsapp`
   (custom domain via the `/api/*` worker route; the workers.dev URL also works)
   - Verify token: any random string → `WHATSAPP_VERIFY_TOKEN` (must match Meta dashboard).
   - Subscribe to the **`messages`** field.
5. Get the **App Secret** (App Settings → Basic) → `WHATSAPP_APP_SECRET` (signature verification).
6. Free tier: 1,000 service conversations/month — plenty for the approve flow.

Without WhatsApp configured, approvals happen in the dashboard instead — the product still works.

## 5. Worker secrets

Generate two random strings (32+ chars) for `SESSION_SECRET` and `ENCRYPTION_KEY`,
then set every secret with the helper (no `wrangler` login needed — uses the
server credential; values are never written to disk):

```bash
cd worker
printf '%s' '<service_role key>'      | python3 set_secret.py reviewguard-api set SUPABASE_SERVICE_KEY
printf '%s' '<groq key>'              | python3 set_secret.py reviewguard-api set GROQ_API_KEY
printf '%s' '<google client id>'      | python3 set_secret.py reviewguard-api set GOOGLE_CLIENT_ID
printf '%s' '<google client secret>'  | python3 set_secret.py reviewguard-api set GOOGLE_CLIENT_SECRET
printf '%s' '<random 32+ chars>'       | python3 set_secret.py reviewguard-api set SESSION_SECRET
printf '%s' '<random 32+ chars>'       | python3 set_secret.py reviewguard-api set ENCRYPTION_KEY
printf '%s' '<wa token>'              | python3 set_secret.py reviewguard-api set WHATSAPP_TOKEN
printf '%s' '<wa phone number id>'    | python3 set_secret.py reviewguard-api set WHATSAPP_PHONE_NUMBER_ID
printf '%s' '<wa verify token>'       | python3 set_secret.py reviewguard-api set WHATSAPP_VERIFY_TOKEN
printf '%s' '<wa app secret>'         | python3 set_secret.py reviewguard-api set WHATSAPP_APP_SECRET
# optional:
printf '%s' '<resend key>'            | python3 set_secret.py reviewguard-api set RESEND_API_KEY   # weekly digest emails
```

(`npx wrangler secret put <NAME>` also works if you have wrangler authenticated.)

`SUPABASE_URL` is a non-secret var — set it as a plain-text binding when the
Supabase project exists (same API used for the deploy; ask the agent to add it),
and `APP_URL` is baked at deploy time (currently `https://reviewguard.visionquantech.com`).

## 6. Connect the API to the custom domain (one-time, Cloudflare dashboard)

The API worker is live, but `reviewguard.visionquantech.com/api/*` must route to it
(API tokens can't create worker routes — this is a 30-second dashboard step):

1. Cloudflare dashboard → **Workers & Pages** → `reviewguard-api` → **Settings** →
   **Domains & Routes** → **Add** → **Route**
2. Route: `reviewguard.visionquantech.com/api/*`, Service: `reviewguard-api`,
   Zone: `visionquantech.com` → **Add route**

Without this, the dashboard calls `/api/*` on the Pages domain and gets the
landing page HTML back instead of API JSON.

## 7. Quick self-test

```bash
curl https://reviewguard.visionquantech.com/api/health
# → {"ok":true,"service":"reviewguard","configured":true,...}
# before secrets: "configured":false + "missing":[...]  (honest, by design)
```

Then open the frontend, click **Connect Google Business**, and approve the OAuth consent.
Use **Re-sync from Google** in Settings to pull your locations.

## What the owner must do (can't be automated)

- [ ] Google Cloud project + OAuth client (his Google account)
- [ ] GBP **Basic API Access** form (must come from a profile owner/manager email)
- [ ] Meta developer app for WhatsApp (his Facebook account)
- [ ] Add his WhatsApp number in Settings → WhatsApp alerts
- [ ] (Later) Stripe/Paddle for the $9/mo Pro checkout — tier gates are built, checkout is stubbed
