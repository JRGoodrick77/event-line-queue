/* Reader (iPad): who is up next, the session timer, and three buttons. Nothing else. */
(() => {
  const { h, $, clear, api } = PQ;
  const root = $('#app');
  let view = null;
  let live = null;
  let ui = null;
  let toneOn = PQ.store('pq_tone') === '1';
  let toneFired = false;
  let lastSessionName = null;

  function modal(...kids) {
    const m = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, h('div', { class: 'sheet' }, ...kids));
    document.body.append(m);
    return { el: m, sheet: m.firstChild, close: () => m.remove() };
  }
  function confirmBox(title, text, yesLabel, onYes) {
    const m = modal(h('h2', null, title), text ? h('p', null, text) : null);
    const yes = h('button', { class: 'btn primary', type: 'button' }, yesLabel);
    yes.addEventListener('click', () => { m.close(); onYes(); });
    m.sheet.append(yes, h('button', { class: 'btn', type: 'button', onclick: m.close }, 'Cancel'));
  }
  async function act(path, body = {}) {
    try { await api(path, body); } catch (e) {
      if (e.status === 401) return start();
      flash(e.message);
    }
    if (live) live.poll();
  }
  let flashTimer = null;
  function flash(msg) {
    if (!ui) return;
    ui.note.textContent = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { ui.note.textContent = ''; }, 5000);
  }

  function build() {
    clear(root);
    const clockEl = h('span', null, '');
    const waitEl = h('span', null, '');
    const hold = h('div', { class: 'holdbar hide' }, '');
    const sCap = h('p', { class: 'cap' }, 'In session');
    const sName = h('p', { class: 'name' }, '');
    const timer = h('p', { class: 'timer' }, '0:00');
    const session = h('div', null, sCap, sName, timer);
    const nCap = h('p', { class: 'cap' }, 'Up next');
    const nName = h('p', { class: 'name' }, '');
    const nTag = h('p', { class: 'waiting-tag' }, '');
    const next = h('div', null, nCap, nName, nTag);
    const note = h('p', { class: 'err center', role: 'alert' }, '');
    const preTxt = h('p', { class: 'cap' }, '');
    const preBtn = h('button', { class: 'btn primary', type: 'button' }, 'Start early');
    preBtn.addEventListener('click', () => {
      confirmBox('Start early?', 'The first guest gets "Head up now" and the second gets "On deck" right away. Every estimate then counts from now.', 'Yes, start early', () => act('/api/reader/start-early'));
    });
    const pre = h('div', { class: 'pre hide' }, preTxt, preBtn);
    const earlyTag = h('p', { class: 'waiting-tag hide' }, 'Started early. Alerts are out.');

    const bNext = h('button', { class: 'btn primary', type: 'button' }, 'Next');
    bNext.addEventListener('click', () => {
      const el = view && view.session ? view.session.elapsedMs + (PQ.clock.now() - view.now) : null;
      if (el != null && el < 120000 && view.next !== undefined) {
        confirmBox('Move on already?', `This session is only ${PQ.fmtMS(el)} in. End it and call the next person?`, 'Yes, next', () => act('/api/reader/next'));
      } else act('/api/reader/next');
      bNext.disabled = true; setTimeout(() => { bNext.disabled = false; }, 1200);
    });
    const bPause = h('button', { class: 'btn', type: 'button' }, 'Pause');
    bPause.addEventListener('click', () => {
      if (view && view.paused) return act('/api/reader/resume');
      const m = modal(h('h2', null, 'How long a break?'), h('p', { class: 'muted' }, 'Guests see "back in about N minutes."'));
      for (const mins of [5, 10, 15, 20]) {
        m.sheet.append(h('button', { class: 'btn', type: 'button', onclick: () => { m.close(); act('/api/reader/pause', { minutes: mins }); } }, `${mins} minutes`));
      }
      m.sheet.append(h('button', { class: 'btn quiet', type: 'button', onclick: m.close }, 'Cancel'));
    });
    const bNot = h('button', { class: 'btn', type: 'button' }, 'Not here');
    bNot.addEventListener('click', () => {
      if (!view || !view.next) return;
      confirmBox(`${view.next.name} isn't here?`, 'They move back two spots, the timer does not start, and the host is told.', 'Not here', () => act('/api/reader/not-here'));
    });

    const stats = h('span', null, '');
    const tone = h('button', { class: 'linkbtn', type: 'button' }, '');
    const setToneLabel = () => { tone.textContent = toneOn ? 'Soft tone at 7:00: on' : 'Soft tone at 7:00: off'; };
    setToneLabel();
    tone.addEventListener('click', async () => {
      toneOn = !toneOn; PQ.store('pq_tone', toneOn ? '1' : '0'); setToneLabel();
      if (toneOn) { await PQ.audio.unlock(); }
    });
    const out = h('button', { class: 'linkbtn', type: 'button' }, 'Sign out');
    out.addEventListener('click', async () => { try { await api('/api/auth/logout', {}); } catch { /* ignore */ } if (live) live.stop(); start(); });

    root.append(h('div', { class: 'rd' },
      h('div', { class: 'top' },
        h('div', { style: null }, h('img', { src: '/assets/logo.png', alt: 'Panic Productions', width: 52, height: 52 })),
        h('span', null, 'Sessions with Sally'),
        h('span', null, clockEl, ' · ', waitEl)),
      h('div', { class: 'mid' }, hold, pre, earlyTag, session, next, note),
      h('div', null,
        h('div', { class: 'actions' }, bNext, bPause, bNot),
        h('div', { class: 'foot' }, stats, h('span', null, tone, ' ', out)))));
    ui = { pre, preTxt, preBtn, earlyTag, clockEl, waitEl, hold, sCap, sName, timer, session, next, nName, nTag, nCap, bNext, bPause, bNot, stats, note };
  }

  function tickTimer() {
    if (!view || !ui || !view.session) return;
    const el = view.session.elapsedMs + (view.paused ? 0 : PQ.clock.now() - view.now);
    ui.timer.textContent = PQ.fmtMS(el);
    ui.timer.className = `timer ${el < 6 * 60000 ? 'green' : el <= 7 * 60000 ? 'yellow' : 'red'}`;
    if (toneOn && !toneFired && el >= 7 * 60000 && !view.paused) { toneFired = true; PQ.audio.beep(523, 0, 0.5, 0.25); }
    ui.clockEl.textContent = PQ.fmtTime(PQ.clock.now());
  }

  function render(v) {
    view = v;
    if (!ui) build();
    const u = ui;
    u.clockEl.textContent = PQ.fmtTime(PQ.clock.now());
    u.waitEl.textContent = `${v.waiting} waiting`;
    u.hold.classList.toggle('hide', !v.hold);
    u.pre.classList.toggle('hide', !v.start.before);
    u.preTxt.textContent = `Sessions begin at ${PQ.fmtTime(v.start.at)}`;
    u.preBtn.disabled = !v.start.canEarly;
    u.earlyTag.classList.toggle('hide', !(v.start.early && !v.session));
    if (v.hold) u.hold.textContent = v.hold.over ? 'On break. Tap Resume when you are ready.' : `On break · back in about ${v.hold.minutes} min`;
    if (v.session) {
      if (lastSessionName !== v.session.name) { toneFired = false; lastSessionName = v.session.name; }
      u.session.classList.remove('hide');
      u.sName.textContent = v.session.name;
    } else { u.session.classList.add('hide'); lastSessionName = null; }
    if (v.next) {
      u.next.classList.remove('hide');
      u.nName.textContent = v.next.name;
      u.nName.classList.toggle('tick', v.next.onTheWay);
      u.nTag.textContent = v.next.onTheWay ? '✓ On their way up' : v.next.alerted ? 'Called. Not confirmed yet' : 'Not called yet';
    } else {
      u.next.classList.remove('hide');
      u.nName.textContent = v.session ? 'Nobody waiting' : 'No one in line';
      u.nName.classList.remove('tick');
      u.nTag.textContent = '';
    }
    u.nCap.classList.toggle('hide', !v.next && !!v.session && false);
    u.bPause.textContent = v.paused ? 'Resume' : 'Pause';
    u.bNext.textContent = v.session && !v.next ? 'End session' : 'Next';
    u.bNext.disabled = v.paused || (!v.session && !v.next) || v.start.before;
    u.bNot.disabled = !v.next || v.paused;
    u.stats.textContent = `Sessions tonight: ${v.stats.done}${v.stats.avgMs ? ` · Average turnaround ${PQ.fmtMS(v.stats.avgMs)}` : ''}`;
    tickTimer();
  }

  function start() {
    ui = null; view = null;
    api('/api/reader/state').then((v) => {
      PQ.wantAwake = true; PQ.keepAwake();
      PQ.clock.sync(v);
      render(v);
      live = PQ.live({ stream: '/api/reader/stream', state: '/api/reader/state', onData: render, onAuthLost: () => { if (live) live.stop(); start(); } });
    }).catch((e) => {
      if (e.status === 401) PQ.loginScreen('reader', root, start, 'Reader: Sally');
      else if (e.status === 404) clear(root).append(h('p', { class: 'center' }, 'This link is not valid.'));
      else clear(root).append(h('p', { class: 'center err' }, e.message), h('button', { class: 'btn', onclick: start }, 'Try again'));
    });
  }
  setInterval(tickTimer, 250);
  document.addEventListener('pointerdown', () => { PQ.wantAwake = true; if (!document.hidden) PQ.keepAwake(); }, { once: true });
  start();
})();
