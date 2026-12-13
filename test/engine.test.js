import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.js';
import { Clock } from '../src/clock.js';
import { Engine, EngineError } from '../src/engine.js';
import { zonedToEpoch, MIN } from '../src/util.js';

const at = (h, m, s = 0) => zonedToEpoch(2026, 10, 24, h, m) + s * 1000;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-'));
  const store = new Store(dir);
  const clock = new Clock(store, true);
  const engine = new Engine({ store, clock, secret: 'test-secret' });
  const setTime = (h, m, s = 0) => { clock.setTest(at(h, m, s), 0); engine.tick(); };
  clock.setTest(at(18, 0), 0);
  const add = (name, size = 1) => engine.signup({ name, size });
  const row = (id) => engine.spotById(id);
  return { dir, store, clock, engine, setTime, add, row, done: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const mustFail = (fn, code) => assert.throws(fn, (e) => e instanceof EngineError && e.code === code, `expected ${code}`);

test('time zone helper: Oct 24 2026 is EDT (UTC-4)', () => {
  assert.equal(new Date(at(18, 0)).toISOString(), '2026-10-24T22:00:00.000Z');
});

test('signups are blocked before 6:00 PM and open at 6:00 PM', () => {
  const t = setup();
  t.clock.setTest(at(17, 59, 59), 0);
  mustFail(() => t.add('Early Bird'), 'not_open');
  t.setTime(18, 0);
  const { spot } = t.add('Sarah Miller');
  assert.equal(spot.lst, 'main');
  assert.equal(spot.disp_name, 'Sarah M.');
  t.done();
});

test('capacity is time-based: 20 on the main list, then a waitlist of about an hour, then full', () => {
  const t = setup();
  const spots = [];
  for (let i = 1; i <= 27; i++) spots.push(t.add(`Guest${i} Test`).spot);
  const lists = spots.map((s) => t.row(s.id).lst);
  assert.equal(lists.filter((l) => l === 'main').length, 20);
  assert.equal(lists.filter((l) => l === 'wait').length, 7);
  mustFail(() => t.add('Too Late'), 'full');
  const view = t.engine.guestView(null);
  assert.equal(view.full, true);
  t.done();
});

test('rejects bad input', () => {
  const t = setup();
  mustFail(() => t.add('   '), 'bad_name');
  mustFail(() => t.add('Pat', 3), 'bad_size');
  assert.equal(t.engine.cleanName('  <b>Mia</b>\u0007  Ray '), 'bMia/b Ray');
  t.done();
});

test('6:20 auto-alerts: #1 Head up now, #2 On deck; not before', () => {
  const t = setup();
  const a = t.add('Ann One').spot; const b = t.add('Ben Two').spot; const c = t.add('Cy Three').spot;
  t.setTime(18, 19, 59);
  assert.equal(t.row(a.id).last_state, 'none');
  t.setTime(18, 20);
  assert.equal(t.row(a.id).last_state, 'headup');
  assert.match(t.row(a.id).alert_text, /Ann, you're next!/);
  assert.equal(t.row(b.id).last_state, 'ondeck');
  assert.match(t.row(b.id).alert_text, /Ben, you're on deck/);
  assert.equal(t.row(c.id).last_state, 'none');
  t.done();
});

test('Next starts the session and alerts the next two; pairs get the pair wording', () => {
  const t = setup();
  const a = t.add('Ann One').spot; const b = t.add('Ben Two', 2).spot; const c = t.add('Cy Three').spot; const d = t.add('Di Four').spot;
  t.setTime(18, 30);
  t.engine.next();
  assert.equal(t.row(a.id).status, 'in_session');
  assert.equal(t.row(b.id).last_state, 'headup');
  assert.match(t.row(b.id).alert_text, /Find your partner/);
  assert.equal(t.row(c.id).last_state, 'ondeck');
  assert.equal(t.row(d.id).last_state, 'none');
  t.setTime(18, 38);
  t.engine.next();
  assert.equal(t.row(a.id).status, 'done');
  assert.equal(t.row(b.id).status, 'in_session');
  assert.equal(t.row(c.id).last_state, 'headup');
  assert.equal(t.row(d.id).last_state, 'ondeck');
  t.done();
});

test('I\'m on my way only works after Head up now and shows on the reader view', () => {
  const t = setup();
  const a = t.add('Ann One').spot; const b = t.add('Ben Two').spot;
  t.setTime(18, 20);
  mustFail(() => t.engine.guestOnMyWay(t.row(b.id)), 'not_yet');
  t.engine.guestOnMyWay(t.row(a.id));
  assert.equal(t.engine.readerView().next.onTheWay, true);
  t.done();
});

test('wait estimates: range, clock time, and "You\'re next"', () => {
  const t = setup();
  const s = [];
  for (let i = 0; i < 5; i++) s.push(t.add(`G${i} X`).spot);
  t.setTime(18, 30);
  t.engine.next(); // G0 in session, started 18:30
  t.setTime(18, 34);
  const v3 = t.engine.guestView(t.row(s[3].id)).spot; // index 2 in main: remaining 5 + 2*9 = 23 min
  assert.equal(v3.wait, '20–25 min');
  assert.equal(v3.clock, at(18, 55)); // 18:34 + 23 = 18:57 -> nearest 5 = 18:55
  const v1 = t.engine.guestView(t.row(s[1].id)).spot;
  assert.equal(v1.next, true);
  assert.equal(v1.wait, undefined);
  t.done();
});

test('skip: moves back one, max two, then becomes move-to-end; next guest alerted immediately', () => {
  const t = setup();
  const g = []; for (let i = 0; i < 5; i++) g.push(t.add(`G${i} X`).spot);
  t.setTime(18, 31);
  // G0 headup, G1 ondeck. G0 skips: G1 becomes next and is alerted at once.
  t.engine.guestSkip(t.row(g[0].id));
  assert.equal(t.row(g[1].id).last_state, 'headup');
  assert.equal(t.row(g[0].id).last_state, 'ondeck');
  assert.equal(t.row(g[0].id).skips, 1);
  t.engine.guestSkip(t.row(g[0].id));
  assert.equal(t.row(g[0].id).skips, 2);
  const view = t.engine.guestView(t.row(g[0].id)).spot;
  assert.equal(view.skipMode, 'end');
  t.engine.guestSkip(t.row(g[0].id)); // now "move to end of line"
  const order = t.engine.snapshot().main.map((s) => s.id);
  assert.equal(order[order.length - 1], g[0].id);
  mustFail(() => t.engine.guestSkip(t.row(g[0].id)), 'last');
  t.done();
});

test('leave / no-show / remove free time and promote the waitlist in order with an alert', () => {
  const t = setup();
  const s = []; for (let i = 0; i < 27; i++) s.push(t.add(`G${i} X`).spot);
  assert.equal(t.row(s[20].id).lst, 'wait');
  t.engine.guestLeave(t.row(s[5].id));
  assert.equal(t.row(s[20].id).lst, 'main');
  assert.equal(t.row(s[21].id).lst, 'wait');
  assert.equal(t.row(s[20].id).alert_kind, 'promoted');
  assert.match(t.row(s[20].id).alert_text, /^\w+, you're in! Your session: about \d{1,2}:\d{2} (AM|PM)\.$/);
  t.engine.hostSetStatus(s[6].id, 'no_show', 'was marked a no-show');
  assert.equal(t.row(s[21].id).lst, 'main');
  t.engine.hostSetStatus(s[7].id, 'removed', 'was removed');
  assert.equal(t.row(s[22].id).lst, 'main');
  t.done();
});

test('extend once to 10:30 PM promotes waitlisted guests; a second extend is refused', () => {
  const t = setup();
  const s = []; for (let i = 0; i < 27; i++) s.push(t.add(`G${i} X`).spot);
  t.engine.extend();
  assert.equal(t.engine.snapshot().wait.length, 0);
  assert.equal(t.engine.snapshot().main.length, 27);
  mustFail(() => t.engine.extend(), 'already');
  assert.equal(t.engine.endAt(), at(22, 30));
  t.done();
});

test('closing at 9:30: unserved waitlist gets the sorry message; signups close', () => {
  const t = setup();
  const s = []; for (let i = 0; i < 27; i++) s.push(t.add(`G${i} X`).spot);
  t.setTime(21, 30);
  const w = t.row(s[22].id);
  assert.equal(w.status, 'unserved');
  const v = t.engine.guestView(w);
  assert.equal(v.spot.endText, "Sorry we couldn't fit you in tonight.");
  assert.equal(t.engine.phase(t.engine.snapshot()), 'closed');
  mustFail(() => t.add('Late Larry'), 'closed');
  mustFail(() => t.engine.extend(), 'too_late');
  t.done();
});

test('overrun: slow sessions push the end of the list past 9:30 and flag it for the host', () => {
  const t = setup();
  const s = []; for (let i = 0; i < 20; i++) s.push(t.add(`G${i} X`).spot);
  t.setTime(18, 30);
  t.engine.next();
  // three 14-minute turnarounds: average becomes 14, not 9
  for (let i = 0; i < 3; i++) { t.setTime(18, 30 + 14 * (i + 1)); t.engine.next(); }
  assert.equal(t.engine.avgMs(), 14 * MIN);
  const flags = t.engine.hostView().flags;
  assert.ok(flags.some((f) => f.kind === 'overrun'), 'overrun flag expected');
  t.done();
});

test('flags: no confirmation after 2 minutes, and "Still in session?" after 10', () => {
  const t = setup();
  const a = t.add('Ann One').spot; t.add('Ben Two');
  t.setTime(18, 20);
  assert.ok(!t.engine.hostView().flags.some((f) => f.kind === 'confirm'));
  t.setTime(18, 22, 30);
  assert.ok(t.engine.hostView().flags.some((f) => f.kind === 'confirm'));
  t.engine.guestOnMyWay(t.row(a.id));
  assert.ok(!t.engine.hostView().flags.some((f) => f.kind === 'confirm'));
  t.setTime(18, 30); t.engine.next();
  t.setTime(18, 41);
  assert.ok(t.engine.hostView().flags.some((f) => f.kind === 'still'));
  t.done();
});

test('Not here: skips an absent next guest, no timer, host flagged, new next alerted', () => {
  const t = setup();
  const g = []; for (let i = 0; i < 4; i++) g.push(t.add(`G${i} X`).spot);
  t.setTime(18, 30);
  t.engine.notHere();
  assert.equal(t.engine.snapshot().session, null);
  assert.equal(t.row(g[1].id).last_state, 'headup');
  assert.equal(t.row(g[0].id).not_here, 1);
  assert.ok(t.engine.hostView().flags.some((f) => f.kind === 'not_here'));
  t.done();
});

test('pause freezes the session timer and estimates; resume continues from where it stopped', () => {
  const t = setup();
  const g = []; for (let i = 0; i < 3; i++) g.push(t.add(`G${i} X`).spot);
  t.setTime(18, 30); t.engine.next();
  t.setTime(18, 33); // 3 min in
  t.engine.pause(10);
  const v1 = t.engine.readerView();
  assert.equal(v1.session.elapsedMs, 3 * MIN);
  const guest = t.engine.guestView(t.row(g[2].id));
  assert.match(guest.hold.text, /short break, back in about 10 minutes/);
  const waitBefore = guest.spot.wait;
  t.setTime(18, 40);
  assert.equal(t.engine.readerView().session.elapsedMs, 3 * MIN);
  assert.equal(t.engine.guestView(t.row(g[2].id)).spot.wait, waitBefore);
  mustFail(() => t.engine.next(), 'paused');
  t.engine.resume();
  assert.equal(t.engine.readerView().session.elapsedMs, 3 * MIN);
  t.setTime(18, 41);
  assert.equal(t.engine.readerView().session.elapsedMs, 4 * MIN);
  t.done();
});

test('messages: edits apply to the next alert only; reset by clearing', () => {
  const t = setup();
  const a = t.add('Ann One').spot; const b = t.add('Ben Two').spot;
  t.setTime(18, 20);
  const old = t.row(a.id).alert_text;
  t.engine.setMessages({ headUpSolo: 'GO {name}! Stairs. Now.' });
  assert.equal(t.row(a.id).alert_text, old);
  t.setTime(18, 30); t.engine.next();
  assert.equal(t.row(b.id).alert_text, 'GO Ben! Stairs. Now.');
  mustFail(() => t.engine.setMessages({ nope: 'x' }), 'bad_messages');
  t.engine.setMessages({ headUpSolo: '' });
  assert.match(t.engine.messages().headUpSolo, /top of the stairs/);
  t.done();
});

test('End night erases all guest data but keeps settings; spot codes are unique', () => {
  const t = setup();
  const codes = new Set();
  for (let i = 0; i < 25; i++) codes.add(t.add(`G${i} X`).spot.code);
  assert.equal(codes.size, 25);
  t.engine.setMessages({ welcome: 'Custom welcome' });
  t.engine.endNight();
  assert.equal(t.store.q1('SELECT COUNT(*) n FROM spots').n, 0);
  assert.equal(t.store.q1('SELECT COUNT(*) n FROM events').n, 0);
  assert.equal(t.engine.messages().welcome, 'Custom welcome');
  assert.equal(t.engine.phase(t.engine.snapshot()), 'closed');
  t.done();
});

test('auto-delete backup wipes data 24 hours after the last activity', () => {
  const t = setup();
  t.add('Ann One');
  t.store.set('lastActivity', Date.now() - 25 * 3600 * 1000);
  t.engine.tick();
  assert.equal(t.store.q1('SELECT COUNT(*) n FROM spots').n, 0);
  t.done();
});

test('recovery needs the spot code AND first name, and issues a fresh token', () => {
  const t = setup();
  const { spot, token } = t.add('Sarah Miller');
  assert.equal(t.engine.recover(spot.code, 'bob'), null);
  assert.equal(t.engine.recover('ZZ', 'sarah'), null);
  const r = t.engine.recover(spot.code.toLowerCase(), '  SARAH ');
  assert.ok(r);
  assert.equal(t.engine.spotByToken(token), null); // old token no longer works
  assert.equal(t.engine.spotByToken(r.token).id, spot.id);
  t.done();
});

test('public views never expose spot codes, full names or tokens', () => {
  const t = setup();
  t.add('Sarah Miller'); t.add('Mike Rogers', 2);
  t.setTime(18, 31);
  const tv = JSON.stringify(t.engine.tvView());
  assert.ok(tv.includes('Sarah M.') && tv.includes('Mike R. (+1)'));
  assert.ok(!/Miller|Rogers|token/i.test(tv));
  const rd = JSON.stringify(t.engine.readerView());
  assert.ok(!/Miller|Rogers/.test(rd));
  t.done();
});

test('6:00 signups count from 6:30; Head up at 6:20 for #1, On deck for #2; nothing starts by itself', () => {
  const t = setup();
  const g = []; for (let i = 0; i < 4; i++) g.push(t.add(`G${i} Smith`).spot);
  t.setTime(18, 5);
  const v0 = t.engine.guestView(t.row(g[0].id)).spot;
  assert.equal(v0.clock, at(18, 30));
  assert.equal(t.row(g[0].id).last_state, 'none');
  t.setTime(18, 19, 59); assert.equal(t.row(g[0].id).last_state, 'none');
  t.setTime(18, 20);
  assert.equal(t.row(g[0].id).last_state, 'headup');
  assert.equal(t.row(g[1].id).last_state, 'ondeck');
  assert.equal(t.row(g[2].id).last_state, 'none');
  t.setTime(18, 45);
  assert.equal(t.engine.snapshot().session, null, 'nothing starts automatically');
  t.done();
});

test('alert text always carries the first name, solo and pair wording, even if the host edited {name} away', () => {
  const t = setup();
  const a = t.add('Maria Lopez').spot;
  const b = t.add('Tom Ng', 2).spot;
  t.engine.setMessages({ headUpSolo: "Hi, you're next!", onDeckPair: "You're on deck, keep your partner close!" });
  t.setTime(18, 20);
  assert.equal(t.row(a.id).alert_text, "Hi Maria, you're next!");
  assert.match(t.row(b.id).alert_text, /^Tom, you're on deck/);
  const c = t.add('Zed Q', 2).spot;
  t.engine.guestSkip(t.row(a.id)); // a -> pos 2 (ondeck), b -> head up (pair wording)
  assert.match(t.row(b.id).alert_text, /^Tom, you're next! Find your partner/);
  t.done();
});

test('Start early: alerts now, estimates from now, Next allowed; not before without it', () => {
  const t = setup();
  const g = []; for (let i = 0; i < 3; i++) g.push(t.add(`G${i} Q`).spot);
  t.setTime(18, 10);
  mustFail(() => t.engine.next(), 'too_early');
  assert.equal(t.engine.readerView().start.canEarly, true);
  assert.equal(t.row(g[0].id).last_state, 'none');
  t.engine.startEarly();
  assert.equal(t.row(g[0].id).last_state, 'headup');
  assert.equal(t.row(g[1].id).last_state, 'ondeck');
  assert.equal(t.engine.readerView().start.before, false);
  assert.equal(t.engine.guestView(t.row(g[2].id)).spot.clock, at(18, 30)); // 18:10 + 2*9 = 18:28, not 6:30+18
  t.engine.startEarly(); // idempotent
  t.setTime(18, 14); t.engine.next();
  assert.equal(t.engine.snapshot().session.id, g[0].id);
  // estimate for G2 now counts from the actual start (18:14): remaining 9 + 1*9 = 18:32
  const v = t.engine.guestView(t.row(g[2].id)).spot;
  assert.equal(v.clock, at(18, 30));
  t.done();
});

test('Start early is refused once a session is in progress or after 6:30', () => {
  const t = setup();
  t.add('A B');
  t.setTime(18, 30); t.engine.startEarly();
  assert.equal(t.engine.readerView().start.early, false);
  t.done();
});

test('TV shows Now, Up next and the next two On deck', () => {
  const t = setup();
  for (let i = 0; i < 6; i++) t.add(`G${i} X`, i === 1 ? 2 : 1);
  t.setTime(18, 30); t.engine.next();
  const tv = t.engine.tvView();
  assert.equal(tv.now_, 'G0 X.');
  assert.equal(tv.next, 'G1 X. (+1)');
  assert.deepEqual(tv.list, ['G2 X.', 'G3 X.']);
  assert.equal(tv.more, 2);
  t.done();
});

test('leaving from the alert alerts the guest behind', () => {
  const t = setup();
  const g = []; for (let i = 0; i < 3; i++) g.push(t.add(`G${i} X`).spot);
  t.setTime(18, 21);
  t.engine.guestLeave(t.row(g[0].id));
  assert.equal(t.row(g[1].id).last_state, 'headup');
  assert.equal(t.row(g[2].id).last_state, 'ondeck');
  t.done();
});
