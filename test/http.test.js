import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HOST_PIN = '4321';
process.env.READER_PIN = '8765';
const { createApp } = await import('../src/app.js');
const { zonedToEpoch } = await import('../src/util.js');

class Device {
  constructor(base) { this.base = base; this.jar = {}; }
  cookieHeader() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, p, body, extra = {}) {
    const headers = { ...(this.cookieHeader() ? { cookie: this.cookieHeader() } : {}), ...extra };
    if (body !== undefined && !('content-type' in extra)) headers['content-type'] = 'application/json';
    const r = await fetch(this.base + p, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    for (const sc of r.headers.getSetCookie()) {
      const [kv] = sc.split(';'); const i = kv.indexOf('=');
      const k = kv.slice(0, i); const v = kv.slice(i + 1);
      if (/Max-Age=0/i.test(sc)) delete this.jar[k]; else this.jar[k] = v;
    }
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, json, text, headers: r.headers };
  }
  get(p) { return this.req('GET', p); }
  post(p, b = {}) { return this.req('POST', p, b); }
}

async function boot(dir, opts = {}) {
  const app = createApp({ dataDir: dir, allowTestClock: true, quiet: true, trustProxy: false, ...opts });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  return { app, base, stop: () => app.stop() };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pqh-'));
const at = (h, m) => zonedToEpoch(2026, 10, 24, h, m);
const strip = (v) => { const c = JSON.parse(JSON.stringify(v)); delete c.rev; return c; };

async function hostLogin(s) {
  const d = new Device(s.base);
  const r = await d.post('/api/auth/login', { role: 'host', token: s.app.tokens.host, pin: '4321' });
  assert.equal(r.status, 200);
  return d;
}
async function readerLogin(s) {
  const d = new Device(s.base);
  const r = await d.post('/api/auth/login', { role: 'reader', token: s.app.tokens.reader, pin: '8765' });
  assert.equal(r.status, 200);
  return d;
}
const setClock = (host, time, speed = 0) => host.post('/api/host/test-clock', { action: 'set', time, speed });

test('RESTART: queue, waitlist, timers, average, pause, messages, Wi-Fi, PINs and sessions all survive a server restart', async () => {
  const dir = tmp();
  let s = await boot(dir);
  const host = await hostLogin(s);
  const reader = await readerLogin(s);
  assert.equal((await setClock(host, '18:00')).status, 200);

  const guests = [];
  for (let i = 1; i <= 25; i++) {
    const g = new Device(s.base);
    const r = await g.post('/api/guest/signup', { name: `Guest${i} Tester`, size: i % 5 === 0 ? 2 : 1 });
    assert.equal(r.status, 200, `signup ${i}: ${r.text}`);
    guests.push(g);
  }
  // Four sessions 12 minutes apart: the self-correcting average becomes 12 minutes.
  for (const [i, t] of ['18:30', '18:42', '18:54', '19:06'].entries()) {
    await setClock(host, t);
    assert.equal((await reader.post('/api/reader/next')).status, 200, `next ${i}`);
  }
  await setClock(host, '19:09');
  assert.equal((await host.post('/api/host/messages', { messages: { headUpSolo: 'GO {name}! Stairs now.' } })).status, 200);
  assert.equal((await host.post('/api/host/wifi', { ssid: 'PartyNet', password: 'sp00ky;pass' })).status, 200);
  assert.equal((await host.post('/api/host/pin', { role: 'reader', current: '4321', pin: '1111' })).status, 200);
  assert.equal((await host.post('/api/host/pause', { minutes: 10 })).status, 200);
  assert.equal((await guests[10].post('/api/guest/skip')).status, 200);

  const snap = async () => ({
    host: strip((await host.get('/api/host/state')).json),
    reader: strip((await reader.get('/api/reader/state')).json),
    g: [strip((await guests[3].get('/api/guest/state')).json), strip((await guests[12].get('/api/guest/state')).json), strip((await guests[24].get('/api/guest/state')).json)],
    tv: strip((await new Device(s.base).get(`/api/tv/${s.app.tokens.tv}/state`)).json),
  });
  // The reader PIN changed, so the reader's old session is gone; sign in again with the new PIN.
  assert.equal((await reader.get('/api/reader/state')).status, 401);
  assert.equal((await reader.post('/api/auth/login', { role: 'reader', token: s.app.tokens.reader, pin: '1111' })).status, 200);

  const before = await snap();
  assert.equal(before.host.avgMs, 12 * 60000);
  assert.equal(before.host.counts.waitlist >= 0, true);
  assert.ok(before.host.paused, 'paused before restart');
  assert.equal(before.reader.session.elapsedMs, 3 * 60000); // 19:06 -> 19:09, frozen by the pause
  const tokens = { ...s.app.tokens };
  await s.stop();

  // ---- restart the server on the same disk
  s = await boot(dir);
  assert.deepEqual(s.app.tokens, tokens, 'secret staff links are stable across restarts');
  const host2 = new Device(s.base); host2.jar = { ...host.jar };
  const reader2 = new Device(s.base); reader2.jar = { ...reader.jar };
  const guests2 = guests.map((g) => { const d = new Device(s.base); d.jar = { ...g.jar }; return d; });
  host.base = s.base; reader.base = s.base; guests.forEach((g) => { g.base = s.base; });
  const after = await snap();

  assert.deepEqual(after.host, before.host, 'host dashboard identical after restart');
  assert.deepEqual(after.reader, before.reader, 'reader view identical after restart');
  assert.deepEqual(after.g, before.g, 'guest views identical after restart');
  assert.deepEqual(after.tv, before.tv, 'TV view identical after restart');
  assert.equal(after.host.messages.headUpSolo, 'GO {name}! Stairs now.');
  assert.deepEqual(after.host.wifi, { ssid: 'PartyNet', password: 'sp00ky;pass' });
  assert.equal(after.host.testClock, true);
  assert.equal(host2.cookieHeader().length > 0, true);

  // the host device is still signed in; the new reader PIN still works; the old one does not
  assert.equal((await host2.get('/api/host/state')).status, 200);
  assert.equal((await new Device(s.base).post('/api/auth/login', { role: 'reader', token: tokens.reader, pin: '8765' })).status, 401);
  assert.equal((await new Device(s.base).post('/api/auth/login', { role: 'reader', token: tokens.reader, pin: '1111' })).status, 200);

  // the show goes on: resume, timer continues from where it was, next session starts
  assert.equal((await host.post('/api/host/resume')).status, 200);
  await setClock(host, '19:10');
  assert.equal((await reader.get('/api/reader/state')).json.session.elapsedMs, 4 * 60000);
  assert.equal((await reader.post('/api/reader/next')).status, 200);
  await s.stop();
});

test('security: links, PIN lockout, cookies, CSRF, privacy of other guests', async () => {
  const dir = tmp();
  const s = await boot(dir);
  const anon = new Device(s.base);
  // wrong link tokens look like nothing is there
  assert.equal((await anon.get('/h/not-the-right-token-123456')).status, 404);
  assert.equal((await anon.get('/r/not-the-right-token-123456')).status, 404);
  assert.equal((await anon.get('/tv/not-the-right-token-123456')).status, 404);
  assert.equal((await anon.get(`/h/${s.app.tokens.host}`)).status, 200);
  // staff APIs need a session; reader session cannot reach host APIs
  assert.equal((await anon.get('/api/host/state')).status, 401);
  assert.equal((await anon.get('/api/reader/state')).status, 401);
  const reader = await readerLogin(s);
  assert.equal((await reader.get('/api/reader/state')).status, 200);
  assert.equal((await reader.get('/api/host/state')).status, 401);
  assert.equal((await reader.get('/sign')).status, 401);
  // security headers
  const page = await anon.get('/');
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  // cookies are HttpOnly + SameSite
  const raw = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'host', token: s.app.tokens.host, pin: '4321' }) });
  const sc = raw.headers.getSetCookie().join('|');
  assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/);
  // CSRF: a cross-site form post cannot send application/json without a preflight; plain posts are refused
  const host = await hostLogin(s);
  assert.equal((await host.req('POST', '/api/host/pause', 'minutes=5', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await anon.req('POST', '/api/guest/signup', 'name=x&size=1', { 'content-type': 'text/plain' })).status, 415);
  // PIN lockout: 5 wrong tries lock the role for everybody, even the right PIN
  const bad = new Device(s.base);
  for (let i = 0; i < 5; i++) assert.equal((await bad.post('/api/auth/login', { role: 'host', token: s.app.tokens.host, pin: '0000' })).status, 401);
  const locked = await bad.post('/api/auth/login', { role: 'host', token: s.app.tokens.host, pin: '4321' });
  assert.equal(locked.status, 429);
  // a wrong link token never even reaches PIN checking
  assert.equal((await bad.post('/api/auth/login', { role: 'host', token: 'nope-nope-nope-nope-nope', pin: '4321' })).status, 404);
  await s.stop();
});

test('privacy: a guest only ever sees their own spot; public and TV views never leak codes or full names', async () => {
  const dir = tmp();
  const s = await boot(dir);
  const host = await hostLogin(s);
  await setClock(host, '18:05');
  const a = new Device(s.base); const b = new Device(s.base);
  await a.post('/api/guest/signup', { name: 'Alice Wonderland', size: 1 });
  await b.post('/api/guest/signup', { name: 'Bobby Tables', size: 2 });
  const av = (await a.get('/api/guest/state')).json;
  const bv = (await b.get('/api/guest/state')).json;
  assert.equal(av.spot.name, 'Alice W.');
  assert.ok(!JSON.stringify(av).includes('Bobby') && !JSON.stringify(av).includes(bv.spot.code));
  assert.ok(!JSON.stringify(bv).includes('Alice') && !JSON.stringify(bv).includes(av.spot.code));
  assert.ok(!/token/i.test(JSON.stringify(av)));
  const pub = await new Device(s.base).get('/api/public/status');
  assert.equal(pub.json.spot, null);
  assert.ok(!/Alice|Bobby|Wonderland|Tables/.test(pub.text));
  const tv = await new Device(s.base).get(`/api/tv/${s.app.tokens.tv}/state`);
  assert.ok(!/Wonderland|Tables/.test(tv.text) && !tv.text.includes(av.spot.code));
  // no cookie, no spot
  assert.equal((await new Device(s.base).get('/api/guest/state')).json.spot, null);
  assert.equal((await new Device(s.base).post('/api/guest/skip')).status, 401);
  // a second signup from the same device returns the same spot instead of creating another
  const again = await a.post('/api/guest/signup', { name: 'Alice Again', size: 1 });
  assert.equal(again.json.already, true);
  assert.equal((await host.get('/api/host/state')).json.main.length, 2);
  // share link: read-only view of exactly one spot
  const share = (await a.get('/api/guest/share')).json;
  assert.match(share.url, /\/v\/[A-Za-z0-9_-]{10,}$/);
  const vtoken = share.url.split('/').pop();
  const watch = await new Device(s.base).get(`/api/view/${vtoken}/state`);
  assert.equal(watch.json.readOnly, true);
  assert.equal(watch.json.spot.code, av.spot.code);
  assert.equal((await new Device(s.base).get('/api/view/AAAAAAAAAAAAAAAAAAAA/state')).status, 404);
  assert.equal((await new Device(s.base).get(`/v/${vtoken}`)).status, 200);
  assert.equal((await new Device(s.base).get('/v/AAAAAAAAAAAAAAAAAAAA')).status, 404);
  await s.stop();
});

test('recovery needs code + first name, is throttled, and rotates the token', async () => {
  const dir = tmp();
  const s = await boot(dir);
  const host = await hostLogin(s); await setClock(host, '18:05');
  const a = new Device(s.base);
  await a.post('/api/guest/signup', { name: 'Sarah Miller', size: 1 });
  const code = (await a.get('/api/guest/state')).json.spot.code;
  const fresh = new Device(s.base);
  assert.equal((await fresh.post('/api/guest/recover', { code, name: 'Wrong' })).status, 404);
  assert.equal((await fresh.post('/api/guest/recover', { code, name: 'sarah' })).status, 200);
  assert.equal((await fresh.get('/api/guest/state')).json.spot.code, code);
  assert.equal((await a.get('/api/guest/state')).json.spot, null, 'old device token no longer works');
  const brute = new Device(s.base);
  let last = 0;
  for (let i = 0; i < 8; i++) last = (await brute.post('/api/guest/recover', { code, name: `x${i}` })).status;
  assert.equal(last, 429);
  await s.stop();
});

test('signup limits: per-minute cap, honeypot, closed before 6 PM, full when capacity is gone', async () => {
  const dir = tmp();
  const s = await boot(dir, { perIpPerMinute: 5 }); // the early attempt below counts as one hit
  const host = await hostLogin(s);
  await setClock(host, '17:59');
  const d = new Device(s.base);
  assert.equal((await d.post('/api/guest/signup', { name: 'Early Bird', size: 1 })).status, 403);
  await setClock(host, '18:00');
  assert.equal((await new Device(s.base).post('/api/guest/signup', { name: 'Bot', size: 1, hp: 'http://spam' })).status, 400);
  for (let i = 0; i < 4; i++) assert.equal((await new Device(s.base).post('/api/guest/signup', { name: `G${i} T`, size: 1 })).status, 200);
  assert.equal((await new Device(s.base).post('/api/guest/signup', { name: 'Fifth Wheel', size: 1 })).status, 429);
  await s.stop();

  const dir2 = tmp();
  const s2 = await boot(dir2, { perIpPerMinute: 1000, perIpPerHour: 1000 });
  const host2 = await hostLogin(s2); await setClock(host2, '18:00');
  let ok = 0; let full = 0;
  for (let i = 0; i < 30; i++) { const r = await new Device(s2.base).post('/api/guest/signup', { name: `G${i} T`, size: 1 }); if (r.status === 200) ok++; else if (r.status === 409) full++; }
  assert.equal(ok, 27); assert.equal(full, 3);
  assert.equal((await new Device(s2.base).get('/api/public/status')).json.full, true);
  await s2.stop();
});

test('live updates: the guest stream pushes state when the line changes', async () => {
  const dir = tmp();
  const s = await boot(dir);
  const host = await hostLogin(s); const reader = await readerLogin(s);
  await setClock(host, '18:25');
  const a = new Device(s.base); const b = new Device(s.base);
  await a.post('/api/guest/signup', { name: 'Ann One', size: 1 });
  await b.post('/api/guest/signup', { name: 'Ben Two', size: 1 });
  const ctrl = new AbortController();
  const res = await fetch(`${s.base}/api/guest/stream`, { headers: { cookie: b.cookieHeader() }, signal: ctrl.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const rd = res.body.getReader(); const dec = new TextDecoder();
  const frames = [];
  const pump = (async () => { try { for (;;) { const { value, done } = await rd.read(); if (done) break; for (const m of dec.decode(value).matchAll(/data: (.*)\n\n/g)) frames.push(JSON.parse(m[1])); } } catch { /* aborted */ } })();
  const until = async (fn) => { for (let i = 0; i < 60; i++) { if (frames.some(fn)) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  assert.ok(await until((f) => f.spot && f.spot.state === 'ondeck'), 'first frame: on deck (auto-alert time has passed)');
  await setClock(host, '18:30');
  await reader.post('/api/reader/next'); // Ann goes in, Ben is now next
  assert.ok(await until((f) => f.spot && f.spot.state === 'headup' && f.spot.alert && f.spot.alert.kind === 'headup'), 'Ben gets Head up now live');
  assert.equal((await b.post('/api/guest/on-my-way')).status, 200);
  assert.ok(await until((f) => f.spot && f.spot.onTheWay), 'on-my-way reflected live');
  ctrl.abort(); await pump.catch(() => {});
  await s.stop();
});

test('End night erases data from the database file itself, not just from view', async () => {
  const dir = tmp();
  const s = await boot(dir);
  const host = await hostLogin(s); await setClock(host, '18:05');
  const g = new Device(s.base);
  await g.post('/api/guest/signup', { name: 'Zebediah Quillfeather', size: 1 });
  const files = () => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('');
  assert.ok(files().includes('Quillfeather'), 'name is stored while the night is on');
  assert.equal((await host.post('/api/host/end-night', { confirm: 'nope' })).status, 400);
  assert.equal((await host.post('/api/host/end-night', { confirm: 'END' })).status, 200);
  assert.ok(!files().includes('Quillfeather'), 'name is physically gone from disk after End night');
  assert.equal((await g.get('/api/guest/state')).json.spot, null);
  assert.equal((await new Device(s.base).get('/api/public/status')).json.phase, 'closed');
  await s.stop();
});

test('test clock is off by default and cannot survive into the real party', async () => {
  const dir = tmp();
  let s = await boot(dir);
  const host = await hostLogin(s); await setClock(host, '18:05');
  await new Device(s.base).post('/api/guest/signup', { name: 'Test Person', size: 1 });
  await s.stop();
  // restart with the test clock NOT allowed (ALLOW_TEST_CLOCK=0): back to real time, test data gone
  s = await boot(dir, { allowTestClock: false });
  const host2 = new Device(s.base); host2.jar = { ...host.jar };
  const st = (await host2.get('/api/host/state')).json;
  assert.equal(st.testClock, false);
  assert.equal(st.main.length, 0);
  assert.equal((await host2.post('/api/host/test-clock', { action: 'set', time: '18:00', speed: 1 })).status, 403);
  await s.stop();
});

test('printable sign: host only, has the QR, steps and Wi-Fi line', async () => {
  const dir = tmp();
  const s = await boot(dir);
  const host = await hostLogin(s);
  let sign = await host.get('/sign');
  assert.equal(sign.status, 200);
  assert.match(sign.text, /Book a session/);
  assert.match(sign.text, /\[network\] <\/b> \/ <b>\[password\]|\[network\].*\[password\]/);
  assert.ok(!sign.text.includes('Scan to join Wi-Fi'));
  await host.post('/api/host/wifi', { ssid: 'Home<Net>', password: 'pw"1' });
  sign = await host.get('/sign');
  assert.match(sign.text, /Scan to join Wi-Fi/);
  assert.match(sign.text, /Home&lt;Net&gt;/);
  assert.ok(!sign.text.includes('Home<Net>'), 'Wi-Fi name is HTML-escaped');
  assert.match(sign.text, /Weak signal\? Join our Wi-Fi/);
  assert.equal((await new Device(s.base).get('/sign')).status, 401);
  await s.stop();
});
