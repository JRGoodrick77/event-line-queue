import { MIN, randToken, sha256, hmac, fmtClock, roundTo5, waitRange, safeEq } from './util.js';
import { SCHEDULE, DEFAULT_AVG_MIN, WAITLIST_MINUTES, AUTO_DELETE_MS } from './config.js';
import { DEFAULT_MESSAGES, MAX_MESSAGE_LENGTH, renderMsg, withName } from './messages.js';

const RANK = { none: 0, ondeck: 1, headup: 2 };
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_DIGITS = '23456789';
const DAY_AFTER_END = 12 * 60 * MIN;

export class EngineError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

export class Engine {
  constructor({ store, clock, schedule = SCHEDULE, secret }) {
    this.store = store;
    this.clock = clock;
    this.S = schedule;
    this.secret = secret;
    this.rev = 1;
    this.listeners = new Set();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  notify() { this.rev += 1; for (const fn of this.listeners) { try { fn(); } catch { /* listener errors never break the queue */ } } }

  // ---------------------------------------------------------------- basics
  ext() { return !!this.store.get('ext', false); }
  endAt() { return this.ext() ? this.S.extEndAt : this.S.endAt; }
  paused() { return this.store.get('paused', null); }
  messages() { return { ...DEFAULT_MESSAGES, ...(this.store.get('messages', {}) || {}) }; }

  avgMs() {
    const t = this.store.q('SELECT ms FROM turnarounds ORDER BY id DESC LIMIT 6');
    if (t.length < 3) return DEFAULT_AVG_MIN * MIN;
    const mean = t.reduce((a, r) => a + r.ms, 0) / t.length;
    return Math.min(15 * MIN, Math.max(5 * MIN, Math.round(mean)));
  }
  waitCap(avg) { return Math.max(1, Math.ceil((WAITLIST_MINUTES * MIN) / avg)); }

  snapshot() {
    const now = this.clock.now();
    const paused = this.paused();
    const q = this.store;
    return {
      now,
      paused,
      virt: paused ? paused.at : now, // estimates and the session timer freeze during a pause
      avg: this.avgMs(),
      early: this.store.get('earlyStart', null) != null,
      endAt: this.endAt(),
      session: q.q1("SELECT * FROM spots WHERE status='in_session'") || null,
      main: q.q("SELECT * FROM spots WHERE status='waiting' AND lst='main' ORDER BY ord"),
      wait: q.q("SELECT * FROM spots WHERE status='waiting' AND lst='wait' ORDER BY ord"),
    };
  }

  /** Projected start time of the group at index i of the main list. ref='virt' freezes during a pause. */
  projStart(snap, i, ref = 'real') {
    const breakLeft = snap.paused ? Math.max(0, snap.paused.until - snap.now) : 0;
    const base = ref === 'virt' ? snap.virt : snap.now + breakLeft;
    let start0;
    if (snap.session) {
      const remaining = Math.max(0, snap.avg - (snap.virt - snap.session.started_at));
      start0 = base + remaining;
    } else {
      // Before the reader taps "Start early", nobody is projected earlier than 6:30.
      start0 = snap.early ? base : Math.max(base, this.S.firstSessionAt);
    }
    return start0 + i * snap.avg;
  }

  phase(snap) {
    const ended = this.store.get('endedAt', null);
    if (ended != null && snap.now < ended + DAY_AFTER_END) return 'closed';
    if (snap.now < this.S.openAt) return 'before';
    if (snap.now >= snap.endAt) return 'closed';
    return 'open';
  }

  /** Where would a new signup land right now? 'main' | 'wait' | null (full) */
  admit(snap) {
    if (this.projStart(snap, snap.main.length, 'real') < snap.endAt) return 'main';
    if (snap.wait.length < this.waitCap(snap.avg)) return 'wait';
    return null;
  }

  // ---------------------------------------------------------------- helpers
  log(kind, spot, text) {
    this.store.run('INSERT INTO events(ts,kind,spot_id,text) VALUES(?,?,?,?)', this.clock.now(), kind, spot ? spot.id : null, text);
    this.store.run('DELETE FROM events WHERE id < (SELECT MAX(id) FROM events) - 500');
  }
  firstName(spot) { return spot.full_name.split(' ')[0]; }
  viewToken(spot) { return hmac(this.secret, `view:${spot.id}:${spot.created_real}`).slice(0, 22); }
  spotByViewToken(t) {
    for (const s of this.store.q("SELECT * FROM spots WHERE status IN ('waiting','in_session','done','unserved')")) {
      if (safeEq(this.viewToken(s), t)) return s;
    }
    return null;
  }
  spotByToken(token) {
    return token ? this.store.q1('SELECT * FROM spots WHERE token_hash=?', sha256(token)) || null : null;
  }
  spotById(id) { return this.store.q1('SELECT * FROM spots WHERE id=?', id) || null; }

  tplVars(spot, snap, idx) {
    const vars = { name: this.firstName(spot), minutes: '', wait: '', time: '' };
    if (snap.paused) vars.minutes = Math.max(1, Math.ceil((snap.paused.until - snap.now) / MIN));
    if (spot.lst === 'main' && idx != null) {
      vars.wait = waitRange((this.projStart(snap, idx, 'real') - snap.now) / MIN);
      vars.time = fmtClock(roundTo5(this.projStart(snap, idx, 'real')));
    }
    return vars;
  }

  // ---------------------------------------------------------------- reconcile
  /**
   * Idempotent. Called after every change and every couple of seconds:
   * promotes waitlisted guests who now fit, closes out the waitlist at the end time,
   * and fires On deck / Head up now alerts when a guest's place in line changes.
   * Returns the number of rows it changed.
   */
  reconcile() {
    const st = this.store;
    let changes = 0;
    const M = this.messages();
    let snap = this.snapshot();

    // 1) Waitlist promotion, strictly in order.
    let mainCount = snap.main.length;
    for (const w of snap.wait) {
      const start = this.projStart(snap, mainCount, 'real');
      if (start >= snap.endAt) break;
      const vars = { name: this.firstName(w), wait: waitRange((start - snap.now) / MIN), time: fmtClock(roundTo5(start)), minutes: '' };
      st.run("UPDATE spots SET lst='main', alert_seq=alert_seq+1, alert_kind='promoted', alert_text=? WHERE id=?", renderMsg(withName(M.promoted), vars), w.id);
      this.log('promoted', w, `${w.disp_name} moved up from the waitlist`);
      mainCount += 1;
      changes += 1;
    }

    // 2) After the end time nobody on the waitlist can be fit in.
    snap = this.snapshot();
    if (snap.now >= snap.endAt) {
      for (const w of snap.wait) {
        st.run("UPDATE spots SET status='unserved', ended_at=? WHERE id=?", snap.now, w.id);
        this.log('unserved', w, `${w.disp_name} (waitlist) closed out`);
        changes += 1;
      }
    }

    // 3) Alerts, based on each main-list guest's place in line.
    snap = this.snapshot();
    const auto = !!st.get('sessionsStarted', false) || snap.early || snap.now >= this.S.autoAlertAt;
    snap.main.forEach((s, i) => {
      const want = !auto ? 'none' : i === 0 ? 'headup' : i === 1 ? 'ondeck' : 'none';
      if (want === s.last_state) return;
      if (RANK[want] > RANK[s.last_state]) {
        const solo = s.size === 1;
        const tpl = want === 'headup' ? (solo ? M.headUpSolo : M.headUpPair) : (solo ? M.onDeckSolo : M.onDeckPair);
        const text = renderMsg(withName(tpl), this.tplVars(s, snap, i));
        st.run(
          'UPDATE spots SET last_state=?, alert_seq=alert_seq+1, alert_kind=?, alert_text=?, headup_at=?, on_the_way_at=NULL WHERE id=?',
          want, want, text, want === 'headup' ? snap.now : null, s.id,
        );
        if (want === 'headup') this.log('headup', s, `Head up now sent to ${s.disp_name}`);
      } else {
        st.run('UPDATE spots SET last_state=?, headup_at=NULL, on_the_way_at=NULL WHERE id=?', want, s.id);
      }
      changes += 1;
    });
    return changes;
  }

  commit(fn) {
    const r = this.store.tx(() => {
      const out = fn();
      this.reconcile();
      this.store.set('lastActivity', Date.now());
      return out;
    });
    this.notify();
    return r;
  }

  /** Called every couple of seconds by the server. */
  tick() {
    const last = this.store.get('lastActivity', null);
    if (last != null && Date.now() - last > AUTO_DELETE_MS) {
      this.wipe('auto');
      return true;
    }
    const changed = this.store.tx(() => this.reconcile());
    if (changed) { this.notify(); return true; }
    return false;
  }

  // ---------------------------------------------------------------- guest actions
  cleanName(raw) {
    const n = String(raw ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) throw new EngineError('bad_name', 'Please enter your name.');
    return n;
  }
  dispName(full) {
    const words = full.split(' ');
    const first = words[0].slice(0, 18);
    if (words.length === 1) return first;
    const lastWord = words[words.length - 1];
    return `${first} ${lastWord[0].toUpperCase()}.`;
  }
  newCode() {
    for (let i = 0; i < 200; i++) {
      const c = CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)] + CODE_DIGITS[Math.floor(Math.random() * CODE_DIGITS.length)];
      if (!this.store.q1('SELECT 1 x FROM spots WHERE code=?', c)) return c;
    }
    for (let i = 0; i < 1000; i++) {
      const c = CODE_LETTERS[Math.floor(Math.random() * 23)] + CODE_LETTERS[Math.floor(Math.random() * 23)] + CODE_DIGITS[Math.floor(Math.random() * 8)];
      if (!this.store.q1('SELECT 1 x FROM spots WHERE code=?', c)) return c;
    }
    throw new EngineError('no_codes', 'Too many spots tonight.', 500);
  }

  signup({ name, size }) {
    const full = this.cleanName(name);
    const n = Number(size);
    if (n !== 1 && n !== 2) throw new EngineError('bad_size', 'Party size must be 1 or 2.');
    let token;
    const spot = this.commit(() => {
      const snap = this.snapshot();
      const phase = this.phase(snap);
      const M = this.messages();
      if (phase === 'before') throw new EngineError('not_open', 'Signups open at 6:00 PM.', 403);
      if (phase === 'closed') throw new EngineError('closed', M.closed, 403);
      const list = this.admit(snap);
      if (!list) throw new EngineError('full', M.full, 409);
      const maxOrd = this.store.q1("SELECT MAX(ord) m FROM spots WHERE status IN ('waiting','in_session')").m ?? 0;
      token = randToken(24);
      const code = this.newCode();
      const r = this.store.run(
        "INSERT INTO spots(code,full_name,disp_name,size,status,lst,ord,token_hash,created_at,created_real) VALUES(?,?,?,?, 'waiting', ?,?,?,?,?)",
        code, full, this.dispName(full), n, list, maxOrd + 1, sha256(token), snap.now, Date.now(),
      );
      const row = this.spotById(Number(r.lastInsertRowid));
      this.log('signup', row, `${row.disp_name} joined${n === 2 ? ' (pair)' : ''}${list === 'wait' ? ' the waitlist' : ''} · ${code}`);
      return row;
    });
    return { spot: this.spotById(spot.id), token };
  }

  requireWaiting(spot) {
    if (!spot || spot.status !== 'waiting') throw new EngineError('not_waiting', 'This spot is not waiting in line.', 409);
  }

  listOf(spot) {
    return this.store.q("SELECT * FROM spots WHERE status='waiting' AND lst=? ORDER BY ord", spot.lst);
  }
  /** Swap places with the next spot(s) in the same list. Returns true if it moved. */
  moveBack(spot, steps = 1) {
    let moved = false;
    for (let k = 0; k < steps; k++) {
      const list = this.listOf(spot);
      const i = list.findIndex((x) => x.id === spot.id);
      const nxt = list[i + 1];
      if (!nxt) break;
      const mine = this.spotById(spot.id).ord;
      this.store.run('UPDATE spots SET ord=? WHERE id=?', nxt.ord, spot.id);
      this.store.run('UPDATE spots SET ord=? WHERE id=?', mine, nxt.id);
      moved = true;
    }
    return moved;
  }
  moveToEnd(spot) {
    const list = this.listOf(spot);
    const i = list.findIndex((x) => x.id === spot.id);
    if (i === list.length - 1) return false;
    let ord;
    if (spot.lst === 'main') {
      const lastMain = list[list.length - 1].ord;
      const firstWait = this.store.q1("SELECT MIN(ord) m FROM spots WHERE status='waiting' AND lst='wait'").m;
      ord = firstWait != null ? (lastMain + firstWait) / 2 : lastMain + 1;
    } else {
      ord = list[list.length - 1].ord + 1;
    }
    this.store.run('UPDATE spots SET ord=? WHERE id=?', ord, spot.id);
    return true;
  }

  guestOnMyWay(spot) {
    return this.commit(() => {
      const s = this.spotById(spot.id);
      this.requireWaiting(s);
      if (s.last_state !== 'headup') throw new EngineError('not_yet', "It isn't your turn to head up yet.", 409);
      if (!s.on_the_way_at) {
        this.store.run('UPDATE spots SET on_the_way_at=?, not_here=0 WHERE id=?', this.clock.now(), s.id);
        this.log('on_the_way', s, `${s.disp_name} is on the way`);
      }
    });
  }

  guestSkip(spot) {
    return this.commit(() => {
      const s = this.spotById(spot.id);
      this.requireWaiting(s);
      if (s.skips < 2) {
        if (!this.moveBack(s, 1)) throw new EngineError('last', "You're already last in line.", 409);
        this.store.run('UPDATE spots SET skips=skips+1 WHERE id=?', s.id);
        this.log('skip', s, `${s.disp_name} skipped (${s.skips + 1} of 2)`);
      } else {
        if (!this.moveToEnd(s)) throw new EngineError('last', "You're already last in line.", 409);
        this.log('skip', s, `${s.disp_name} moved to the end of the line`);
      }
    });
  }

  guestLeave(spot) {
    return this.commit(() => {
      const s = this.spotById(spot.id);
      if (!s || !['waiting'].includes(s.status)) throw new EngineError('not_waiting', 'You are not waiting in line.', 409);
      this.store.run("UPDATE spots SET status='left', ended_at=?, last_state='none' WHERE id=?", this.clock.now(), s.id);
      this.log('leave', s, `${s.disp_name} left the line`);
    });
  }

  /** Lost-device recovery: spot code AND first name must match. Issues a fresh token. */
  recover(code, name) {
    const c = String(code || '').trim().toUpperCase();
    const first = String(name || '').normalize('NFKC').trim().split(/\s+/)[0]?.toLowerCase();
    const s = this.store.q1("SELECT * FROM spots WHERE code=? AND status IN ('waiting','in_session','done','unserved')", c);
    if (!s || !first || s.full_name.split(' ')[0].toLowerCase() !== first) return null;
    const token = randToken(24);
    this.store.run('UPDATE spots SET token_hash=? WHERE id=?', sha256(token), s.id);
    return { spot: this.spotById(s.id), token };
  }

  // ---------------------------------------------------------------- reader actions
  next() {
    return this.commit(() => {
      const snap = this.snapshot();
      if (snap.paused) throw new EngineError('paused', 'Resume first.', 409);
      const cur = snap.session;
      const nxt = snap.main[0] || null;
      if (!cur && !nxt) throw new EngineError('empty', 'Nobody is waiting.', 409);
      if (!cur && snap.now < this.S.firstSessionAt && !snap.early && !this.store.get('sessionsStarted', false)) {
        throw new EngineError('too_early', `Sessions begin at ${fmtClock(this.S.firstSessionAt)}. Tap "Start early" to begin sooner.`, 409);
      }
      if (cur) {
        this.store.run("UPDATE spots SET status='done', ended_at=? WHERE id=?", snap.now, cur.id);
        this.log('done', cur, `${cur.disp_name} finished`);
      }
      if (nxt) {
        if (cur) {
          const ms = snap.now - cur.started_at;
          if (ms >= 60000 && ms <= 30 * MIN) this.store.run('INSERT INTO turnarounds(ms) VALUES(?)', ms);
        }
        this.store.run("UPDATE spots SET status='in_session', started_at=?, last_state='none', headup_at=NULL WHERE id=?", snap.now, nxt.id);
        this.store.set('sessionsStarted', true);
        this.log('start', nxt, `Session started for ${nxt.disp_name}`);
      }
    });
  }

  /** Reader taps "Start early" before 6:30: alerts go out now and estimates count from the real start. */
  startEarly() {
    return this.commit(() => {
      const now = this.clock.now();
      if (this.store.get('sessionsStarted', false) || this.store.get('earlyStart', null) != null) return;
      if (this.store.q1("SELECT 1 x FROM spots WHERE status='in_session'")) return;
      if (now >= this.S.firstSessionAt) return;
      this.store.set('earlyStart', now);
      this.log('early', null, 'Reader started early');
    });
  }

  notHere() {
    return this.commit(() => {
      const snap = this.snapshot();
      const nxt = snap.main[0];
      if (!nxt) throw new EngineError('empty', 'Nobody is up next.', 409);
      this.moveBack(nxt, 2);
      this.store.run('UPDATE spots SET not_here=not_here+1 WHERE id=?', nxt.id);
      this.log('not_here', nxt, `${nxt.disp_name} wasn't there when called`);
    });
  }

  pause(minutes) {
    const m = Math.max(1, Math.min(60, Math.round(Number(minutes) || 10)));
    return this.commit(() => {
      if (this.paused()) return;
      const now = this.clock.now();
      this.store.set('paused', { at: now, until: now + m * MIN });
      this.log('pause', null, `Break started (about ${m} min)`);
    });
  }
  resume() {
    return this.commit(() => {
      const p = this.paused();
      if (!p) return;
      const now = this.clock.now();
      const dur = Math.max(0, now - p.at);
      const sess = this.store.q1("SELECT * FROM spots WHERE status='in_session'");
      if (sess) this.store.run('UPDATE spots SET started_at=started_at+? WHERE id=?', dur, sess.id); // timer was frozen
      this.store.set('paused', null);
      this.log('resume', null, 'Break ended');
    });
  }

  // ---------------------------------------------------------------- host actions
  extend() {
    return this.commit(() => {
      const now = this.clock.now();
      if (this.ext()) throw new EngineError('already', 'Already extended to 10:30 PM.', 409);
      if (now >= this.S.endAt) throw new EngineError('too_late', 'The list has already closed for the night.', 409);
      this.store.set('ext', true);
      this.log('extend', null, 'List extended to 10:30 PM');
    });
  }
  hostSetStatus(id, status, text) {
    return this.commit(() => {
      const s = this.spotById(id);
      this.requireWaiting(s);
      this.store.run('UPDATE spots SET status=?, ended_at=?, last_state=\'none\' WHERE id=?', status, this.clock.now(), s.id);
      this.log(status, s, `${s.disp_name} ${text}`);
    });
  }
  hostBump(id) {
    return this.commit(() => {
      const s = this.spotById(id);
      this.requireWaiting(s);
      if (!this.moveBack(s, 1)) throw new EngineError('last', 'Already last on that list.', 409);
      this.log('bump', s, `${s.disp_name} bumped back one spot`);
    });
  }
  setMessages(obj) {
    if (!obj || typeof obj !== 'object') throw new EngineError('bad_messages', 'Bad messages.');
    return this.commit(() => {
      const cur = { ...(this.store.get('messages', {}) || {}) };
      for (const [k, v] of Object.entries(obj)) {
        if (!(k in DEFAULT_MESSAGES)) throw new EngineError('bad_messages', `Unknown message: ${k}`);
        const t = String(v ?? '').trim();
        if (t.length > MAX_MESSAGE_LENGTH) throw new EngineError('bad_messages', `Message is too long (max ${MAX_MESSAGE_LENGTH}).`);
        if (!t || t === DEFAULT_MESSAGES[k]) delete cur[k]; else cur[k] = t;
      }
      this.store.set('messages', cur);
    });
  }

  /** Erase every guest's data. Config (PINs, edited messages, Wi-Fi) is kept. */
  wipe(reason = 'end') {
    this.store.tx(() => {
      this.store.run('DELETE FROM spots');
      this.store.run('DELETE FROM events');
      this.store.run('DELETE FROM turnarounds');
      this.store.run("DELETE FROM sqlite_sequence WHERE name IN ('spots','events','turnarounds')");
      this.store.set('ext', null);
      this.store.set('paused', null);
      this.store.set('sessionsStarted', null);
      this.store.set('earlyStart', null);
      this.store.set('lastActivity', null);
      this.store.set('endedAt', reason === 'end' ? this.clock.now() : null);
    });
    this.store.scrub();
    this.notify();
  }
  endNight() { this.wipe('end'); }

  // ---------------------------------------------------------------- views
  holdState(snap) {
    if (!snap.paused) return null;
    const minutes = Math.max(1, Math.ceil((snap.paused.until - snap.now) / MIN));
    return { minutes, over: snap.now > snap.paused.until, text: renderMsg(this.messages().break, { minutes }) };
  }

  base(snap) {
    return { rev: this.rev, now: snap.now, speed: this.clock.speed(), phase: this.phase(snap), openAt: this.S.openAt, endAt: snap.endAt };
  }

  spotView(spot, snap) {
    const M = this.messages();
    const s = { code: spot.code, name: spot.disp_name, size: spot.size, status: spot.status };
    if (spot.status === 'waiting') {
      const arr = spot.lst === 'main' ? snap.main : snap.wait;
      const idx = arr.findIndex((x) => x.id === spot.id);
      s.list = spot.lst;
      s.pos = idx + 1;
      s.isLast = idx === arr.length - 1;
      s.state = spot.lst === 'main' ? spot.last_state : 'none';
      s.onTheWay = !!spot.on_the_way_at;
      s.skips = spot.skips;
      s.skipMode = spot.skips < 2 ? 'skip' : 'end';
      s.canSkip = !s.isLast;
      if (spot.lst === 'main') {
        s.ahead = idx + (snap.session ? 1 : 0);
        if (spot.last_state === 'headup') {
          s.next = true;
        } else {
          const virtWait = (this.projStart(snap, idx, 'virt') - snap.virt) / MIN;
          s.wait = waitRange(virtWait);
          if (!snap.paused) s.clock = roundTo5(this.projStart(snap, idx, 'real'));
        }
      }
    }
    if (spot.status === 'unserved') s.endText = M.unserved;
    if (spot.alert_seq > 0) s.alert = { seq: spot.alert_seq, kind: spot.alert_kind, text: spot.alert_text };
    return s;
  }

  guestView(spot) {
    const snap = this.snapshot();
    const M = this.messages();
    const out = { ...this.base(snap), hold: this.holdState(snap), welcome: M.welcome };
    if (!spot) {
      out.spot = null;
      out.full = out.phase === 'open' && this.admit(snap) === null;
      out.fullText = M.full;
      out.closedText = M.closed;
      return out;
    }
    out.spot = this.spotView(spot, snap);
    return out;
  }

  /** Same as the guest view, but read-only (for "Share my spot"). */
  sharedView(spot) {
    const v = this.guestView(spot);
    v.readOnly = true;
    return v;
  }

  publicName(spot) { return spot.size === 2 ? `${spot.disp_name} (+1)` : spot.disp_name; }

  tvView() {
    const snap = this.snapshot();
    const done = this.store.q1("SELECT COUNT(*) n FROM spots WHERE status='done'").n;
    return {
      ...this.base(snap),
      hold: this.holdState(snap),
      now_: snap.session ? this.publicName(snap.session) : null,
      next: snap.main[0] ? this.publicName(snap.main[0]) : null,
      list: snap.main.slice(1, 3).map((s) => this.publicName(s)),
      more: Math.max(0, snap.main.length - 3),
      waitlist: snap.wait.length,
      done,
    };
  }

  readerView() {
    const snap = this.snapshot();
    const done = this.store.q1("SELECT COUNT(*) n FROM spots WHERE status='done'").n;
    const turns = this.store.q('SELECT ms FROM turnarounds');
    const nxt = snap.main[0] || null;
    return {
      ...this.base(snap),
      hold: this.holdState(snap),
      paused: !!snap.paused,
      session: snap.session ? { name: this.publicName(snap.session), elapsedMs: snap.virt - snap.session.started_at } : null,
      next: nxt ? { name: this.publicName(nxt), size: nxt.size, onTheWay: !!nxt.on_the_way_at, alerted: nxt.last_state === 'headup' } : null,
      waiting: snap.main.length,
      start: {
        at: this.S.firstSessionAt,
        early: snap.early,
        canEarly: !snap.session && !snap.early && !this.store.get('sessionsStarted', false) && snap.now < this.S.firstSessionAt,
        before: !snap.session && !snap.early && !this.store.get('sessionsStarted', false) && snap.now < this.S.firstSessionAt,
      },
      stats: { done, avgMs: turns.length ? Math.round(turns.reduce((a, r) => a + r.ms, 0) / turns.length) : null },
    };
  }

  hostView() {
    const snap = this.snapshot();
    const M = this.messages();
    const avg = snap.avg;
    const waitingRows = (arr, isMain) => arr.map((s, i) => {
      const o = {
        id: s.id, code: s.code, name: s.full_name, disp: s.disp_name, size: s.size,
        state: s.last_state, onTheWay: !!s.on_the_way_at, skips: s.skips, notHere: s.not_here,
        headupAt: s.headup_at,
      };
      if (isMain) {
        const start = this.projStart(snap, i, 'real');
        o.start = roundTo5(start);
        o.pastEnd = start >= snap.endAt;
      }
      return o;
    });
    const main = waitingRows(snap.main, true);
    const wait = waitingRows(snap.wait, false);
    const flags = [];
    for (const m of main) {
      if (m.state === 'headup' && !m.onTheWay && m.headupAt != null && snap.now - m.headupAt > 2 * MIN) {
        flags.push({ kind: 'confirm', spotId: m.id, text: `${m.name} hasn't confirmed "on my way" (${Math.floor((snap.now - m.headupAt) / MIN)} min)` });
      }
      if (m.notHere > 0) flags.push({ kind: 'not_here', spotId: m.id, text: `${m.name} was marked "Not here" by the reader` });
    }
    if (snap.session && !snap.paused && snap.virt - snap.session.started_at > 10 * MIN) {
      flags.push({ kind: 'still', text: `Still in session? ${snap.session.disp_name} has been in for ${Math.floor((snap.virt - snap.session.started_at) / MIN)} min with no Next tap` });
    }
    const past = main.filter((m) => m.pastEnd);
    if (past.length) flags.push({ kind: 'overrun', text: `Projected past ${fmtClock(snap.endAt)}: ${past.map((m) => m.name).join(', ')}`, extendable: !this.ext() && snap.now < this.S.endAt });
    if (snap.paused && snap.now > snap.paused.until) flags.push({ kind: 'break_over', text: 'The break timer is up. Tap Resume when the reader is back.' });
    const finished = this.store.q("SELECT id, code, full_name, size, status FROM spots WHERE status IN ('done','left','no_show','removed','unserved') ORDER BY ended_at DESC LIMIT 60");
    const events = this.store.q('SELECT ts, kind, text FROM events ORDER BY id DESC LIMIT 40');
    const cap = this.waitCap(avg);
    return {
      ...this.base(snap),
      hold: this.holdState(snap),
      paused: snap.paused,
      testClock: this.clock.isTest(),
      allowTest: this.clock.allowTest,
      extended: this.ext(),
      canExtend: !this.ext() && snap.now < this.S.endAt,
      avgMs: avg,
      session: snap.session ? { id: snap.session.id, name: snap.session.full_name, disp: snap.session.disp_name, size: snap.session.size, elapsedMs: snap.virt - snap.session.started_at } : null,
      main, wait,
      counts: { main: main.length + (snap.session ? 1 : 0), waiting: main.length, waitlist: wait.length, waitCap: cap, done: this.store.q1("SELECT COUNT(*) n FROM spots WHERE status='done'").n },
      flags,
      finished: finished.map((f) => ({ id: f.id, code: f.code, name: f.full_name, size: f.size, status: f.status })),
      events,
      messages: M,
    };
  }
}
