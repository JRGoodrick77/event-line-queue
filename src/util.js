import crypto from 'node:crypto';

export const MIN = 60000;
export const TZ = 'America/New_York';

export const randToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const hmac = (secret, s) => crypto.createHmac('sha256', secret).update(String(s)).digest('base64url');

/** Constant-time string comparison (hashes first so lengths never leak). */
export function safeEq(a, b) {
  const A = crypto.createHash('sha256').update(String(a)).digest();
  const B = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(A, B);
}

export function hashPin(pin, salt = randToken(12)) {
  const h = crypto.scryptSync(String(pin), salt, 32, { N: 16384 });
  return { salt, hash: h.toString('hex') };
}
export function verifyPin(pin, rec) {
  if (!rec || !rec.salt || !rec.hash) return false;
  const h = crypto.scryptSync(String(pin), rec.salt, 32, { N: 16384 });
  return crypto.timingSafeEqual(h, Buffer.from(rec.hash, 'hex'));
}

/** Sliding-window limiter: hit() returns false once `limit` hits land inside `windowMs`. */
export class SlidingLimiter {
  constructor() { this.m = new Map(); }
  hit(key, limit, windowMs, now = Date.now()) {
    const a = (this.m.get(key) || []).filter((t) => now - t < windowMs);
    if (a.length >= limit) { this.m.set(key, a); return false; }
    a.push(now);
    this.m.set(key, a);
    return true;
  }
  prune(now = Date.now(), maxAge = 3600000) {
    for (const [k, a] of this.m) {
      if (!a.length || now - a[a.length - 1] > maxAge) this.m.delete(k);
    }
  }
}

/** Escalating lockout for PIN guessing. Shared across all devices on purpose (one party Wi-Fi = one IP). */
export class PinThrottle {
  constructor() { this.m = new Map(); }
  check(key, now = Date.now()) {
    const r = this.m.get(key);
    if (r && r.lockUntil > now) return Math.ceil((r.lockUntil - now) / 1000);
    return 0;
  }
  fail(key, now = Date.now()) {
    const r = this.m.get(key) || { n: 0, lockUntil: 0 };
    r.n += 1;
    if (r.n >= 5) {
      const secs = Math.min(600, 30 * 2 ** (r.n - 5));
      r.lockUntil = now + secs * 1000;
    }
    this.m.set(key, r);
  }
  ok(key) { this.m.delete(key); }
}

// ---- Time zone helpers (all event times are Eastern regardless of device settings) ----
function tzOffsetMs(epoch, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(epoch)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(epoch / 1000) * 1000;
}
export function zonedToEpoch(y, mo, d, h, mi, tz = TZ) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off1 = tzOffsetMs(guess, tz);
  const off2 = tzOffsetMs(guess - off1, tz);
  return guess - off2;
}
const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
export const fmtClock = (epoch) => timeFmt.format(new Date(epoch));
export const roundTo5 = (epoch) => Math.round(epoch / (5 * MIN)) * 5 * MIN;

/** "15–20 min" style bucket so estimates don't jitter. */
export function waitRange(minutes) {
  const w = Math.max(0, minutes);
  const lo = Math.floor(w / 5) * 5;
  return lo === 0 ? 'under 5 min' : `${lo}–${lo + 5} min`;
}
