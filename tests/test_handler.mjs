/**
 * ReviewGuard — router integration tests with a mocked fetch layer.
 * Supabase REST, Groq, Google OAuth, GBP and WhatsApp are all faked in-memory.
 * Run: node --test tests/test_handler.mjs
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { signSession, encryptSecret } from "../worker/lib.js";

const ENV = {
  SUPABASE_URL: "https://test.supabase.co",
  SUPABASE_SERVICE_KEY: "test-service-key",
  SESSION_SECRET: "test-session-secret-0123456789abcdef",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  GROQ_API_KEY: "test-groq-key",
  GOOGLE_CLIENT_ID: "test-client-id",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  APP_URL: "https://app.test",
  WHATSAPP_TOKEN: "test-wa-token",
  WHATSAPP_PHONE_NUMBER_ID: "12345",
  WHATSAPP_VERIFY_TOKEN: "verify-me",
  WHATSAPP_APP_SECRET: "wa-app-secret",
};

const UID = "11111111-1111-1111-1111-111111111111";
const LOC_ID = "22222222-2222-2222-2222-222222222222";
const REV_ID = "33333333-3333-3333-3333-333333333333";
const DRAFT_ID = "44444444-4444-4444-4444-444444444444";

let tables;
let groqCalls = [];
let gbpPuts = [];
let waSends = [];

function resetTables() {
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  tables = {
    users: [{ id: UID, email: "owner@test.com", name: "Owner", plan: "free", drafts_used: 10, usage_month: month, whatsapp_number: null }],
    gbp_tokens: [],
    locations: [{ id: LOC_ID, user_id: UID, account_id: "acc1", location_id: "loc1", name: "Test Cafe", address: "1 Main St", review_link: null, last_poll_at: null, connected_at: now.toISOString() }],
    tone_samples: [],
    reviews: [{
      id: REV_ID, location_id: LOC_ID, gbp_name: "accounts/acc1/locations/loc1/reviews/rev1",
      author_name: "Priya", rating: 5, text: "Great coffee!", published_at: now.toISOString(),
      has_owner_reply: false, owner_reply_text: null, owner_reply_at: null, created_at: now.toISOString(),
      locations: { user_id: UID, account_id: "acc1", location_id: "loc1", name: "Test Cafe" },
    }],
    drafts: [],
    approval_tokens: [],
    whatsapp_log: [],
    digest_log: [],
  };
  groqCalls = []; gbpPuts = []; waSends = [];
}

function nestedGet(obj, dotted) {
  return dotted.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);
}

function matches(row, params) {
  for (const [k, v] of params) {
    if (["select", "order", "limit", "on_conflict"].includes(k)) continue;
    const m = /^eq\.(.*)$/.exec(v);
    if (m) { if (String(nestedGet(row, k)) !== m[1]) return false; continue; }
    const mi = /^in\.\((.*)\)$/.exec(v);
    if (mi) { if (!mi[1].split(",").includes(String(nestedGet(row, k)))) return false; continue; }
    const ne = /^neq\.(.*)$/.exec(v);
    if (ne) { if (String(nestedGet(row, k)) === ne[1]) return false; continue; }
  }
  return true;
}

async function fakeSupabase(url, opts = {}) {
  const u = new URL(url);
  const table = u.pathname.split("/").pop();
  const params = [...u.searchParams.entries()];
  const method = (opts.method || "GET").toUpperCase();
  const rows = tables[table] || [];
  const limit = parseInt(u.searchParams.get("limit") || "1000", 10);

  if (method === "GET") {
    return Response.json(rows.filter((r) => matches(r, params)).slice(0, limit));
  }
  if (method === "POST") {
    const body = JSON.parse(opts.body);
    const onConflict = u.searchParams.get("on_conflict");
    if (onConflict === "email") {
      const ex = rows.find((r) => r.email === body.email);
      if (ex) { Object.assign(ex, body); return Response.json([ex], { status: 201 }); }
    }
    if (onConflict === "user_id") {
      const ex = rows.find((r) => r.user_id === body.user_id);
      if (ex) { Object.assign(ex, body); return Response.json([ex], { status: 201 }); }
    }
    if (onConflict === "user_id,account_id,location_id") {
      const ex = rows.find((r) => r.user_id === body.user_id && r.account_id === body.account_id && r.location_id === body.location_id);
      if (ex) { Object.assign(ex, body); return Response.json([ex], { status: 201 }); }
    }
    const row = { id: crypto.randomUUID(), ...body };
    rows.push(row);
    return Response.json([row], { status: 201 });
  }
  if (method === "PATCH") {
    const body = JSON.parse(opts.body);
    const hit = rows.filter((r) => matches(r, params));
    hit.forEach((r) => Object.assign(r, body));
    return Response.json(hit);
  }
  if (method === "DELETE") {
    const keep = rows.filter((r) => !matches(r, params));
    tables[table] = keep;
    return Response.json([]);
  }
  return Response.json({ error: "unsupported" }, { status: 400 });
}

async function fakeFetch(url, opts = {}) {
  const s = String(url);
  if (s.startsWith(ENV.SUPABASE_URL)) return fakeSupabase(s, opts);
  if (s.includes("api.groq.com")) {
    groqCalls.push(JSON.parse(opts.body));
    return Response.json({ choices: [{ message: { content: "Thank you so much, Priya! We're thrilled you loved the coffee. — Team Test Cafe" } }] });
  }
  if (s.includes("mybusiness.googleapis.com") && s.endsWith("/reply") && (opts.method || "GET") === "PUT") {
    gbpPuts.push({ url: s, body: JSON.parse(opts.body) });
    return Response.json({});
  }
  if (s.includes("mybusinessaccountmanagement.googleapis.com")) {
    return Response.json({ accounts: [] });
  }
  if (s.includes("mybusinessbusinessinformation.googleapis.com")) {
    return Response.json({ locations: [] });
  }
  if (s.includes("oauth2.googleapis.com/token")) {
    return Response.json({ access_token: "refreshed-token", expires_in: 3600 });
  }
  if (s.includes("graph.facebook.com")) {
    waSends.push(JSON.parse(opts.body));
    return Response.json({ messages: [{ id: "wamid.test123" }] });
  }
  if (s.includes("api.resend.com")) return Response.json({ id: "re_123" });
  return Response.json({ error: "unmocked: " + s }, { status: 404 });
}

let router;
beforeEach(async () => {
  resetTables();
  globalThis.fetch = fakeFetch;
  if (!router) ({ router } = await import("../worker/index.js"));
});

async function sessionCookie(uid = UID) {
  const tok = await signSession(ENV.SESSION_SECRET, { uid });
  return `rg_session=${encodeURIComponent(tok)}`;
}

function req(path, { method = "GET", body = null, cookie = null, query = "" } = {}) {
  return new Request(`https://app.test${path}${query}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

// --- tests ------------------------------------------------------------------
test("health reports config state", async () => {
  const res = await router(req("/api/health"), ENV);
  const d = await res.json();
  assert.equal(d.service, "reviewguard");
  assert.equal(d.configured, true);
  assert.equal(d.whatsapp, true);
  assert.equal(d.groq, true);
});

test("health flags missing config", async () => {
  const res = await router(req("/api/health"), {});
  const d = await res.json();
  assert.equal(d.configured, false);
  assert.ok(d.missing.includes("SUPABASE_URL/SUPABASE_SERVICE_KEY"));
});

test("protected routes reject anonymous callers", async () => {
  for (const p of ["/api/stats", "/api/reviews", "/api/locations", "/api/auth/me"]) {
    const res = await router(req(p), ENV);
    assert.equal(res.status, 401, p);
    const d = await res.json();
    assert.equal(d.code, "auth_required");
  }
});

test("auth/me returns plan + usage", async () => {
  const res = await router(req("/api/auth/me", { cookie: await sessionCookie() }), ENV);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.user.email, "owner@test.com");
  assert.equal(d.user.plan, "free");
  assert.equal(d.user.drafts_limit, 10);
  assert.equal(d.user.drafts_used, 10);
});

test("draft generation is blocked at the free tier limit", async () => {
  const res = await router(
    req("/api/drafts/generate", { method: "POST", body: { review_id: REV_ID }, cookie: await sessionCookie() }), ENV);
  assert.equal(res.status, 402);
  const d = await res.json();
  assert.equal(d.code, "tier_limit");
  assert.equal(groqCalls.length, 0, "Groq must not be called when gated");
});

test("draft generation succeeds under the limit and calls Groq", async () => {
  tables.users[0].drafts_used = 2;
  const res = await router(
    req("/api/drafts/generate", { method: "POST", body: { review_id: REV_ID }, cookie: await sessionCookie() }), ENV);
  assert.equal(res.status, 201);
  const d = await res.json();
  assert.ok(d.draft.id);
  assert.equal(d.draft.status, "pending");
  assert.match(d.draft.draft_text, /Thank you/);
  assert.equal(groqCalls.length, 1);
  assert.match(groqCalls[0].messages[0].content, /Test Cafe/);
  assert.equal(tables.users[0].drafts_used, 3, "usage counter increments");
});

test("draft generation rejects bad review ids", async () => {
  const res = await router(
    req("/api/drafts/generate", { method: "POST", body: { review_id: "nope" }, cookie: await sessionCookie() }), ENV);
  assert.equal(res.status, 400);
});

test("approve posts the reply to Google and marks everything posted", async () => {
  tables.users[0].drafts_used = 0;
  // seed encrypted GBP tokens (valid, unexpired)
  tables.gbp_tokens.push({
    user_id: UID,
    access_token_enc: await encryptSecret(ENV.ENCRYPTION_KEY, "ya29.valid"),
    refresh_token_enc: await encryptSecret(ENV.ENCRYPTION_KEY, "refresh.valid"),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    scope: "business.manage",
  });
  // seed a pending draft
  tables.drafts.push({
    id: DRAFT_ID, review_id: REV_ID, draft_text: "Thanks Priya!", status: "pending",
    final_text: null, decided_at: null, created_at: new Date().toISOString(),
    reviews: tables.reviews[0],
  });
  const res = await router(
    req(`/api/drafts/${DRAFT_ID}/approve`, { method: "POST", body: {}, cookie: await sessionCookie() }), ENV);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.posted, true);
  assert.equal(gbpPuts.length, 1);
  assert.match(gbpPuts[0].url, /accounts\/acc1\/locations\/loc1\/reviews\/rev1\/reply/);
  assert.equal(gbpPuts[0].body.comment, "Thanks Priya!");
  assert.equal(tables.drafts[0].status, "posted");
  assert.equal(tables.reviews[0].has_owner_reply, true);
});

test("approve with edited text posts the edited version", async () => {
  tables.users[0].drafts_used = 0;
  tables.gbp_tokens.push({
    user_id: UID,
    access_token_enc: await encryptSecret(ENV.ENCRYPTION_KEY, "ya29.valid"),
    refresh_token_enc: await encryptSecret(ENV.ENCRYPTION_KEY, "refresh.valid"),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    scope: "business.manage",
  });
  tables.drafts.push({
    id: DRAFT_ID, review_id: REV_ID, draft_text: "Thanks!", status: "pending",
    final_text: null, decided_at: null, created_at: new Date().toISOString(),
    reviews: tables.reviews[0],
  });
  const res = await router(
    req(`/api/drafts/${DRAFT_ID}/approve`, {
      method: "POST", body: { final_text: "Custom edited reply." }, cookie: await sessionCookie(),
    }), ENV);
  assert.equal(res.status, 200);
  assert.equal(gbpPuts[0].body.comment, "Custom edited reply.");
  assert.equal(tables.drafts[0].status, "posted");
});

test("one-tap approve link works with a valid token", async () => {
  tables.gbp_tokens.push({
    user_id: UID,
    access_token_enc: await encryptSecret(ENV.ENCRYPTION_KEY, "ya29.valid"),
    refresh_token_enc: await encryptSecret(ENV.ENCRYPTION_KEY, "refresh.valid"),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    scope: "business.manage",
  });
  tables.drafts.push({
    id: DRAFT_ID, review_id: REV_ID, draft_text: "Thanks Priya!", status: "pending",
    final_text: null, decided_at: null, created_at: new Date().toISOString(),
    reviews: tables.reviews[0],
  });
  tables.approval_tokens.push({
    id: crypto.randomUUID(), draft_id: DRAFT_ID, token: "onetap123",
    expires_at: new Date(Date.now() + 86400000).toISOString(), used_at: null,
    drafts: tables.drafts[0],
  });
  const res = await router(req("/api/approve/onetap123"), ENV);
  assert.equal(res.status, 200);
  assert.equal(gbpPuts.length, 1);
  assert.equal(tables.drafts[0].status, "posted");
  assert.ok(tables.approval_tokens[0].used_at, "token single-use");
});

test("one-tap approve rejects unknown tokens", async () => {
  const res = await router(req("/api/approve/nope"), ENV);
  assert.equal(res.status, 200); // HTML page, not JSON
  const html = await res.text();
  assert.match(html, /expired or already used/);
});

test("WhatsApp webhook verification echoes the challenge", async () => {
  const res = await router(
    req("/api/webhooks/whatsapp", { query: "?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=CH123" }), ENV);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "CH123");
});

test("WhatsApp webhook rejects bad verify tokens", async () => {
  const res = await router(
    req("/api/webhooks/whatsapp", { query: "?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CH123" }), ENV);
  assert.equal(res.status, 403);
});

test("tone samples CRUD", async () => {
  const cookie = await sessionCookie();
  const add = await router(req("/api/tone-samples", { method: "POST", body: { sample_text: "Thanks a lot, see you soon! — Team" }, cookie }), ENV);
  assert.equal(add.status, 201);
  const list = await router(req("/api/tone-samples", { cookie }), ENV);
  const d = await list.json();
  assert.equal(d.samples.length, 1);
  const del = await router(req(`/api/tone-samples/${d.samples[0].id}`, { method: "DELETE", cookie }), ENV);
  assert.equal(del.status, 200);
  assert.equal(tables.tone_samples.length, 0);
});

test("settings validates WhatsApp numbers", async () => {
  const cookie = await sessionCookie();
  const bad = await router(req("/api/settings", { method: "POST", body: { whatsapp_number: "12345" }, cookie }), ENV);
  assert.equal(bad.status, 400);
  const good = await router(req("/api/settings", { method: "POST", body: { whatsapp_number: "+919876543210" }, cookie }), ENV);
  assert.equal(good.status, 200);
  assert.equal(tables.users[0].whatsapp_number, "+919876543210");
});

test("stats aggregate from synced reviews", async () => {
  const cookie = await sessionCookie();
  const res = await router(req("/api/stats", { cookie }), ENV);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.stats.total, 1);
  assert.equal(d.stats.unanswered, 1);
  assert.equal(d.stats.avgRating, 5);
});

test("POST /api/reviews adds a manual review", async () => {
  const cookie = await sessionCookie();
  const res = await router(req("/api/reviews", {
    method: "POST",
    body: { location_id: LOC_ID, author_name: "Walk-in fan", rating: 5, text: "Amazing dosa!" },
    cookie,
  }), ENV);
  assert.equal(res.status, 201);
  const d = await res.json();
  assert.ok(d.review.id);
  assert.equal(d.review.gbp_name, null);
  assert.equal(d.review.rating, 5);
  assert.equal(tables.reviews.length, 2);
});

test("POST /api/reviews validates input", async () => {
  const cookie = await sessionCookie();
  const badRating = await router(req("/api/reviews", {
    method: "POST", body: { location_id: LOC_ID, rating: 9, text: "x".repeat(10) }, cookie,
  }), ENV);
  assert.equal(badRating.status, 400);
  const badLoc = await router(req("/api/reviews", {
    method: "POST", body: { location_id: "99999999-9999-9999-9999-999999999999", rating: 5, text: "x".repeat(10) }, cookie,
  }), ENV);
  assert.equal(badLoc.status, 404);
  const badDate = await router(req("/api/reviews", {
    method: "POST", body: { location_id: LOC_ID, rating: 5, text: "x".repeat(10), published_at: "not-a-date" }, cookie,
  }), ENV);
  assert.equal(badDate.status, 400);
  const noAuth = await router(req("/api/reviews", {
    method: "POST", body: { location_id: LOC_ID, rating: 5, text: "x".repeat(10) },
  }), ENV);
  assert.equal(noAuth.status, 401);
});

test("DELETE /api/reviews removes a manual review only", async () => {
  const cookie = await sessionCookie();
  tables.reviews.push({
    id: "55555555-5555-5555-5555-555555555555", location_id: LOC_ID, gbp_name: null,
    author_name: "Manual", rating: 4, text: "Nice", published_at: new Date().toISOString(),
    has_owner_reply: false, owner_reply_text: null, owner_reply_at: null, created_at: new Date().toISOString(),
    locations: { user_id: UID },
  });
  const ok = await router(req("/api/reviews/55555555-5555-5555-5555-555555555555", { method: "DELETE", cookie }), ENV);
  assert.equal(ok.status, 200);
  assert.equal(tables.reviews.length, 1);
  // Synced Google review (gbp_name set) cannot be deleted here
  const synced = await router(req(`/api/reviews/${REV_ID}`, { method: "DELETE", cookie }), ENV);
  assert.equal(synced.status, 409);
  const d = await synced.json();
  assert.equal(d.code, "synced_review");
  // Unknown id
  const gone = await router(req("/api/reviews/66666666-6666-6666-6666-666666666666", { method: "DELETE", cookie }), ENV);
  assert.equal(gone.status, 404);
});

test("approve on a manual review stores the reply without posting to Google", async () => {
  tables.drafts.push({
    id: DRAFT_ID, review_id: REV_ID, draft_text: "Thanks!", status: "pending",
    final_text: null, decided_at: null, created_at: new Date().toISOString(),
    reviews: { ...tables.reviews[0], gbp_name: null }, // manual: no Google link
  });
  const res = await router(
    req(`/api/drafts/${DRAFT_ID}/approve`, { method: "POST", body: {}, cookie: await sessionCookie() }), ENV);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.posted_to_google, false);
  assert.equal(gbpPuts.length, 0, "must not call Google for manual reviews");
  assert.equal(tables.drafts[0].status, "posted");
});

test("oauth start with missing keys returns an honest error page, never a fake connect", async () => {
  const res = await router(req("/api/auth/google"), { ...ENV, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" });
  assert.equal(res.status, 503);
  const html = await res.text();
  assert.match(html, /GOOGLE_CLIENT_ID/);
  assert.doesNotMatch(html, /connected ✓/i);
});

test("non-API paths delegate to the static frontend when configured", async () => {
  const envWithAssets = {
    ...ENV,
    ASSETS: { fetch: async (r) => new Response("ASSET:" + new URL(r.url).pathname) },
  };
  const res = await router(req("/"), envWithAssets);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ASSET:/");
  // /api paths still 404 as JSON, not assets
  const api404 = await router(req("/api/nope", { cookie: await sessionCookie() }), envWithAssets);
  assert.equal(api404.status, 404);
  assert.equal((await api404.json()).error, "Not found");
});

test("non-API paths 404 honestly when no static frontend is bound", async () => {
  const res = await router(req("/"), ENV);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /404/);
});
