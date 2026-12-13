import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

function startServer(dir, port) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, ALLOW_TEST_CLOCK: '1', HOST_PIN: '4321', READER_PIN: '8765', PUBLIC_URL: `http://127.0.0.1:${port}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 15000);
    const iv = setInterval(() => {
      const m = /PARTY HOST link[^\n]*?(http\S+)/.exec(out); const r = /READER iPad link[^\n]*?(http\S+)/.exec(out);
      if (m && r) { clearTimeout(t); clearInterval(iv); resolve({ child, hostLink: m[1], readerLink: r[1], out: () => out }); }
    }, 50);
  });
}

class Jar {
  constructor() { this.c = {}; }
  async f(base, p, method = 'GET', body) {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie: Object.entries(this.c).map(([k, v]) => `${k}=${v}`).join('; ') }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); this.c[kv.slice(0, i)] = kv.slice(i + 1); }
    return { status: r.status, json: await r.json().catch(() => null) };
  }
}

test('real process: kill -9 in the middle of the party, start again, and the line is exactly as it was', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pqproc-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let srv = await startServer(dir, port);
  const hostTok = srv.hostLink.split('/').pop(); const readerTok = srv.readerLink.split('/').pop();
  const host = new Jar(); const reader = new Jar();
  assert.equal((await host.f(base, '/api/auth/login', 'POST', { role: 'host', token: hostTok, pin: '4321' })).status, 200);
  assert.equal((await reader.f(base, '/api/auth/login', 'POST', { role: 'reader', token: readerTok, pin: '8765' })).status, 200);
  await host.f(base, '/api/host/test-clock', 'POST', { action: 'set', time: '18:00', speed: 0 });
  const guests = [];
  for (let i = 1; i <= 24; i++) { const g = new Jar(); assert.equal((await g.f(base, '/api/guest/signup', 'POST', { name: `Guest${i} Real`, size: 1 })).status, 200); guests.push(g); }
  await host.f(base, '/api/host/test-clock', 'POST', { action: 'set', time: '18:30', speed: 0 });
  await reader.f(base, '/api/reader/next', 'POST', {});
  await host.f(base, '/api/host/test-clock', 'POST', { action: 'set', time: '18:34', speed: 0 });
  await host.f(base, '/api/host/messages', 'POST', { messages: { welcome: 'Welcome, brave soul.' } });
  const grab = async () => {
    const h = (await host.f(base, '/api/host/state')).json; delete h.rev;
    const r = (await reader.f(base, '/api/reader/state')).json; delete r.rev;
    const g = (await guests[10].f(base, '/api/guest/state')).json; delete g.rev;
    return { h, r, g };
  };
  const before = await grab();
  assert.equal(before.r.session.elapsedMs, 4 * 60000);
  assert.equal(before.h.counts.waitlist, 4);

  srv.child.kill('SIGKILL'); // no chance to shut down cleanly
  await new Promise((r) => srv.child.on('exit', r));

  srv = await startServer(dir, port);
  assert.equal(srv.hostLink, `${base}/h/${hostTok}`, 'same private links after restart');
  const after = await grab();
  assert.deepEqual(after, before);
  assert.equal(after.h.messages.welcome, 'Welcome, brave soul.');
  srv.child.kill('SIGTERM');
  await new Promise((r) => srv.child.on('exit', r));
  assert.match(srv.out(), /closing cleanly/);
});
