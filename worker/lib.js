/**
 * ReviewGuard — shared pure helpers (no I/O). Imported by the Worker and by
 * the test suite. All secrets are passed in, never read from globals here.
 */

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------
export const PLANS = {
  free:       { locations: 1, draftsPerMonth: 10, whatsapp: false, label: "Free" },
  pro:        { locations: 10, draftsPerMonth: -1, whatsapp: true, label: "Pro $9/mo" },
  enterprise: { locations: -1, draftsPerMonth: -1, whatsapp: true, label: "Enterprise" },
};

/** @returns {{allowed:boolean, remaining:number, reason:string|null}} */
export function checkTierLimit({ plan = "free", draftsUsed = 0 }) {
  const p = PLANS[plan] || PLANS.free;
  if (p.draftsPerMonth < 0) return { allowed: true, remaining: -1, reason: null };
  const remaining = p.draftsPerMonth - draftsUsed;
  if (remaining <= 0) {
    return {
      allowed: false,
      remaining: 0,
      reason: `Monthly draft limit reached (${p.draftsPerMonth}/mo on ${p.label}). Upgrade to Pro for unlimited drafts.`,
    };
  }
  return { allowed: true, remaining, reason: null };
}

/** @returns {boolean} — is `usageMonth` (YYYY-MM) the current month? */
export function isCurrentUsageMonth(usageMonth, now = new Date()) {
  const cur = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return usageMonth === cur;
}

// ---------------------------------------------------------------------------
// Input validation / sanitization
// ---------------------------------------------------------------------------
export function sanitizeText(s, max = 2000) {
  if (typeof s !== "string") return "";
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max);
}

export function isValidRating(n) {
  return Number.isInteger(n) && n >= 1 && n <= 5;
}

export function isValidE164(phone) {
  return typeof phone === "string" && /^\+[1-9]\d{7,14}$/.test(phone.trim());
}

export function isValidUuid(v) {
  return typeof v === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

// ---------------------------------------------------------------------------
// Google Business Profile API URL builders
// Docs: developers.google.com/my-business (Business Profile APIs)
// Scope required: https://www.googleapis.com/auth/business.manage
// NOTE: Google must approve the Cloud project for GBP API access
// (Basic API Access via the GBP API contact form) before these work.
// ---------------------------------------------------------------------------
export const GBP = {
  scope: "https://www.googleapis.com/auth/business.manage",
  accounts: () => "https://mybusinessaccountmanagement.googleapis.com/v1/accounts",
  locations: (accountId) =>
    `https://mybusinessbusinessinformation.googleapis.com/v1/accounts/${encodeURIComponent(accountId)}/locations?readMask=name,title,storefrontAddress`,
  reviews: (accountId, locationId, pageSize = 50, pageToken = "") => {
    const q = new URLSearchParams({
      pageSize: String(Math.min(50, Math.max(1, pageSize))),
      orderBy: "updateTime desc",
    });
    if (pageToken) q.set("pageToken", pageToken);
    return `https://mybusiness.googleapis.com/v4/accounts/${encodeURIComponent(accountId)}` +
      `/locations/${encodeURIComponent(locationId)}/reviews?${q.toString()}`;
  },
  /** reviewName = "accounts/{a}/locations/{l}/reviews/{r}" */
  reply: (reviewName) => `https://mybusiness.googleapis.com/v4/${reviewName}/reply`,
  oauthAuthUrl: ({ clientId, redirectUri, state }) => {
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile " + GBP.scope,
      access_type: "offline",
      prompt: "consent",
      state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
  },
};

// ---------------------------------------------------------------------------
// Groq draft prompt
// ---------------------------------------------------------------------------
export function buildDraftPrompt({ businessName, businessType = "", rating, reviewText, authorName = "", toneSamples = [] }) {
  const tone = toneSamples.length
    ? `Match the owner's writing voice. Here are real replies the owner has written before — imitate their tone, length and greeting/sign-off style:\n${toneSamples.map((s, i) => `${i + 1}. "${s}"`).join("\n")}\n`
    : `Write in a warm, professional small-business owner voice.`;
  const sentiment = rating >= 4
    ? "This is a POSITIVE review. Thank them sincerely, mention something specific from their review, invite them back."
    : rating === 3
      ? "This is a NEUTRAL/MIXED review. Acknowledge what they liked, address the concern briefly without being defensive, invite them to give you another chance."
      : "This is a NEGATIVE review. Apologize sincerely, take responsibility, do NOT argue or make excuses, offer to make it right and invite offline contact.";
  return `You write Google review replies for a small business owner.
Business: ${businessName}${businessType ? ` (${businessType})` : ""}
${tone}
${sentiment}
Rules:
- 2-4 sentences, under 80 words.
- Never use the placeholder "[Your Name]" — sign with the business name or nothing.
- No ALL-CAPS, no excessive exclamation marks, no hashtags, no emojis.
- Do not invent facts about the business (no fake discounts, no fake promises).
- Output ONLY the reply text, nothing else.
Reviewer: ${authorName || "Customer"} — Rating: ${rating}/5
Review: "${reviewText || "(no text, rating only)"}"`;
}

// ---------------------------------------------------------------------------
// WhatsApp Cloud API payload builders
// ---------------------------------------------------------------------------
export function buildApprovalMessage({ businessName, authorName, rating, reviewText, draftText, approveUrl = "", dashboardUrl }) {
  const stars = "★".repeat(rating) + "☆".repeat(5 - rating);
  const body =
    `New review for ${businessName}\n` +
    `${stars} — ${authorName || "Customer"}\n` +
    `"${(reviewText || "(rating only)").slice(0, 280)}"\n\n` +
    `Draft reply:\n${draftText.slice(0, 500)}`;
  const buttons = [
    { type: "reply", reply: { id: "APPROVE", title: "Approve" } },
  ];
  if (approveUrl) {
    buttons.push({ type: "url", url: { url: approveUrl.slice(0, 2000), title: "One-tap approve" } });
  }
  buttons.push({ type: "url", url: { url: dashboardUrl.slice(0, 2000), title: "View / Edit" } });
  return {
    messaging_product: "whatsapp",
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: body.slice(0, 1024) },
      action: { buttons },
      footer: { text: "Reply posts to Google within seconds." },
    },
  };
}

/** One-tap approve link sent inside the interactive message context. */
export function buildApproveUrl({ appUrl, token }) {
  return `${appUrl.replace(/\/$/, "")}/api/approve/${encodeURIComponent(token)}?redirect=1`;
}

// ---------------------------------------------------------------------------
// HMAC-signed session tokens (Workers crypto.subtle / Node 24 compatible)
// ---------------------------------------------------------------------------
const te = new TextEncoder();

function b64urlEncode(bytes) {
  const b64 = btoa(String.fromCharCode(...bytes));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
  const bin = atob(b64 + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmacSign(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, te.encode(data));
  return b64urlEncode(new Uint8Array(sig));
}

/** Create a session token: payloadB64.sigB64 */
export async function signSession(secret, { uid, ttlSec = 30 * 24 * 3600 }) {
  const payload = b64urlEncode(te.encode(JSON.stringify({
    uid, exp: Math.floor(Date.now() / 1000) + ttlSec,
  })));
  const sig = await hmacSign(secret, payload);
  return `${payload}.${sig}`;
}

/** @returns {{uid:string}|null} */
export async function verifySession(secret, token) {
  try {
    if (typeof token !== "string" || !token.includes(".")) return null;
    const [payload, sig] = token.split(".");
    const expected = await hmacSign(secret, payload);
    if (sig.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    if (diff !== 0) return null;
    const data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (!data.uid || data.exp * 1000 < Date.now()) return null;
    return { uid: data.uid };
  } catch {
    return null;
  }
}

/** Cryptographically random hex token (approval links, OAuth state). */
export function randomToken(bytes = 32) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

// ---------------------------------------------------------------------------
// AES-256-GCM helpers for GBP OAuth tokens at rest (ENCRYPTION_KEY env)
// Stored as "ivB64:cipherB64".
// ---------------------------------------------------------------------------
async function aesKey(secret) {
  const hash = await crypto.subtle.digest("SHA-256", te.encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(secret, plaintext) {
  const key = await aesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, te.encode(plaintext));
  return `${b64urlEncode(iv)}:${b64urlEncode(new Uint8Array(ct))}`;
}

export async function decryptSecret(secret, packed) {
  const [ivB64, ctB64] = String(packed).split(":");
  const key = await aesKey(secret);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64urlDecode(ivB64) }, key, b64urlDecode(ctB64));
  return new TextDecoder().decode(pt);
}

// ---------------------------------------------------------------------------
// Dashboard stats from a list of review rows
// ---------------------------------------------------------------------------
export function computeStats(reviews, draftsByReviewId = {}) {
  const total = reviews.length;
  const answered = reviews.filter((r) => r.has_owner_reply).length;
  const pending = Object.values(draftsByReviewId).filter((d) => d.status === "pending").length;
  const ratings = reviews.map((r) => r.rating).filter((n) => Number.isFinite(n));
  const avgRating = ratings.length
    ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10 : 0;
  const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  ratings.forEach((n) => { dist[n] = (dist[n] || 0) + 1; });
  // avg response time (hours) for reviews answered via ReviewGuard drafts
  const posted = Object.values(draftsByReviewId).filter((d) => d.status === "posted" && d.decided_at);
  let avgResponseHrs = null;
  if (posted.length) {
    const hrs = posted.map((d) => {
      const rev = reviews.find((r) => r.id === d.review_id);
      if (!rev || !rev.published_at) return null;
      return (new Date(d.decided_at) - new Date(rev.published_at)) / 3600000;
    }).filter((h) => h !== null && h >= 0);
    if (hrs.length) avgResponseHrs = Math.round((hrs.reduce((a, b) => a + b, 0) / hrs.length) * 10) / 10;
  }
  return {
    total, answered, unanswered: total - answered, pending,
    responseRate: total ? Math.round((answered / total) * 100) : 0,
    avgRating, ratingDist: dist, avgResponseHrs,
  };
}
