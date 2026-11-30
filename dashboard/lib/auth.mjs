import crypto from "node:crypto";

export const COOKIE = "ad_session";
const WEEK = 7 * 24 * 3600 * 1000;
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();

export function passwordMatches(input, expected) {
  if (!expected) return false;
  return crypto.timingSafeEqual(sha(input ?? ""), sha(expected));
}

export function signSession(secret, now = Date.now()) {
  const exp = String(now + WEEK);
  return `${exp}.${crypto.createHmac("sha256", secret).update(exp).digest("base64url")}`;
}

export function verifySession(value, secret, now = Date.now()) {
  if (!value || !secret) return false;
  const [exp, sig] = String(value).split(".");
  if (!exp || !sig || !/^\d+$/.test(exp)) return false;
  const want = Buffer.from(crypto.createHmac("sha256", secret).update(exp).digest("base64url"));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return false;
  return Number(exp) > now;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function makeRateLimiter(max = 10, windowMs = 60_000) {
  const hits = new Map();
  return (key, now = Date.now()) => {
    const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    arr.push(now);
    hits.set(key, arr);
    if (hits.size > 5000) hits.clear();
    return arr.length <= max;
  };
}
