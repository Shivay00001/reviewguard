/**
 * ReviewGuard — unit tests for worker/lib.js (pure functions, no I/O).
 * Run: node --test tests/test_lib.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PLANS, checkTierLimit, isCurrentUsageMonth,
  sanitizeText, isValidRating, isValidE164, isValidUuid,
  GBP, buildDraftPrompt, buildApprovalMessage, buildApproveUrl,
  signSession, verifySession, randomToken,
  encryptSecret, decryptSecret, computeStats,
} from "../worker/lib.js";

// --- tiers ---------------------------------------------------------------
test("free tier allows drafts under the limit", () => {
  const r = checkTierLimit({ plan: "free", draftsUsed: 3 });
  assert.equal(r.allowed, true);
  assert.equal(r.remaining, 7);
});

test("free tier blocks at the limit with upgrade reason", () => {
  const r = checkTierLimit({ plan: "free", draftsUsed: 10 });
  assert.equal(r.allowed, false);
  assert.equal(r.remaining, 0);
  assert.match(r.reason, /Upgrade to Pro/);
});

test("pro tier is unlimited", () => {
  const r = checkTierLimit({ plan: "pro", draftsUsed: 9999 });
  assert.equal(r.allowed, true);
  assert.equal(r.remaining, -1);
});

test("unknown plan falls back to free", () => {
  const r = checkTierLimit({ plan: "nope", draftsUsed: 0 });
  assert.equal(r.allowed, true);
  assert.equal(r.remaining, 10);
});

test("usage month detection", () => {
  assert.equal(isCurrentUsageMonth("2026-10", new Date("2026-10-20T00:00:00Z")), true);
  assert.equal(isCurrentUsageMonth("2026-09", new Date("2026-10-20T00:00:00Z")), false);
});

// --- validation ----------------------------------------------------------
test("sanitizeText strips control chars and truncates", () => {
  assert.equal(sanitizeText("hi\u0000there\u0007", 100), "hithere");
  assert.equal(sanitizeText("  padded  "), "padded");
  assert.equal(sanitizeText("abcdef", 3), "abc");
  assert.equal(sanitizeText(null), "");
  assert.equal(sanitizeText(42), "");
});

test("isValidRating", () => {
  assert.equal(isValidRating(1), true);
  assert.equal(isValidRating(5), true);
  assert.equal(isValidRating(0), false);
  assert.equal(isValidRating(6), false);
  assert.equal(isValidRating(4.5), false);
  assert.equal(isValidRating("5"), false);
});

test("isValidE164", () => {
  assert.equal(isValidE164("+919876543210"), true);
  assert.equal(isValidE164("+14155552671"), true);
  assert.equal(isValidE164("919876543210"), false);
  assert.equal(isValidE164("+91"), false);
  assert.equal(isValidE164(""), false);
});

test("isValidUuid", () => {
  assert.equal(isValidUuid("123e4567-e89b-12d3-a456-426614174000"), true);
  assert.equal(isValidUuid("not-a-uuid"), false);
  assert.equal(isValidUuid(""), false);
});

// --- GBP urls -------------------------------------------------------------
test("GBP.reviews caps pageSize and orders by updateTime", () => {
  const u = GBP.reviews("acc1", "loc1", 999);
  assert.match(u, /mybusiness\.googleapis\.com\/v4\/accounts\/acc1\/locations\/loc1\/reviews/);
  assert.match(u, /pageSize=50/);
  assert.match(u, /orderBy=updateTime/);
  const u2 = GBP.reviews("acc1", "loc1", 10, "tok123");
  assert.match(u2, /pageToken=tok123/);
});

test("GBP.reply builds the review reply URL", () => {
  const u = GBP.reply("accounts/a1/locations/l1/reviews/r1");
  assert.equal(u, "https://mybusiness.googleapis.com/v4/accounts/a1/locations/l1/reviews/r1/reply");
});

test("GBP.oauthAuthUrl requests business.manage + offline", () => {
  const u = GBP.oauthAuthUrl({ clientId: "cid", redirectUri: "https://x/cb", state: "s1" });
  assert.match(u, /accounts\.google\.com/);
  assert.match(u, /business\.manage/);
  assert.match(u, /access_type=offline/);
  assert.match(u, /prompt=consent/);
});

// --- draft prompt ----------------------------------------------------------
test("buildDraftPrompt tailors to sentiment + tone samples", () => {
  const pos = buildDraftPrompt({ businessName: "GlowStudio", rating: 5, reviewText: "Great haircut!", toneSamples: ["Thanks Priya! — Team Glow"] });
  assert.match(pos, /GlowStudio/);
  assert.match(pos, /POSITIVE/);
  assert.match(pos, /Thanks Priya/);
  const neg = buildDraftPrompt({ businessName: "GlowStudio", rating: 1, reviewText: "Terrible." });
  assert.match(neg, /NEGATIVE/);
  assert.match(neg, /do NOT argue/);
  const neu = buildDraftPrompt({ businessName: "B", rating: 3, reviewText: "ok" });
  assert.match(neu, /NEUTRAL/);
  assert.match(pos, /under 80 words/);
});

// --- whatsapp --------------------------------------------------------------
test("buildApprovalMessage stays within WhatsApp limits", () => {
  const m = buildApprovalMessage({
    businessName: "GlowStudio", authorName: "Priya", rating: 5,
    reviewText: "x".repeat(500), draftText: "y".repeat(900),
    approveUrl: "https://app.example/api/approve/tok?redirect=1",
    dashboardUrl: "https://app.example/d/1",
  });
  assert.equal(m.messaging_product, "whatsapp");
  assert.ok(m.interactive.body.text.length <= 1024);
  assert.equal(m.interactive.action.buttons.length, 3);
  assert.equal(m.interactive.action.buttons[0].reply.id, "APPROVE");
  assert.equal(m.interactive.action.buttons[1].url.title, "One-tap approve");
});

test("buildApprovalMessage works without an approve url", () => {
  const m = buildApprovalMessage({
    businessName: "B", authorName: "C", rating: 4,
    reviewText: "ok", draftText: "thanks",
    dashboardUrl: "https://app.example/d/1",
  });
  assert.equal(m.interactive.action.buttons.length, 2);
});

test("buildApproveUrl joins app url + token", () => {
  assert.equal(buildApproveUrl({ appUrl: "https://app.example/", token: "abc" }),
    "https://app.example/api/approve/abc?redirect=1");
});

// --- sessions ---------------------------------------------------------------
test("session sign/verify roundtrip", async () => {
  const tok = await signSession("secret123", { uid: "user-1" });
  const v = await verifySession("secret123", tok);
  assert.equal(v.uid, "user-1");
});

test("session rejects wrong secret and tampering", async () => {
  const tok = await signSession("secret123", { uid: "user-1" });
  assert.equal(await verifySession("other", tok), null);
  const [p] = tok.split(".");
  assert.equal(await verifySession("secret123", p + ".AAAA"), null);
  assert.equal(await verifySession("secret123", "garbage"), null);
});

test("session rejects expired tokens", async () => {
  const tok = await signSession("secret123", { uid: "u", ttlSec: -10 });
  assert.equal(await verifySession("secret123", tok), null);
});

test("randomToken is unique and url-safe", () => {
  const a = randomToken(), b = randomToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test("AES encrypt/decrypt roundtrip", async () => {
  const enc = await encryptSecret("enc-key", "refresh-token-xyz");
  assert.match(enc, /^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
  assert.equal(await decryptSecret("enc-key", enc), "refresh-token-xyz");
  await assert.rejects(() => decryptSecret("wrong-key", enc));
});

// --- stats -------------------------------------------------------------------
test("computeStats aggregates correctly", () => {
  const reviews = [
    { id: "r1", rating: 5, has_owner_reply: true, published_at: "2026-10-10T00:00:00Z" },
    { id: "r2", rating: 1, has_owner_reply: false, published_at: "2026-10-11T00:00:00Z" },
    { id: "r3", rating: 4, has_owner_reply: false, published_at: "2026-10-12T00:00:00Z" },
  ];
  const drafts = {
    r2: { status: "pending", review_id: "r2" },
    r1: { status: "posted", review_id: "r1", decided_at: "2026-10-10T05:00:00Z" },
  };
  const s = computeStats(reviews, drafts);
  assert.equal(s.total, 3);
  assert.equal(s.answered, 1);
  assert.equal(s.unanswered, 2);
  assert.equal(s.pending, 1);
  assert.equal(s.responseRate, 33);
  assert.equal(s.avgRating, 3.3);
  assert.equal(s.avgResponseHrs, 5);
});

test("computeStats handles empty input", () => {
  const s = computeStats([], {});
  assert.equal(s.total, 0);
  assert.equal(s.responseRate, 0);
  assert.equal(s.avgRating, 0);
  assert.equal(s.avgResponseHrs, null);
});
