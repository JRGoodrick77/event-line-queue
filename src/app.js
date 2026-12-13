import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PORT, DATA_DIR, ALLOW_TEST_CLOCK, TRUST_PROXY, EVENT_DATE, SCHEDULE,
  PER_IP_SIGNUPS_PER_HOUR, PER_IP_SIGNUPS_PER_MINUTE,
} from './config.js';
import { Store } from './db.js';
import { Clock, SPEEDS } from './clock.js';
import { Engine, EngineError } from './engine.js';
import {
  randToken, sha256, safeEq, hashPin, verifyPin, SlidingLimiter, PinThrottle, zonedToEpoch, TZ,
} from './util.js';
import { MESSAGE_LABELS, DEFAULT_MESSAGES } from './messages.js';
import { qrSvg } from './qr.js';
import { renderSign } from './sign.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};
const SESSION_MAX_MS = 3 * 24 * 3600 * 1000;
const COOKIE = { guest: 'pq_g', reader: 'pq_r', host: 'pq_h' };

export function createApp(opts = {}) {
  const dataDir = opts.dataDir || DATA_DIR;
  const allowTest = opts.allowTestClock ?? ALLOW_TEST_CLOCK;
  const trustProxy = opts.trustProxy ?? TRUST_PROXY;
  const quiet = !!opts.quiet;
  const perMin = opts.perIpPerMinute ?? PER_IP_SIGNUPS_PER_MINUTE;
  const perHour = opts.perIpPerHour ?? PER_IP_SIGNUPS_PER_HOUR;
  const log = (...a) => { if (!quiet) console.log(...a); };

  const store = new Store(dataDir);
  const clock = new Clock(store, allowTest);
  let secret = store.meta('secret');
  if (!secret) { secret = randToken(32); store.setMeta('secret', secret); }
  const engine = new Engine({ store, clock, schedule: opts.schedule || SCHEDULE, secret });

  // Safety: a test clock must never survive into the real event.
  if (!allowTest && clock.isTest()) {
    clock.setReal();
    engine.wipe('test');
    log('Test clock was on but is not allowed here: back to real time, test data erased.');
  }

  // ---- secret staff links (kept in the database so they stay the same across restarts)
  const tokens = {};
  for (const role of ['reader', 'host', 'tv']) {
    const env = process.env[`${role.toUpperCase()}_TOKEN`];
    let t = env && /^[A-Za-z0-9_-]{16,}$/.test(env) ? env : store.meta(`tok_${role}`);
    if (!t) { t = randToken(18); store.setMeta(`tok_${role}`, t); }
    tokens[role] = t;
  }

  // ---- PINs (env only seeds them the first time; the database wins afterwards)
  const pins = store.get('pins', {}) || {};
  for (const role of ['host', 'reader']) {
    if (!pins[role]) {
      const seed = process.env[`${role.toUpperCase()}_PIN`];
      let pin = seed && /^\d{4}$/.test(seed) ? seed : null;
      if (!pin) {
        pin = String(Math.floor(1000 + Math.random() * 9000));
        log(`No valid ${role.toUpperCase()}_PIN was set, so a random ${role} PIN was created: ${pin}`);
      }
      pins[role] = hashPin(pin);
    }
  }
  store.set('pins', pins);

  const signupLimiter = new SlidingLimiter();
  const recoverLimiter = new SlidingLimiter();
  const throttle = new PinThrottle();
  const hub = new Set();

  // ---------------------------------------------------------------- http helpers
  const isHttps = (req) => (trustProxy ? req.headers['x-forwarded-proto'] === 'https' : !!req.socket.encrypted);
  const clientIp = (req) => (trustProxy && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress) || 'x';
  const baseUrl = (req) => {
    if (opts.publicUrl || process.env.PUBLIC_URL) return (opts.publicUrl || process.env.PUBLIC_URL).replace(/\/$/, '');
    const host = req.headers['x-forwarded-host'] && trustProxy ? req.headers['x-forwarded-host'] : req.headers.host;
    return `${isHttps(req) ? 'https' : 'http'}://${host}`;
  };

  function secHeaders(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'); // staff/share links carry secrets in the path
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }

  function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  function setCookie(req, res, name, value, { maxAge = 3 * 86400, sameSite = 'Lax' } = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', `SameSite=${sameSite}`, `Max-Age=${maxAge}`];
    if (isHttps(req)) parts.push('Secure');
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), parts.join('; ')]);
  }

  function json(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }
  function text(res, status, body, type = 'text/plain; charset=utf-8') {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  }
  async function readJson(req, limit = 16 * 1024) {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) throw new EngineError('bad_type', 'Expected JSON.', 415);
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new EngineError('too_big', 'Request too large.', 413);
      chunks.push(c);
    }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new EngineError('bad_json', 'Bad JSON.', 400); }
  }

  const fileCache = new Map();
  function readPublic(rel) {
    if (fileCache.has(rel)) return fileCache.get(rel);
    const p = path.join(PUBLIC, rel);
    if (!p.startsWith(PUBLIC + path.sep)) return null;
    let buf = null;
    try { buf = fs.readFileSync(p); } catch { buf = null; }
    fileCache.set(rel, buf);
    return buf;
  }
  function sendPage(res, name) {
    const buf = readPublic(name);
    if (!buf) return text(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', 'Content-Length': buf.length });
    res.end(buf);
  }
  function sendAsset(res, name) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return text(res, 404, 'Not found');
    const buf = readPublic(`assets/${name}`);
    if (!buf) return text(res, 404, 'Not found');
    const ext = path.extname(name).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ['.png', '.jpg'].includes(ext) ? 'public, max-age=86400' : 'no-cache',
      'Content-Length': buf.length,
    });
    res.end(buf);
  }
  const notFoundPage = (res) => text(res, 404, 'This link is not valid. Scan the QR code again to get the current page.');

  // ---------------------------------------------------------------- auth
  function guestFromReq(req) {
    const t = parseCookies(req)[COOKIE.guest];
    return engine.spotByToken(t);
  }
  function staffOk(req, role) {
    const t = parseCookies(req)[COOKIE[role]];
    if (!t) return false;
    const row = store.q1('SELECT * FROM sessions WHERE token_hash=? AND role=?', sha256(t), role);
    if (!row) return false;
    if (Date.now() - row.created_real > SESSION_MAX_MS) { store.run('DELETE FROM sessions WHERE token_hash=?', row.token_hash); return false; }
    return true;
  }
  function requireStaff(req, role) {
    if (!staffOk(req, role)) throw new EngineError('auth', 'Please sign in.', 401);
  }
  function newSession(role) {
    const t = randToken(32);
    store.run('INSERT INTO sessions(token_hash,role,created_real) VALUES(?,?,?)', sha256(t), role, Date.now());
    store.run('DELETE FROM sessions WHERE created_real < ?', Date.now() - SESSION_MAX_MS);
    return t;
  }

  // ---------------------------------------------------------------- realtime
  function push(c) {
    try {
      const payload = c.build();
      c.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      try { c.res.end(); } catch { /* gone */ }
      hub.delete(c);
    }
  }
  function openStream(req, res, build) {
    if (hub.size > 800) throw new EngineError('busy', 'Too many connections.', 503);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const c = { res, build };
    hub.add(c);
    req.on('close', () => hub.delete(c));
    push(c);
  }
  let scheduled = false;
  function broadcast() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; for (const c of [...hub]) push(c); }, 120);
  }
  engine.onChange(broadcast);
  const timers = [];

  // ---------------------------------------------------------------- routes
  async function api(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    const ip = clientIp(req);

    // ---- public
    if (m === 'GET' && p === '/api/public/status') return json(res, 200, engine.guestView(null));

    // ---- guest
    if (p === '/api/guest/state' && m === 'GET') return json(res, 200, engine.guestView(guestFromReq(req)));
    if (p === '/api/guest/stream' && m === 'GET') {
      const spot = guestFromReq(req);
      if (!spot) throw new EngineError('no_spot', 'No spot found on this device.', 401);
      // Stream only this device's own spot: ids restart after a wipe and tokens rotate on recovery.
      const own = () => { const r = engine.spotById(spot.id); return r && r.created_real === spot.created_real && r.token_hash === spot.token_hash ? r : null; };
      return openStream(req, res, () => engine.guestView(own()));
    }
    if (p === '/api/guest/signup' && m === 'POST') {
      const body = await readJson(req);
      if (body.hp) throw new EngineError('bad', 'Something went wrong.', 400); // honeypot field
      const existing = guestFromReq(req);
      if (existing && ['waiting', 'in_session'].includes(existing.status)) return json(res, 200, { ok: true, already: true });
      if (!signupLimiter.hit(`m:${ip}`, perMin, 60000) || !signupLimiter.hit(`h:${ip}`, perHour, 3600000)) {
        throw new EngineError('rate', 'Too many signups from this connection. Please see the host.', 429);
      }
      const { token } = engine.signup({ name: body.name, size: body.size });
      setCookie(req, res, COOKIE.guest, token);
      return json(res, 200, { ok: true });
    }
    if (m === 'POST' && ['/api/guest/on-my-way', '/api/guest/skip', '/api/guest/leave'].includes(p)) {
      await readJson(req);
      const spot = guestFromReq(req);
      if (!spot) throw new EngineError('no_spot', 'No spot found on this device.', 401);
      if (p.endsWith('on-my-way')) engine.guestOnMyWay(spot);
      else if (p.endsWith('skip')) engine.guestSkip(spot);
      else engine.guestLeave(spot);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/guest/recover' && m === 'POST') {
      const body = await readJson(req);
      const code = String(body.code || '').trim().toUpperCase().slice(0, 4);
      if (!recoverLimiter.hit(`c:${code}`, 5, 600000) || !recoverLimiter.hit('all', 60, 600000)) {
        throw new EngineError('rate', 'Too many tries. Please wait a few minutes or ask the host.', 429);
      }
      const r = engine.recover(code, body.name);
      if (!r) throw new EngineError('not_found', "We couldn't match that spot code and first name.", 404);
      setCookie(req, res, COOKIE.guest, r.token);
      engine.notify();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/guest/share' && m === 'GET') {
      const spot = guestFromReq(req);
      if (!spot) throw new EngineError('no_spot', 'No spot found on this device.', 401);
      const link = `${baseUrl(req)}/v/${engine.viewToken(spot)}`;
      return json(res, 200, { url: link, qr: qrSvg(link, { margin: 2, fg: '#000', bg: '#fff' }) });
    }
    let mm;
    if ((mm = p.match(/^\/api\/view\/([A-Za-z0-9_-]{10,40})\/(state|stream)$/)) && m === 'GET') {
      const spot = engine.spotByViewToken(mm[1]);
      if (!spot) throw new EngineError('not_found', 'This share link is no longer valid.', 404);
      if (mm[2] === 'state') return json(res, 200, engine.sharedView(spot));
      const own = () => { const r = engine.spotById(spot.id); return r && r.created_real === spot.created_real ? r : null; };
      return openStream(req, res, () => engine.sharedView(own()));
    }

    // ---- TV
    if ((mm = p.match(/^\/api\/tv\/([A-Za-z0-9_-]{16,})\/(state|stream)$/)) && m === 'GET') {
      if (!safeEq(mm[1], tokens.tv)) throw new EngineError('not_found', 'Not found.', 404);
      if (mm[2] === 'state') return json(res, 200, engine.tvView());
      return openStream(req, res, () => engine.tvView());
    }

    // ---- staff login / logout
    if (p === '/api/auth/login' && m === 'POST') {
      const body = await readJson(req);
      const role = body.role;
      if (!['reader', 'host'].includes(role)) throw new EngineError('bad_role', 'Bad request.', 400);
      if (!safeEq(String(body.token || ''), tokens[role])) throw new EngineError('not_found', 'Not found.', 404);
      const wait = throttle.check(role);
      if (wait) throw new EngineError('locked', `Too many wrong PINs. Try again in ${wait} seconds.`, 429);
      if (!verifyPin(String(body.pin || ''), store.get('pins', {})[role])) {
        throttle.fail(role);
        log(`Wrong ${role} PIN attempt`);
        throw new EngineError('bad_pin', 'That PIN is not right.', 401);
      }
      throttle.ok(role);
      setCookie(req, res, COOKIE[role], newSession(role), { sameSite: 'Strict' });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/auth/logout' && m === 'POST') {
      await readJson(req);
      for (const role of ['reader', 'host']) {
        const t = parseCookies(req)[COOKIE[role]];
        if (t) store.run('DELETE FROM sessions WHERE token_hash=?', sha256(t));
        setCookie(req, res, COOKIE[role], '', { maxAge: 0, sameSite: 'Strict' });
      }
      return json(res, 200, { ok: true });
    }

    // ---- reader
    if (p.startsWith('/api/reader/')) {
      requireStaff(req, 'reader');
      if (p === '/api/reader/state' && m === 'GET') return json(res, 200, engine.readerView());
      if (p === '/api/reader/stream' && m === 'GET') return openStream(req, res, () => engine.readerView());
      if (m === 'POST') {
        const body = await readJson(req);
        if (p === '/api/reader/next') engine.next();
        else if (p === '/api/reader/not-here') engine.notHere();
        else if (p === '/api/reader/start-early') engine.startEarly();
        else if (p === '/api/reader/pause') engine.pause(body.minutes);
        else if (p === '/api/reader/resume') engine.resume();
        else throw new EngineError('not_found', 'Not found.', 404);
        return json(res, 200, { ok: true });
      }
    }

    // ---- host
    if (p.startsWith('/api/host/')) {
      requireStaff(req, 'host');
      if (p === '/api/host/state' && m === 'GET') return json(res, 200, hostState());
      if (p === '/api/host/stream' && m === 'GET') return openStream(req, res, hostState);
      if (p === '/api/host/links' && m === 'GET') {
        const b = baseUrl(req);
        const links = { guest: `${b}/`, host: `${b}/h/${tokens.host}`, reader: `${b}/r/${tokens.reader}`, tv: `${b}/tv/${tokens.tv}`, sign: `${b}/sign` };
        return json(res, 200, { links, qr: { reader: qrSvg(links.reader), tv: qrSvg(links.tv), guest: qrSvg(links.guest) } });
      }
      if (m === 'POST') {
        const body = await readJson(req);
        const id = Number(body.id);
        switch (p) {
          case '/api/host/no-show': engine.hostSetStatus(id, 'no_show', 'was marked a no-show'); break;
          case '/api/host/remove': engine.hostSetStatus(id, 'removed', 'was removed'); break;
          case '/api/host/bump': engine.hostBump(id); break;
          case '/api/host/pause': engine.pause(body.minutes); break;
          case '/api/host/resume': engine.resume(); break;
          case '/api/host/extend':
            if (body.confirm !== true) throw new EngineError('confirm', 'Please confirm.', 400);
            engine.extend();
            break;
          case '/api/host/messages': engine.setMessages(body.messages); break;
          case '/api/host/end-night':
            if (body.confirm !== 'END') throw new EngineError('confirm', 'Type END to confirm.', 400);
            engine.endNight();
            break;
          case '/api/host/wifi': {
            const ssid = String(body.ssid ?? '').trim().slice(0, 32);
            const password = String(body.password ?? '').slice(0, 63);
            store.set('wifi', ssid ? { ssid, password } : null);
            engine.notify();
            break;
          }
          case '/api/host/pin': {
            const role = body.role === 'reader' ? 'reader' : 'host';
            const wait = throttle.check('host');
            if (wait) throw new EngineError('locked', `Too many wrong PINs. Try again in ${wait} seconds.`, 429);
            if (!verifyPin(String(body.current || ''), store.get('pins', {}).host)) { throttle.fail('host'); throw new EngineError('bad_pin', 'Your current host PIN is not right.', 401); }
            throttle.ok('host');
            if (!/^\d{4}$/.test(String(body.pin || ''))) throw new EngineError('bad_pin', 'The new PIN must be exactly 4 digits.', 400);
            const all = { ...store.get('pins', {}) };
            all[role] = hashPin(String(body.pin));
            store.set('pins', all);
            const keep = parseCookies(req)[COOKIE.host];
            if (role === 'host') store.run('DELETE FROM sessions WHERE role=? AND token_hash<>?', 'host', sha256(keep));
            else store.run('DELETE FROM sessions WHERE role=?', 'reader');
            break;
          }
          case '/api/host/test-clock': testClock(body); break;
          default: throw new EngineError('not_found', 'Not found.', 404);
        }
        return json(res, 200, { ok: true });
      }
    }
    throw new EngineError('not_found', 'Not found.', 404);
  }

  function hostState() {
    return { ...engine.hostView(), wifi: store.get('wifi', null), labels: MESSAGE_LABELS, defaults: DEFAULT_MESSAGES, speeds: SPEEDS, eventDate: EVENT_DATE };
  }

  function testClock(body) {
    if (!clock.allowTest) throw new EngineError('test_off', 'The test clock is turned off on this server.', 403);
    const act = body.action;
    if (act === 'set') {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(body.time || ''));
      if (!m) throw new EngineError('bad_time', 'Use a time like 18:19.', 400);
      const [y, mo, d] = String(body.date || EVENT_DATE).split('-').map(Number);
      const epoch = zonedToEpoch(y, mo, d, Number(m[1]), Number(m[2]), TZ);
      engine.store.tx(() => { clock.setTest(epoch, Number(body.speed ?? 1)); store.set('endedAt', null); });
    } else if (act === 'speed') {
      clock.setSpeed(Number(body.speed));
    } else if (act === 'reset') {
      engine.wipe('test');
    } else if (act === 'real') {
      clock.setReal();
      engine.wipe('test'); // anything created in fake time is erased
    } else {
      throw new EngineError('bad_action', 'Unknown action.', 400);
    }
    engine.commit(() => {});
  }

  async function handle(req, res) {
    secHeaders(req, res);
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const m = req.method;
    if (m !== 'GET' && m !== 'POST' && m !== 'HEAD') return text(res, 405, 'Method not allowed');

    if (p === '/healthz') { store.q1('SELECT 1 x'); return text(res, 200, 'ok'); }
    if (p.startsWith('/api/')) return api(req, res, url);
    if (m !== 'GET' && m !== 'HEAD') return text(res, 405, 'Method not allowed');

    if (p === '/' || p === '/index.html') return sendPage(res, 'guest.html');
    let mm;
    if ((mm = p.match(/^\/assets\/([^/]+)$/))) return sendAsset(res, mm[1]);
    if ((mm = p.match(/^\/v\/([A-Za-z0-9_-]{10,40})$/))) return engine.spotByViewToken(mm[1]) ? sendPage(res, 'view.html') : notFoundPage(res);
    if ((mm = p.match(/^\/r\/([A-Za-z0-9_-]{16,})$/))) return safeEq(mm[1], tokens.reader) ? sendPage(res, 'reader.html') : notFoundPage(res);
    if ((mm = p.match(/^\/h\/([A-Za-z0-9_-]{16,})$/))) return safeEq(mm[1], tokens.host) ? sendPage(res, 'host.html') : notFoundPage(res);
    if ((mm = p.match(/^\/tv\/([A-Za-z0-9_-]{16,})$/))) return safeEq(mm[1], tokens.tv) ? sendPage(res, 'tv.html') : notFoundPage(res);
    if (p === '/sign') {
      if (!staffOk(req, 'host')) return text(res, 401, 'Open your private host link, enter the PIN, then tap "Open printable sign".');
      return text(res, 200, renderSign({ joinUrl: `${baseUrl(req)}/`, wifi: store.get('wifi', null) }), MIME['.html']);
    }
    return notFoundPage(res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      if (e instanceof EngineError) return json(res, e.status, { error: e.code, message: e.message });
      console.error('Unexpected error:', e && e.stack ? e.stack : e);
      return json(res, 500, { error: 'server', message: 'Something went wrong on our side. Please try again.' });
    });
  });
  server.keepAliveTimeout = 75000;
  server.headersTimeout = 80000;
  server.requestTimeout = 30000;

  timers.push(setInterval(() => { try { engine.tick(); } catch (e) { console.error('tick failed', e); } }, 2000));
  timers.push(setInterval(() => { for (const c of [...hub]) push(c); }, 15000)); // heartbeat + clock-driven refresh
  timers.push(setInterval(() => { signupLimiter.prune(); recoverLimiter.prune(); }, 600000));
  for (const t of timers) t.unref();

  function links(base) {
    return {
      guest: `${base}/`, host: `${base}/h/${tokens.host}`, reader: `${base}/r/${tokens.reader}`, tv: `${base}/tv/${tokens.tv}`,
    };
  }

  return {
    server, engine, store, clock, tokens, links,
    listen: (port = PORT) => new Promise((resolve) => server.listen(port, '0.0.0.0', () => resolve(server.address().port))),
    stop: () => new Promise((resolve) => {
      for (const t of timers) clearInterval(t);
      for (const c of hub) { try { c.res.end(); } catch { /* ignore */ } }
      hub.clear();
      server.close(() => { try { store.close(); } catch { /* ignore */ } resolve(); });
      server.closeAllConnections?.();
    }),
  };
}
