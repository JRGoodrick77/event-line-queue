/* Shared helpers: DOM builder, API calls, server-clock tracking, live updates, sound, wake lock. */
const PQ = (() => {
  const TZ = 'America/New_York';
  const $ = (sel, el = document) => el.querySelector(sel);

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

  async function api(path, body) {
    const init = { credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) {
      init.method = 'POST';
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    let r;
    try { r = await fetch(path, init); } catch { const e = new Error('No connection. Check your signal and try again.'); e.status = 0; throw e; }
    let data = null;
    try { data = await r.json(); } catch { /* not json */ }
    if (!r.ok) {
      const e = new Error((data && data.message) || 'Something went wrong. Please try again.');
      e.status = r.status; e.code = data && data.error;
      throw e;
    }
    return data;
  }

  /** Tracks the server's event clock (which may be a fast-forwarded test clock). */
  const clock = {
    srv: Date.now(), at: Date.now(), speed: 1,
    sync(v) { this.srv = v.now; this.at = Date.now(); this.speed = v.speed || 1; },
    now() { return this.srv + (Date.now() - this.at) * this.speed; },
  };

  const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
  const fmtTime = (ms) => timeFmt.format(new Date(ms));
  const pad = (n) => String(n).padStart(2, '0');
  const fmtMS = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
  function fmtCountdown(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400); const hh = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${hh}h ${pad(m)}m`;
    return `${hh}:${pad(m)}:${pad(s % 60)}`;
  }

  /** Live updates: server push where possible, plus a polling safety net (phones drop connections constantly). */
  function live({ stream, state, onData, onAuthLost, pollMs = 12000 }) {
    let es = null; let stopped = false; let lastGood = 0;
    const take = (d) => { lastGood = Date.now(); clock.sync(d); onData(d); };
    async function poll() {
      if (stopped) return;
      try { take(await api(state)); } catch (e) { if (e.status === 401 || e.status === 404) { onAuthLost && onAuthLost(e); } }
    }
    function open() {
      if (stopped || !stream || typeof EventSource === 'undefined') return;
      try { es && es.close(); } catch { /* ignore */ }
      es = new EventSource(stream);
      es.onmessage = (ev) => { try { take(JSON.parse(ev.data)); } catch { /* ignore bad frame */ } };
      es.onerror = () => { /* the browser retries by itself; polling covers the gap */ };
    }
    open(); poll();
    const t = setInterval(() => { if (Date.now() - lastGood > pollMs - 1000) poll(); }, 3000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { open(); poll(); } });
    window.addEventListener('online', () => { open(); poll(); });
    return { poll, stop() { stopped = true; clearInterval(t); try { es && es.close(); } catch { /* ignore */ } } };
  }

  // ---- sound (synthesised, so there are no audio files to load) and vibration
  const canVibrate = () => !!navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive);
  const audio = {
    ctx: null, loop: null,
    async unlock() {
      try {
        if (navigator.audioSession) navigator.audioSession.type = 'playback'; // plays even with the iPhone silent switch on, where supported
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return false;
        if (!this.ctx) this.ctx = new AC();
        await this.ctx.resume();
        this.beep(660, 0, 0.12, 0.25);
        return this.ctx.state === 'running';
      } catch { return false; }
    },
    ready() { return !!this.ctx && this.ctx.state === 'running'; },
    beep(freq, when, dur, vol = 0.8) {
      if (!this.ctx) return;
      const t0 = this.ctx.currentTime + when;
      const o = this.ctx.createOscillator(); const g = this.ctx.createGain();
      o.type = 'sine'; o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(this.ctx.destination);
      o.start(t0); o.stop(t0 + dur + 0.05);
    },
    pattern(kind) {
      if (kind === 'headup') { [880, 1175, 880, 1175, 1480].forEach((f, i) => this.beep(f, i * 0.18, 0.16, 0.95)); }
      else if (kind === 'promoted') { [523, 659, 784, 1047].forEach((f, i) => this.beep(f, i * 0.14, 0.2, 0.8)); }
      else { [660, 880].forEach((f, i) => this.beep(f, i * 0.25, 0.28, 0.8)); }
    },
    start(kind) {
      this.stop();
      const times = kind === 'headup' ? 14 : 2;
      let n = 0;
      const go = () => {
        if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
        this.pattern(kind);
        if (canVibrate()) navigator.vibrate(kind === 'headup' ? [400, 150, 400, 150, 700] : [300, 120, 300]);
        if (++n >= times) this.stop();
      };
      go();
      this.loop = setInterval(go, kind === 'headup' ? 3200 : 3000);
    },
    stop() { if (this.loop) clearInterval(this.loop); this.loop = null; if (canVibrate()) navigator.vibrate(0); },
  };

  // ---- keep the screen on
  let wakeLock = null;
  async function keepAwake() {
    try {
      if (!('wakeLock' in navigator)) return false;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
      return true;
    } catch { return false; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !wakeLock && PQ.wantAwake) keepAwake(); });

  async function looksPrivate() {
    try { localStorage.setItem('__pq', '1'); localStorage.removeItem('__pq'); } catch { return true; }
    if (!navigator.cookieEnabled) return true;
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const { quota } = await navigator.storage.estimate();
        if (quota && quota < 130 * 1024 * 1024) return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  function store(key, val) {
    try { if (val === undefined) return localStorage.getItem(key); localStorage.setItem(key, val); } catch { /* private mode */ }
    return null;
  }


  /** PIN screen shared by the reader and host pages. Calls onOk() once signed in. */
  function loginScreen(role, root, onOk, title) {
    const token = location.pathname.split('/').pop();
    clear(root);
    const err = h('p', { class: 'err', role: 'alert' }, '');
    const pin = h('input', { type: 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: 4, autocomplete: 'off', 'aria-label': '4-digit PIN', placeholder: '••••' });
    const go = h('button', { class: 'btn primary', type: 'submit' }, 'Sign in');
    const form = h('form', { novalidate: true }, h('div', { class: 'field' }, pin), err, go);
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); err.textContent = ''; go.disabled = true;
      try { await api('/api/auth/login', { role, token, pin: pin.value }); onOk(); }
      catch (ex) { err.textContent = ex.message; go.disabled = false; pin.value = ''; pin.focus(); }
    });
    root.append(h('div', { class: 'login' },
      h('div', { class: 'brand' }, h('img', { src: '/assets/logo.png', alt: 'Panic Productions', width: 120, height: 120 }), h('p', { class: 'by' }, title)),
      h('p', { class: 'muted' }, 'Enter your 4-digit PIN. This device will stay signed in.'), form));
    pin.focus();
  }

  return { canVibrate, loginScreen, $, h, clear, api, clock, fmtTime, fmtMS, fmtCountdown, live, audio, keepAwake, looksPrivate, store, wantAwake: false, TZ };
})();
