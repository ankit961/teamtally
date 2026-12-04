import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
export const newSecret = (prefix = '', bytes = 24) => prefix + randomBytes(bytes).toString('base64url');

export function safeEqual(a, b) {
  const x = Buffer.from(sha256(a));
  const y = Buffer.from(sha256(b));
  return timingSafeEqual(x, y) && String(a) === String(b);
}

// Dashboard session cookie: "<expiry>.<hmac>". Changing the password invalidates every session.
export function signSession(secret, password, ttlMs) {
  const exp = String(Date.now() + ttlMs);
  return `${exp}.${createHmac('sha256', secret).update(`${exp}.${sha256(password)}`).digest('base64url')}`;
}

export function verifySession(secret, password, value) {
  if (!value || !password) return false;
  const [exp, sig] = String(value).split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const expect = createHmac('sha256', secret).update(`${exp}.${sha256(password)}`).digest('base64url');
  return safeEqual(sig, expect);
}

export class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  allow(key) {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || now - entry.start > this.windowMs) {
      this.hits.set(key, { start: now, count: 1 });
      if (this.hits.size > 10000) this.hits.clear();
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }
}
