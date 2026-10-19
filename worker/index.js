/**
 * ReviewGuard Worker API — AI Google-review responder for SMBs.
 *
 * Routes:
 *   GET  /api/health
 *   GET  /api/auth/google            → start Google OAuth (GBP scope)
 *   GET  /api/auth/callback          → OAuth callback, creates session
 *   GET  /api/auth/me                → current user + plan
 *   POST /api/auth/logout
 *   GET  /api/locations              → connected GBP locations
 *   POST /api/locations/refresh      → pull locations from Google, upsert
 *   GET  /api/reviews?location_id=&filter=  → reviews (+draft state)
 *   POST /api/reviews                 → manually add a review
 *   DELETE /api/reviews/:id           → delete a manually-added review
 *   GET  /api/stats?location_id=     → dashboard stats
 *
 * Non-/api GET/HEAD paths are served from the static frontend via the
 * ASSETS binding ([assets] in wrangler.toml), so the Worker and the
 * dashboard share one origin.
 *   POST /api/drafts/generate        {review_id} → AI draft (tier-gated)
 *   POST /api/drafts/:id/approve     {final_text?} → posts reply to Google
 *   POST /api/drafts/:id/reject      → discard draft
 *   GET  /api/approve/:token         → one-tap WhatsApp approve link
 *   GET  /api/tone-samples   POST /api/tone-samples  DELETE /api/tone-samples/:id
 *   POST /api/settings               {whatsapp_number}
 *   GET  /api/webhooks/whatsapp       → Meta verification
 *   POST /api/webhooks/whatsapp       → incoming WhatsApp (button replies)
 *
 * Cron:  every 15 minutes  → poll GBP reviews, draft replies, WhatsApp alerts
 *         Mondays 04:00 UTC → weekly digest (09:30 IST)
 *
 * Env (never hardcode): SUPABASE_URL, SUPABASE_SERVICE_KEY, GROQ_API_KEY,
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, APP_URL, SESSION_SECRET,
 *   ENCRYPTION_KEY, WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID,
 *   WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET, RESEND_API_KEY (optional)
 */

import {
  PLANS, checkTierLimit, isCurrentUsageMonth,
  sanitizeText, isValidRating, isValidE164, isValidUuid,
  GBP, buildDraftPrompt, buildApprovalMessage, buildApproveUrl,
  signSession, verifySession, randomToken,
  encryptSecret, decryptSecret, computeStats,
} from "./lib.js";

const GROQ_MODEL = "llama-3.3-70b-versatile";
const SESSION_COOKIE = "rg_session";

// ---------------------------------------------------------------------------
// Small HTTP helpers
// ---------------------------------------------------------------------------
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", ...extraHeaders },
  });
}

function err(status, message, code = "error") {
  return json({ error: message, code }, status);
}

function getCookie(request, name) {
  const h = request.headers.get("cookie") || "";
  const m = h.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

// Public origin of the request as seen by the browser.
// When served behind the Pages Function proxy (same custom domain),
// the proxy sets x-forwarded-host/proto so OAuth redirect URIs and
// cookies bind to the public domain, not the workers.dev backend.
function publicOrigin(request) {
  const fh = request.headers.get("x-forwarded-host");
  if (fh) {
    const fp = request.headers.get("x-forwarded-proto") || "https";
    return `${fp}://${fh}`;
  }
  return new URL(request.url).origin;
}

function sessionCookieHeader(token, maxAge = 30 * 24 * 3600) {
  const attrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Secure`;
  return token
    ? `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${attrs}`
    : `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`;
}

// ---------------------------------------------------------------------------
// Rate limiting (in-memory, per isolate — best effort; upgrade to KV for prod)
// ---------------------------------------------------------------------------
const _rl = new Map(); // ip -> {count, reset}
function rateLimited(ip, limit = 60, windowMs = 60000) {
  const now = Date.now();
  const e = _rl.get(ip);
  if (!e || e.reset < now) { _rl.set(ip, { count: 1, reset: now + windowMs }); return false; }
  e.count++;
  if (_rl.size > 5000) _rl.clear();
  return e.count > limit;
}

// ---------------------------------------------------------------------------
// Supabase REST helper (service key — bypasses RLS by design)
// ---------------------------------------------------------------------------
function supaHeaders(env) {
  return {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };
}

async function supa(env, path, { method = "GET", body = undefined, query = "" } = {}) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    throw new Error("Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_KEY missing)");
  }
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}${query}`, {
    method,
    headers: supaHeaders(env),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text.slice(0, 300)}`);
  return data;
}

const db = {
  userById: (env, id) =>
    supa(env, "users", { query: `?id=eq.${id}&select=*` }).then((r) => r[0] || null),
  userByEmail: (env, email) =>
    supa(env, "users", { query: `?email=eq.${encodeURIComponent(email)}&select=*` }).then((r) => r[0] || null),
  upsertUser: (env, row) =>
    supa(env, "users", { method: "POST", body: row, query: "?on_conflict=email" }).then((r) => r[0]),
  patchUser: (env, id, patch) =>
    supa(env, "users", { method: "PATCH", body: patch, query: `?id=eq.${id}` }).then((r) => r[0]),
  tokensFor: (env, userId) =>
    supa(env, "gbp_tokens", { query: `?user_id=eq.${userId}&select=*` }).then((r) => r[0] || null),
  saveTokens: (env, row) =>
    supa(env, "gbp_tokens", { method: "POST", body: row, query: "?on_conflict=user_id" }),
  locationsFor: (env, userId) =>
    supa(env, "locations", { query: `?user_id=eq.${userId}&select=*&order=connected_at.asc` }),
  upsertLocation: (env, row) =>
    supa(env, "locations", { method: "POST", body: row, query: "?on_conflict=user_id,account_id,location_id" }),
  locationById: (env, id, userId) =>
    supa(env, "locations", { query: `?id=eq.${id}&user_id=eq.${userId}&select=*` }).then((r) => r[0] || null),
  reviewsFor: (env, locationIds, limit = 100) =>
    supa(env, "reviews", {
      query: `?location_id=in.(${locationIds.join(",")})&select=*,locations!inner(user_id)&order=published_at.desc&limit=${limit}`,
    }),
  reviewById: (env, id) =>
    supa(env, "reviews", { query: `?id=eq.${id}&select=*,locations!inner(user_id,account_id,location_id,name)` }).then((r) => r[0] || null),
  reviewByGbpName: (env, gbpName) =>
    supa(env, "reviews", { query: `?gbp_name=eq.${encodeURIComponent(gbpName)}&select=*` }).then((r) => r[0] || null),
  insertReview: (env, row) =>
    supa(env, "reviews", { method: "POST", body: row }),
  patchReview: (env, id, patch) =>
    supa(env, "reviews", { method: "PATCH", body: patch, query: `?id=eq.${id}` }),
  draftsForReview: (env, reviewId) =>
    supa(env, "drafts", { query: `?review_id=eq.${reviewId}&select=*&order=created_at.desc` }),
  draftById: (env, id) =>
    supa(env, "drafts", { query: `?id=eq.${id}&select=*,reviews!inner(id,gbp_name,location_id,locations!inner(user_id,account_id,location_id,name))` }).then((r) => r[0] || null),
  insertDraft: (env, row) =>
    supa(env, "drafts", { method: "POST", body: row }).then((r) => r[0]),
  patchDraft: (env, id, patch) =>
    supa(env, "drafts", { method: "PATCH", body: patch, query: `?id=eq.${id}` }),
  pendingDraftsForUser: (env, userId) =>
    supa(env, "drafts", { query: `?select=*,reviews!inner(id,rating,author_name,text,published_at,locations!inner(user_id,name))&status=eq.pending&reviews.locations.user_id=eq.${userId}&order=created_at.desc&limit=50` }),
  insertApprovalToken: (env, row) =>
    supa(env, "approval_tokens", { method: "POST", body: row }).then((r) => r[0]),
  approvalToken: (env, token) =>
    supa(env, "approval_tokens", { query: `?token=eq.${encodeURIComponent(token)}&select=*,drafts!inner(id,status,review_id,final_text,draft_text)` }).then((r) => r[0] || null),
  markTokenUsed: (env, id) =>
    supa(env, "approval_tokens", { method: "PATCH", body: { used_at: new Date().toISOString() }, query: `?id=eq.${id}` }),
  toneSamples: (env, userId) =>
    supa(env, "tone_samples", { query: `?user_id=eq.${userId}&select=*&order=created_at.asc` }),
  addToneSample: (env, row) =>
    supa(env, "tone_samples", { method: "POST", body: row }).then((r) => r[0]),
  deleteToneSample: (env, id, userId) =>
    supa(env, "tone_samples", { method: "DELETE", query: `?id=eq.${id}&user_id=eq.${userId}` }),
  insertWaLog: (env, row) =>
    supa(env, "whatsapp_log", { method: "POST", body: row }),
  insertDigest: (env, row) =>
    supa(env, "digest_log", { method: "POST", body: row }),
};

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------
async function currentUser(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const sess = await verifySession(env.SESSION_SECRET, token);
  if (!sess) return null;
  return db.userById(env, sess.uid);
}

async function requireAuth(request, env) {
  const user = await currentUser(request, env);
  if (!user) return { response: err(401, "Sign in required", "auth_required") };
  return { user };
}

function configError(env) {
  const missing = [];
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) missing.push("SUPABASE_URL/SUPABASE_SERVICE_KEY");
  if (!env.SESSION_SECRET) missing.push("SESSION_SECRET");
  if (!env.ENCRYPTION_KEY) missing.push("ENCRYPTION_KEY");
  return missing;
}

// ---------------------------------------------------------------------------
// Google OAuth
// ---------------------------------------------------------------------------
async function oauthStart(request, env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    // Honest error page for direct browser navigation — never a fake "connected".
    return new Response(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Google OAuth not configured — ReviewGuard</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:60px auto;padding:0 20px;line-height:1.6}code{background:#f1f5f9;padding:2px 6px;border-radius:4px}</style></head>` +
      `<body><h1>Google OAuth isn't configured yet</h1>` +
      `<p>ReviewGuard's server is missing <code>GOOGLE_CLIENT_ID</code> / <code>GOOGLE_CLIENT_SECRET</code>. ` +
      `Set them with <code>wrangler secret put GOOGLE_CLIENT_ID</code> and <code>wrangler secret put GOOGLE_CLIENT_SECRET</code> ` +
      `(see <code>docs/SETUP.md</code>), redeploy, then connect again.</p>` +
      `<p><a href="/">← Back to ReviewGuard</a></p></body></html>`,
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  const state = randomToken(16);
  const url = new URL(request.url);
  const redirectUri = `${publicOrigin(request)}/api/auth/callback`;
  const authUrl = GBP.oauthAuthUrl({ clientId: env.GOOGLE_CLIENT_ID, redirectUri, state });
  const stateToken = await signSession(env.SESSION_SECRET, { uid: `oauth:${state}`, ttlSec: 600 });
  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl,
      "Set-Cookie": sessionCookieHeader(stateToken, 600),
    },
  });
}

async function oauthCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const errParam = url.searchParams.get("error");
  const appBase = env.APP_URL || url.origin;

  if (errParam) return Response.redirect(`${appBase}/?oauth=denied`, 302);
  if (!code || !state) return Response.redirect(`${appBase}/?oauth=error`, 302);

  // CSRF check: state cookie must match
  const stateCookie = getCookie(request, SESSION_COOKIE);
  const sess = stateCookie ? await verifySession(env.SESSION_SECRET, stateCookie) : null;
  if (!sess || sess.uid !== `oauth:${state}`) {
    return Response.redirect(`${appBase}/?oauth=csrf`, 302);
  }

  try {
    const redirectUri = `${publicOrigin(request)}/api/auth/callback`;
    // 1. Exchange code for tokens
    const tokRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri, grant_type: "authorization_code",
      }),
    });
    if (!tokRes.ok) throw new Error(`token exchange failed: ${tokRes.status}`);
    const tok = await tokRes.json();
    if (!tok.refresh_token) {
      // Without a refresh token we cannot poll — force re-consent next time.
      return Response.redirect(`${appBase}/?oauth=norefresh`, 302);
    }
    // 2. Identify the user
    const meRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    if (!meRes.ok) throw new Error(`userinfo failed: ${meRes.status}`);
    const me = await meRes.json();
    if (!me.email) throw new Error("Google did not return an email address");

    // 3. Upsert user + encrypted tokens
    const existing = await db.userByEmail(env, me.email);
    const user = existing || await db.upsertUser(env, {
      email: me.email, google_sub: me.sub, name: me.name || me.email,
    });
    await db.saveTokens(env, {
      user_id: user.id,
      access_token_enc: await encryptSecret(env.ENCRYPTION_KEY, tok.access_token),
      refresh_token_enc: await encryptSecret(env.ENCRYPTION_KEY, tok.refresh_token),
      expires_at: new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString(),
      scope: tok.scope || "",
    });

    // 4. Session cookie
    const session = await signSession(env.SESSION_SECRET, { uid: user.id });
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${appBase}/?connected=1#/app`,
        "Set-Cookie": sessionCookieHeader(session),
      },
    });
  } catch (e) {
    return Response.redirect(`${appBase}/?oauth=error`, 302);
  }
}

// ---------------------------------------------------------------------------
// GBP API with automatic token refresh
// ---------------------------------------------------------------------------
async function gbpAccessToken(env, userId) {
  const row = await db.tokensFor(env, userId);
  if (!row) throw new Error("Google Business Profile is not connected for this user");
  if (new Date(row.expires_at).getTime() > Date.now() + 60000) {
    return decryptSecret(env.ENCRYPTION_KEY, row.access_token_enc);
  }
  // Refresh
  const refreshToken = await decryptSecret(env.ENCRYPTION_KEY, row.refresh_token_enc);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken, grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Google token refresh failed (${res.status}) — reconnect your Business Profile`);
  const tok = await res.json();
  await db.saveTokens(env, {
    user_id: userId,
    access_token_enc: await encryptSecret(env.ENCRYPTION_KEY, tok.access_token),
    refresh_token_enc: row.refresh_token_enc, // refresh token unchanged
    expires_at: new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString(),
    scope: row.scope,
  });
  return tok.access_token;
}

async function gbpFetch(env, userId, url, opts = {}) {
  const token = await gbpAccessToken(env, userId);
  const res = await fetch(url, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  if (res.status === 403) {
    const t = await res.text();
    throw new Error(`Google Business Profile API access denied (403). Your Cloud project needs GBP API approval: ${t.slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(`GBP API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Groq draft generation
// ---------------------------------------------------------------------------
async function groqDraft(env, prompt) {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not configured — add it to generate AI drafts");
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.5,
      max_tokens: 220,
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Groq ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("Groq returned an empty draft");
  return text;
}

// ---------------------------------------------------------------------------
// WhatsApp Cloud API
// ---------------------------------------------------------------------------
function waConfigured(env) {
  return Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);
}

async function sendWhatsApp(env, to, payload) {
  if (!waConfigured(env)) throw new Error("WhatsApp is not configured (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID missing)");
  if (!isValidE164(to)) throw new Error(`Invalid WhatsApp number: ${to}`);
  const res = await fetch(
    `https://graph.facebook.com/v22.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.WHATSAPP_TOKEN}` },
      body: JSON.stringify({ messaging_product: "whatsapp", to: to.replace("+", ""), ...payload, }),
    });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`WhatsApp ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return data.messages?.[0]?.id || null;
}

// ---------------------------------------------------------------------------
// Core: poll one location, draft replies for new reviews
// ---------------------------------------------------------------------------
async function pollLocation(env, location, user) {
  const result = { location: location.name, newReviews: 0, drafts: 0, errors: [] };
  try {
    let pageToken = "";
    const seen = [];
    // Fetch up to 2 pages (100 reviews) — enough for 15-min cadence
    for (let page = 0; page < 2; page++) {
      const data = await gbpFetch(env, user.id,
        GBP.reviews(location.account_id, location.location_id, 50, pageToken));
      for (const r of data.reviews || []) {
        seen.push(r);
        if (await db.reviewByGbpName(env, r.name)) continue;
        const row = {
          location_id: location.id,
          gbp_name: r.name,
          author_name: sanitizeText(r.reviewer?.displayName || "Customer", 120),
          rating: null, // mapped from Google's starRating enum below
          text: sanitizeText(r.comment || "", 4000),
          published_at: r.createTime || null,
          has_owner_reply: Boolean(r.reviewReply),
          owner_reply_text: r.reviewReply ? sanitizeText(r.reviewReply.comment, 2000) : null,
          owner_reply_at: r.reviewReply?.updateTime || null,
        };
        // Map Google starRating enum → int
        const starMap = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
        const m = /^STAR_RATING_(\w+)$/.exec(r.starRating || "");
        row.rating = m && starMap[m[1]] ? starMap[m[1]] : null;
        const created = await db.insertReview(env, row);
        const saved = Array.isArray(created) ? created[0] || row : created || row;
        result.newReviews++;

        // Only draft for reviews WITHOUT an owner reply
        if (!saved.has_owner_reply) {
          const draftRes = await generateDraftForReview(env, user, location, saved);
          if (draftRes.user) user = draftRes.user; // keep usage counter fresh
          if (draftRes.draft) {
            result.drafts++;
            // WhatsApp alert (Pro/Enterprise, or if number set)
            if (user.whatsapp_number && (PLANS[user.plan]?.whatsapp || user.plan === "free")) {
              try {
                const token = (await db.insertApprovalToken(env, {
                  draft_id: draftRes.draft.id,
                  token: randomToken(24),
                  expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
                })).token;
                const appUrl = env.APP_URL || "https://reviewguard.pages.dev";
                const approveUrl = buildApproveUrl({ appUrl, token });
                const payload = buildApprovalMessage({
                  businessName: location.name,
                  authorName: saved.author_name,
                  rating: saved.rating || 5,
                  reviewText: saved.text,
                  draftText: draftRes.draft.draft_text,
                  approveUrl,
                  dashboardUrl: `${appUrl}/#/app/reviews?draft=${draftRes.draft.id}`,
                });
                // Attach approve URL as context: use the token link in footer via body
                const waId = await sendWhatsApp(env, user.whatsapp_number, payload);
                await db.insertWaLog(env, { user_id: user.id, draft_id: draftRes.draft.id, wa_message_id: waId, status: "sent" });
              } catch (waErr) {
                result.errors.push(`WhatsApp: ${waErr.message}`);
              }
            }
          } else if (draftRes.error) {
            result.errors.push(`Draft: ${draftRes.error}`);
          }
        }
      }
      pageToken = data.nextPageToken || "";
      if (!pageToken) break;
    }
    await supa(env, "locations", {
      method: "PATCH", body: { last_poll_at: new Date().toISOString() },
      query: `?id=eq.${location.id}`,
    });
  } catch (e) {
    result.errors.push(e.message);
  }
  return result;
}

/** Tier-gated AI draft generation for one review row. Returns {draft?, error?, user?} (user = refreshed row). */
async function generateDraftForReview(env, user, location, reviewRow) {
  // Monthly usage reset
  const now = new Date();
  if (!isCurrentUsageMonth(user.usage_month, now)) {
    user = await db.patchUser(env, user.id, {
      drafts_used: 0, usage_month: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`,
    });
  }
  const gate = checkTierLimit({ plan: user.plan, draftsUsed: user.drafts_used });
  if (!gate.allowed) return { error: gate.reason, user };

  const samples = (await db.toneSamples(env, user.id)).map((s) => s.sample_text).slice(0, 5);
  const prompt = buildDraftPrompt({
    businessName: location.name,
    rating: reviewRow.rating || 5,
    reviewText: reviewRow.text,
    authorName: reviewRow.author_name,
    toneSamples: samples,
  });
  try {
    const text = await groqDraft(env, prompt);
    const draft = await db.insertDraft(env, { review_id: reviewRow.id, draft_text: text, status: "pending" });
    user = await db.patchUser(env, user.id, { drafts_used: user.drafts_used + 1 });
    return { draft, user };
  } catch (e) {
    return { error: e.message, user };
  }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------
async function handleLocationsRefresh(request, env, user) {
  const data = await gbpFetch(env, user.id, GBP.accounts());
  const accounts = data.accounts || [];
  if (!accounts.length) return err(404, "No Google Business accounts found for this Google user. Make sure the account manages at least one Business Profile.", "no_accounts");
  const plan = PLANS[user.plan] || PLANS.free;
  const existing = await db.locationsFor(env, user.id);
  let added = 0;
  const out = [];
  for (const acc of accounts) {
    const accountId = acc.name.split("/").pop();
    let locs;
    try {
      locs = await gbpFetch(env, user.id, GBP.locations(accountId));
    } catch (e) {
      continue; // skip accounts we can't read
    }
    for (const loc of locs.locations || []) {
      const locationId = loc.name.split("/").pop();
      const addr = loc.storefrontAddress
        ? [loc.storefrontAddress.addressLines?.join(", "), loc.storefrontAddress.locality].filter(Boolean).join(", ") : "";
      const already = existing.find((x) => x.account_id === accountId && x.location_id === locationId);
      if (already) { out.push(already); continue; }
      if (plan.locations >= 0 && existing.length + added >= plan.locations) {
        return json({ locations: out, added, skipped: true, message: `Plan limit: ${plan.locations} location(s) on ${plan.label}. Upgrade to connect more.` }, 200);
      }
      const created = await db.upsertLocation(env, {
        user_id: user.id, account_id: accountId, location_id: locationId,
        name: loc.title || "Unnamed location", address: addr,
      });
      added++;
      out.push(created[0] || created);
    }
  }
  return json({ locations: out.length ? out : existing, added });
}

/** Manually add a review (owner pastes it in — e.g. from a phone notification).
 *  Manually-added reviews have no gbp_name, so they can't be synced or
 *  deleted automatically; approve() stores the reply locally only. */
async function handleReviewAdd(request, env, user) {
  let body;
  try { body = await request.json(); } catch { return err(400, "Invalid JSON body"); }
  const locationId = sanitizeText(body.location_id || "", 40);
  if (!isValidUuid(locationId)) return err(400, "location_id must be a valid UUID");
  const loc = await db.locationById(env, locationId, user.id);
  if (!loc) return err(404, "Location not found");
  const rating = Number(body.rating);
  if (!isValidRating(rating)) return err(400, "rating must be an integer 1–5");
  const author = sanitizeText(body.author_name || "Customer", 120);
  const text = sanitizeText(body.text || "", 4000);
  if (text.length < 2) return err(400, "Review text is required (min 2 chars)");
  let publishedAt = new Date().toISOString();
  if (body.published_at) {
    const d = new Date(body.published_at);
    if (Number.isNaN(d.getTime())) return err(400, "published_at is not a valid date");
    publishedAt = d.toISOString();
  }
  const rows = await db.insertReview(env, {
    location_id: locationId, gbp_name: null,
    author_name: author, rating, text, published_at: publishedAt,
    has_owner_reply: false, owner_reply_text: null, owner_reply_at: null,
  });
  const review = Array.isArray(rows) ? rows[0] : rows;
  return json({ review }, 201);
}

/** Delete a MANUALLY-added review only (gbp_name IS NULL). Synced Google
 *  reviews are managed by the poll and can't be deleted from here. */
async function handleReviewDelete(request, env, user, reviewId) {
  if (!isValidUuid(reviewId)) return err(400, "Invalid review id");
  const review = await db.reviewById(env, reviewId);
  if (!review || review.locations?.user_id !== user.id) return err(404, "Review not found");
  if (review.gbp_name) {
    return err(409, "Synced Google reviews can't be deleted here — only manually-added ones can.", "synced_review");
  }
  await supa(env, "reviews", { method: "DELETE", query: `?id=eq.${reviewId}` });
  return json({ ok: true });
}

async function handleDraftGenerate(request, env, user) {
  let body;
  try { body = await request.json(); } catch { return err(400, "Invalid JSON body"); }
  const reviewId = sanitizeText(body.review_id || "", 40);
  if (!isValidUuid(reviewId)) return err(400, "review_id must be a valid UUID");
  const review = await db.reviewById(env, reviewId);
  if (!review || review.locations?.user_id !== user.id) return err(404, "Review not found");
  if (review.has_owner_reply) return err(409, "This review already has an owner reply on Google", "already_replied");
  const existing = await db.draftsForReview(env, reviewId);
  if (existing.some((d) => d.status === "pending")) {
    return json({ draft: existing.find((d) => d.status === "pending"), reused: true });
  }
  const location = { id: review.location_id, name: review.locations.name };
  const res = await generateDraftForReview(env, user, location, review);
  if (res.error) {
    const code = res.error.includes("limit reached") ? 402 : 500;
    return err(code, res.error, code === 402 ? "tier_limit" : "draft_failed");
  }
  return json({ draft: res.draft }, 201);
}

async function handleDraftApprove(request, env, user, draftId) {
  if (!isValidUuid(draftId)) return err(400, "Invalid draft id");
  const draft = await db.draftById(env, draftId);
  if (!draft || draft.reviews?.locations?.user_id !== user.id) return err(404, "Draft not found");
  if (draft.status !== "pending") return err(409, `Draft is already ${draft.status}`, "bad_state");
  let body = {};
  try { body = await request.json(); } catch { /* optional */ }
  const finalText = sanitizeText(body.final_text || draft.draft_text, 4000);
  if (finalText.length < 2) return err(400, "Reply text is too short");

  // Post to Google — unless this is a manually-added review (no gbp_name),
  // in which case the reply is stored locally only.
  const postsToGoogle = Boolean(draft.reviews.gbp_name);
  if (postsToGoogle) {
    try {
      await gbpFetch(env, user.id, GBP.reply(draft.reviews.gbp_name), {
        method: "PUT", body: JSON.stringify({ comment: finalText }),
      });
    } catch (e) {
      await db.patchDraft(env, draftId, { status: "failed", decided_at: new Date().toISOString() });
      return err(502, `Could not post to Google: ${e.message}`, "google_post_failed");
    }
  }
  const status = body.final_text && body.final_text !== draft.draft_text ? "edited" : "approved";
  await db.patchDraft(env, draftId, { status: "posted", final_text: finalText, decided_at: new Date().toISOString() });
  await db.patchReview(env, draft.review_id, {
    has_owner_reply: true, owner_reply_text: finalText, owner_reply_at: new Date().toISOString(),
  });
  return json({ ok: true, posted: true, posted_to_google: postsToGoogle, status });
}

/** One-tap approve from WhatsApp (link click). No session needed — token auth. */
async function handleOneTapApprove(request, env, token) {
  const appBase = env.APP_URL || new URL(request.url).origin;
  const rec = await db.approvalToken(env, token);
  const fail = (msg) =>
    new Response(
      `<html><body style="font-family:system-ui;padding:40px;text-align:center"><h2>ReviewGuard</h2><p>${msg}</p><a href="${appBase}/#/app">Open dashboard</a></body></html>`,
      { headers: { "Content-Type": "text/html" } });
  if (!rec || rec.used_at || new Date(rec.expires_at) < new Date()) {
    return fail("This approval link is expired or already used.");
  }
  const draft = rec.drafts;
  if (!draft || draft.status !== "pending") return fail("This draft is no longer pending.");
  // Need the review + user context
  const full = await db.draftById(env, draft.id);
  if (!full || !full.reviews.gbp_name) return fail("This draft has no linked Google review.");
  const userId = full.reviews.locations.user_id;
  try {
    await gbpFetch(env, userId, GBP.reply(full.reviews.gbp_name), {
      method: "PUT", body: JSON.stringify({ comment: full.final_text || full.draft_text }),
    });
  } catch (e) {
    return fail(`Could not post to Google: ${sanitizeText(e.message, 200)}`);
  }
  await db.patchDraft(env, draft.id, {
    status: "posted", final_text: full.final_text || full.draft_text, decided_at: new Date().toISOString(),
  });
  await db.patchReview(env, full.review_id, {
    has_owner_reply: true, owner_reply_text: full.final_text || full.draft_text,
    owner_reply_at: new Date().toISOString(),
  });
  await db.markTokenUsed(env, rec.id);
  const url = new URL(request.url);
  if (url.searchParams.get("redirect") === "1") {
    return Response.redirect(`${appBase}/#/app?approved=1`, 302);
  }
  return json({ ok: true, posted: true });
}

// ---------------------------------------------------------------------------
// WhatsApp webhook
// ---------------------------------------------------------------------------
async function handleWaVerify(request, env) {
  const url = new URL(request.url);
  if (url.searchParams.get("hub.mode") === "subscribe" &&
      url.searchParams.get("hub.verify_token") === env.WHATSAPP_VERIFY_TOKEN) {
    return new Response(url.searchParams.get("hub.challenge") || "", { status: 200 });
  }
  return err(403, "Verification failed");
}

async function verifyWaSignature(env, request, rawBody) {
  if (!env.WHATSAPP_APP_SECRET) return true; // skip if not configured
  const sig = request.headers.get("x-hub-signature-256") || "";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.WHATSAPP_APP_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sig === `sha256=${hex}`;
}

async function handleWaIncoming(request, env) {
  const raw = await request.text();
  if (!(await verifyWaSignature(env, request, raw))) return err(403, "Bad signature");
  let payload;
  try { payload = JSON.parse(raw); } catch { return json({ ok: true }); }
  try {
    for (const entry of payload.entry || []) {
      for (const change of entry.changes || []) {
        for (const msg of change.value?.messages || []) {
          const btnId = msg.interactive?.button_reply?.id;
          if (btnId === "APPROVE") {
            // Approve the most recent pending draft for this sender
            const from = msg.from; // digits, no +
            const users = await supa(env, "users", {
              query: `?whatsapp_number=eq.%2B${encodeURIComponent(from)}&select=id&limit=1`,
            });
            if (!users.length) continue;
            const pending = await db.pendingDraftsForUser(env, users[0].id);
            const draft = pending[0];
            if (!draft) continue;
            const full = await db.draftById(env, draft.id);
            const userId = full.reviews.locations.user_id;
            try {
              await gbpFetch(env, userId, GBP.reply(full.reviews.gbp_name), {
                method: "PUT", body: JSON.stringify({ comment: full.draft_text }),
              });
              await db.patchDraft(env, draft.id, {
                status: "posted", final_text: full.draft_text, decided_at: new Date().toISOString(),
              });
              await db.patchReview(env, full.review_id, {
                has_owner_reply: true, owner_reply_text: full.draft_text,
                owner_reply_at: new Date().toISOString(),
              });
              await sendWhatsApp(env, `+${from}`, {
                type: "text",
                text: { body: `Done — your reply is live on Google for ${full.reviews.locations.name}.` },
              }).catch(() => {});
            } catch (e) {
              await sendWhatsApp(env, `+${from}`, {
                type: "text", text: { body: `Couldn't post that reply: ${sanitizeText(e.message, 160)}` },
              }).catch(() => {});
            }
          }
        }
      }
    }
  } catch (e) {
    // never fail the webhook
  }
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Weekly digest
// ---------------------------------------------------------------------------
async function runDigest(env) {
  const users = await supa(env, "users", { query: "?select=id,email,name,whatsapp_number,plan" });
  const end = new Date();
  const start = new Date(end.getTime() - 7 * 86400000);
  const results = [];
  for (const u of users) {
    try {
      const locs = await db.locationsFor(env, u.id);
      const locIds = locs.map((l) => l.id);
      if (!locIds.length) continue;
      const reviews = locIds.length ? await db.reviewsFor(env, locIds, 500) : [];
      const weekReviews = reviews.filter((r) => r.published_at && new Date(r.published_at) >= start);
      const stats = computeStats(weekReviews, {});
      stats.weekReviews = weekReviews.length;
      const line =
        `ReviewGuard weekly digest — ${locs[0]?.name || "your business"}\n` +
        `New reviews: ${stats.weekReviews} | Avg rating: ${stats.avgRating} | Response rate: ${stats.responseRate}% | Unanswered: ${stats.unanswered}`;
      let sentVia = "dashboard";
      if (env.RESEND_API_KEY && u.email) {
        try {
          const r = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: "ReviewGuard <digest@visionquantech.com>",
              to: u.email,
              subject: `Your weekly review digest — ${stats.weekReviews} new reviews`,
              text: line + `\n\nOpen your dashboard: ${env.APP_URL || ""}/#/app`,
            }),
          });
          if (r.ok) sentVia = "email";
        } catch { /* fall through to dashboard */ }
      }
      await db.insertDigest(env, {
        user_id: u.id,
        period_start: start.toISOString().slice(0, 10),
        period_end: end.toISOString().slice(0, 10),
        stats, sent_via: sentVia,
      });
      results.push({ user: u.email, sentVia });
    } catch (e) {
      results.push({ user: u.email, error: e.message });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Main fetch router
// ---------------------------------------------------------------------------
async function router(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") return new Response(null, { headers: CORS });

  // Rate limit public API
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (path.startsWith("/api/") && rateLimited(ip)) {
    return err(429, "Too many requests — slow down", "rate_limited");
  }

  // -- Public ---------------------------------------------------------------
  if (path === "/api/health") {
    const missing = configError(env);
    return json({
      ok: true, service: "reviewguard", time: new Date().toISOString(),
      configured: missing.length === 0,
      missing: missing.length ? missing : undefined,
      whatsapp: waConfigured(env),
      groq: Boolean(env.GROQ_API_KEY),
      googleOAuth: Boolean(env.GOOGLE_CLIENT_ID),
    });
  }
  if (path === "/api/auth/google" && method === "GET") return oauthStart(request, env);
  if (path === "/api/auth/callback" && method === "GET") return oauthCallback(request, env);
  if (path === "/api/webhooks/whatsapp" && method === "GET") return handleWaVerify(request, env);
  if (path === "/api/webhooks/whatsapp" && method === "POST") return handleWaIncoming(request, env);
  if (path.startsWith("/api/approve/") && method === "GET") {
    const token = sanitizeText(path.split("/").pop(), 128);
    return handleOneTapApprove(request, env, token);
  }

  // -- Public static frontend (single-origin deploy via [assets]) -------------
  // No auth: the dashboard itself decides what to show.
  if (!path.startsWith("/api/")) {
    if (env.ASSETS && (method === "GET" || method === "HEAD")) {
      try {
        const asset = await env.ASSETS.fetch(request);
        if (asset.status !== 404) return asset;
      } catch { /* fall through to 404 */ }
    }
    return new Response(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Not found — ReviewGuard</title>` +
      `<style>body{font-family:system-ui,sans-serif;text-align:center;margin-top:80px}</style></head>` +
      `<body><h1>404</h1><p>That page doesn't exist.</p><p><a href="/">← ReviewGuard home</a></p></body></html>`,
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // -- Authenticated ---------------------------------------------------------
  const { user, response } = await requireAuth(request, env);
  if (!user) return response;

  if (path === "/api/auth/me" && method === "GET") {
    const plan = PLANS[user.plan] || PLANS.free;
    return json({
      user: {
        id: user.id, email: user.email, name: user.name,
        plan: user.plan, whatsapp_number: user.whatsapp_number,
        drafts_used: user.drafts_used, drafts_limit: plan.draftsPerMonth,
      },
    });
  }
  if (path === "/api/auth/logout" && method === "POST") {
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookieHeader(null) });
  }
  if (path === "/api/locations" && method === "GET") {
    return json({ locations: await db.locationsFor(env, user.id) });
  }
  if (path === "/api/locations/refresh" && method === "POST") {
    try { return await handleLocationsRefresh(request, env, user); }
    catch (e) { return err(502, e.message, "gbp_error"); }
  }
  if (path === "/api/reviews" && method === "POST") {
    return handleReviewAdd(request, env, user);
  }
  const mReviewDel = path.match(/^\/api\/reviews\/([0-9a-f-]{36})$/i);
  if (mReviewDel && method === "DELETE") {
    return handleReviewDelete(request, env, user, mReviewDel[1]);
  }
  if (path === "/api/reviews" && method === "GET") {
    const locIds = (await db.locationsFor(env, user.id)).map((l) => l.id);
    if (!locIds.length) return json({ reviews: [] });
    const filter = url.searchParams.get("filter") || "all"; // all|unanswered|pending
    const locationId = url.searchParams.get("location_id");
    const ids = locationId && isValidUuid(locationId) ? [locationId] : locIds;
    let reviews = await db.reviewsFor(env, ids, 100);
    reviews = reviews.filter((r) => locIds.includes(r.location_id));
    const drafts = {};
    for (const r of reviews) {
      const d = await db.draftsForReview(env, r.id);
      if (d.length) drafts[r.id] = d[0];
    }
    let out = reviews.map((r) => ({ ...r, draft: drafts[r.id] || null }));
    if (filter === "unanswered") out = out.filter((r) => !r.has_owner_reply && !r.draft);
    if (filter === "pending") out = out.filter((r) => r.draft?.status === "pending");
    return json({ reviews: out });
  }
  if (path === "/api/reviews/pending" && method === "GET") {
    return json({ drafts: await db.pendingDraftsForUser(env, user.id) });
  }
  if (path === "/api/stats" && method === "GET") {
    const locIds = (await db.locationsFor(env, user.id)).map((l) => l.id);
    const locationId = url.searchParams.get("location_id");
    const ids = locationId && isValidUuid(locationId) ? [locationId] : locIds;
    const reviews = ids.length ? await db.reviewsFor(env, ids, 500) : [];
    const draftsByReview = {};
    for (const r of reviews) {
      const d = await db.draftsForReview(env, r.id);
      if (d.length) draftsByReview[r.id] = d[0];
    }
    return json({ stats: computeStats(reviews, draftsByReview) });
  }
  if (path === "/api/drafts/generate" && method === "POST") {
    return handleDraftGenerate(request, env, user);
  }
  const mApprove = path.match(/^\/api\/drafts\/([0-9a-f-]{36})\/approve$/i);
  if (mApprove && method === "POST") return handleDraftApprove(request, env, user, mApprove[1]);
  const mReject = path.match(/^\/api\/drafts\/([0-9a-f-]{36})\/reject$/i);
  if (mReject && method === "POST") {
    const draft = await db.draftById(env, mReject[1]);
    if (!draft || draft.reviews?.locations?.user_id !== user.id) return err(404, "Draft not found");
    if (draft.status !== "pending") return err(409, `Draft is already ${draft.status}`);
    await db.patchDraft(env, draft.id, { status: "rejected", decided_at: new Date().toISOString() });
    return json({ ok: true });
  }
  if (path === "/api/tone-samples" && method === "GET") {
    return json({ samples: await db.toneSamples(env, user.id) });
  }
  if (path === "/api/tone-samples" && method === "POST") {
    let body; try { body = await request.json(); } catch { return err(400, "Invalid JSON"); }
    const text = sanitizeText(body.sample_text || "", 2000);
    if (text.length < 10) return err(400, "Sample is too short (min 10 chars)");
    const existing = await db.toneSamples(env, user.id);
    if (existing.length >= 10) return err(400, "Max 10 tone samples");
    return json({ sample: await db.addToneSample(env, { user_id: user.id, sample_text: text }) }, 201);
  }
  const mToneDel = path.match(/^\/api\/tone-samples\/([0-9a-f-]{36})$/i);
  if (mToneDel && method === "DELETE") {
    await db.deleteToneSample(env, mToneDel[1], user.id);
    return json({ ok: true });
  }
  if (path === "/api/settings" && method === "POST") {
    let body; try { body = await request.json(); } catch { return err(400, "Invalid JSON"); }
    const phone = sanitizeText(body.whatsapp_number || "", 20);
    if (phone && !isValidE164(phone)) {
      return err(400, "whatsapp_number must be E.164 format, e.g. +919876543210");
    }
    const updated = await db.patchUser(env, user.id, { whatsapp_number: phone || null });
    return json({ ok: true, whatsapp_number: updated.whatsapp_number });
  }
  if (path === "/api/digest" && method === "GET") {
    const log = await supa(env, "digest_log", {
      query: `?user_id=eq.${user.id}&select=*&order=sent_at.desc&limit=4`,
    });
    return json({ digests: log });
  }

  return err(404, "Not found");
}

// ---------------------------------------------------------------------------
// Scheduled (cron)
// ---------------------------------------------------------------------------
async function scheduled(event, env) {
  if (event.cron === "0 4 * * 1") {
    await runDigest(env); // weekly digest, Mon 09:30 IST
    return;
  }
  // 15-min review poll
  const users = await supa(env, "users", { query: "?select=id,email,name,whatsapp_number,plan,drafts_used,usage_month" });
  const summary = [];
  for (const u of users) {
    try {
      const hasTokens = await db.tokensFor(env, u.id);
      if (!hasTokens) continue;
      const locs = await db.locationsFor(env, u.id);
      for (const loc of locs) {
        summary.push(await pollLocation(env, loc, u));
      }
    } catch (e) {
      summary.push({ user: u.email, error: e.message });
    }
  }
  console.log("ReviewGuard poll:", JSON.stringify(summary).slice(0, 2000));
}

export default { fetch: router, scheduled };

// Named exports for the test harness
export { router, scheduled, pollLocation, generateDraftForReview, groqDraft, sendWhatsApp, db };
