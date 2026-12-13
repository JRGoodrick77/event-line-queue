/* Guest page (and the read-only "shared spot" page). One screen at a time; screens patch themselves
   in place so a typed name is never wiped by a background refresh. */
(() => {
  const { h, $, clear, api } = PQ;
  const app = $('#app');
  const VIEW = document.body.dataset.mode === 'view';
  const vt = VIEW ? location.pathname.split('/').pop() : null;
  const URLS = VIEW
    ? { state: `/api/view/${vt}/state`, stream: `/api/view/${vt}/stream` }
    : { state: '/api/guest/state', stream: '/api/guest/stream' };

  let current = null; // { key, update(v), destroy() }
  let lastView = null;
  let welcomed = false;
  let findMode = false;
  let liveCtl = null;
  let streaming = false;
  let ticker = null;
  let sizePick = 1;
  let leftNotice = false;
  let wasSpot = false;

  const brand = (small) => h('div', { class: `brand${small ? ' small' : ''}` },
    h('img', { src: '/assets/logo.png', alt: 'Panic Productions', width: 120, height: 120 }),
    h('p', { class: 'by' }, 'Sessions with Sally'));

  const dateLine = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: PQ.TZ, weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(ms));

  function ticket(s, compact) {
    return h('div', { class: `ticket${compact ? ' compact' : ''}` },
      h('p', { class: 'label' }, VIEW ? 'Following this spot' : 'Your spot'),
      h('p', { class: 'code' }, s.code),
      h('p', { class: 'who' }, s.size === 2 ? `${s.name} (+1)` : s.name));
  }

  function mount(key, build) {
    if (current && current.key === key) return current;
    if (current && current.destroy) current.destroy();
    if (ticker) { clearInterval(ticker); ticker = null; }
    clear(app);
    current = { key, ...build() };
    return current;
  }

  // ------------------------------------------------------------ screens
  function screenBefore(v) {
    return mount('before', () => {
      const cd = h('p', { class: 'count' }, '');
      const when = h('p', { class: 'muted' }, '');
      const tick = () => {
        const ms = lastView.openAt - PQ.clock.now();
        cd.textContent = PQ.fmtCountdown(ms);
        if (ms <= 0 && liveCtl) liveCtl.poll();
      };
      ticker = setInterval(tick, 1000);
      app.append(brand(false),
        h('div', { class: 'center' },
          h('h1', null, `Signups open at ${PQ.fmtTime(v.openAt)}`),
          when, cd,
          h('p', null, 'Scan this code again when the countdown ends, or just keep this page open. It will switch to the signup form by itself.')));
      return {
        update(nv) {
          when.textContent = nv.openAt - PQ.clock.now() > 10 * 3600 * 1000 ? dateLine(nv.openAt) : '';
          tick();
        },
      };
    });
  }

  function screenMessage(key, title, body, extra) {
    return mount(key, () => {
      app.append(brand(false), h('div', { class: 'center' }, h('h1', null, title), body ? h('p', null, body) : null, extra || null));
      return { update() {} };
    });
  }

  function screenSignup(v) {
    return mount('signup', () => {
      const err = h('p', { class: 'err', role: 'alert' }, '');
      const name = h('input', { type: 'text', id: 'name', autocomplete: 'given-name', maxlength: 40, placeholder: 'First and last name', required: true, autocapitalize: 'words' });
      const hp = h('input', { type: 'text', name: 'website', class: 'hp', tabindex: '-1', autocomplete: 'off', 'aria-hidden': 'true' });
      const b1 = h('button', { type: 'button', 'aria-pressed': sizePick === 1 ? 'true' : 'false' }, 'Just me');
      const b2 = h('button', { type: 'button', 'aria-pressed': sizePick === 2 ? 'true' : 'false' }, 'Two of us');
      const setSize = (n) => { sizePick = n; b1.setAttribute('aria-pressed', n === 1); b2.setAttribute('aria-pressed', n === 2); };
      b1.addEventListener('click', () => setSize(1)); b2.addEventListener('click', () => setSize(2));
      const go = h('button', { class: 'btn primary', type: 'submit' }, 'Join the line');
      const form = h('form', { novalidate: true },
        h('div', { class: 'field' }, h('label', { for: 'name' }, 'Your name'), name),
        h('div', { class: 'field' }, h('label', null, 'How many people?'), h('div', { class: 'seg' }, b1, b2),
          h('p', { class: 'fine' }, 'Sessions are about 7 minutes. Pairs go in together.')),
        hp, err, go);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        err.textContent = '';
        if (!name.value.trim()) { err.textContent = 'Please enter your name.'; name.focus(); return; }
        go.disabled = true; go.textContent = 'Joining…';
        try {
          await api('/api/guest/signup', { name: name.value, size: sizePick, hp: hp.value });
          welcomed = false;
          leftNotice = false;
          if (liveCtl) liveCtl.poll();
        } catch (ex) {
          err.textContent = ex.message;
          go.disabled = false; go.textContent = 'Join the line';
          if (liveCtl) liveCtl.poll();
        }
      });
      const find = h('button', { class: 'linkbtn', type: 'button', onclick: () => { findMode = true; render(lastView); } }, 'Already in line? Find my spot');
      app.append(brand(false),
        h('h1', { class: 'center' }, 'Book a session'),
        ...(leftNotice ? [h('p', { class: 'banner' }, 'You left the line. You can join again below.')] : []),
        form, h('div', { class: 'center' }, find));
      return { update() {} };
    });
  }

  function screenFind() {
    return mount('find', () => {
      const err = h('p', { class: 'err', role: 'alert' }, '');
      const code = h('input', { type: 'text', id: 'code', maxlength: 4, autocapitalize: 'characters', autocomplete: 'off', placeholder: 'K7' });
      const nm = h('input', { type: 'text', id: 'fn', autocomplete: 'given-name', placeholder: 'First name you signed up with' });
      const go = h('button', { class: 'btn primary', type: 'submit' }, 'Find my spot');
      const form = h('form', { novalidate: true },
        h('div', { class: 'field' }, h('label', { for: 'code' }, 'Spot code'), code),
        h('div', { class: 'field' }, h('label', { for: 'fn' }, 'First name'), nm), err, go);
      form.addEventListener('submit', async (e) => {
        e.preventDefault(); err.textContent = '';
        go.disabled = true;
        try {
          await api('/api/guest/recover', { code: code.value, name: nm.value });
          findMode = false; welcomed = true; PQ.store('pq_welcomed', 'x');
          if (liveCtl) liveCtl.poll();
        } catch (ex) { err.textContent = ex.message; go.disabled = false; }
      });
      app.append(brand(false), h('h1', { class: 'center' }, 'Find my spot'),
        h('p', { class: 'center muted' }, 'Your spot code is on the ticket you saw after signing up.'), form,
        h('div', { class: 'center' }, h('button', { class: 'linkbtn', type: 'button', onclick: () => { findMode = false; render(lastView); } }, 'Back')));
      return { update() {} };
    });
  }

  function screenWelcome(v) {
    return mount('welcome', () => {
      const s = v.spot;
      const warn = h('p', { class: 'banner warn hide' }, 'This looks like a private tab. If you close it, use your spot code and first name under "Find my spot" to get back in.');
      PQ.looksPrivate().then((p) => { if (p) warn.classList.remove('hide'); });
      const go = h('button', { class: 'btn primary', type: 'button' }, 'Tap to turn on alerts');
      go.addEventListener('click', async () => {
        const ok = await PQ.audio.unlock();
        PQ.wantAwake = true; PQ.keepAwake();
        welcomed = true; PQ.store('pq_welcomed', s.code);
        render(lastView);
      });
      app.append(brand(true), ticket(s, false),
        h('p', null, v.welcome),
        warn,
        h('ol', { class: 'steps' },
          h('li', null, 'Keep this page open.'),
          h('li', null, 'Turn your volume up and switch your ringer on.'),
          h('li', null, 'When it says "Head up now," go to the top of the stairs.'),
          h('li', null, `Lost your spot? Scan the QR code again and use code ${s.code}.`)),
        go);
      return { update() {} };
    });
  }

  function statusFor(v) {
    const s = v.spot;
    if (s.list === 'wait') {
      return { cls: '', big: `You're #${s.pos} on the waitlist`, sub: 'Not guaranteed. If a spot opens up, we\'ll alert you here.' };
    }
    if (s.state === 'headup') {
      return { cls: 'headup', big: 'Head up now', sub: s.size === 2 ? 'Find your partner and head to the top of the stairs.' : 'Head to the top of the stairs.' };
    }
    if (s.state === 'ondeck') return { cls: 'ondeck', big: "You're on deck", sub: 'Stay close. You\'re up after the next session.' };
    const a = s.ahead;
    return { cls: '', big: a === 0 ? "You're first in line" : `${a} ${a === 1 ? 'group' : 'groups'} ahead of you`, sub: '' };
  }

  function screenQueue(v) {
    return mount('queue', () => {
      const hold = h('p', { class: 'banner hide' }, '');
      const sound = h('button', { class: 'banner sound hide', type: 'button' }, '\u{1F514} Tap here to turn on alert sound');
      sound.addEventListener('click', async () => { await PQ.audio.unlock(); PQ.wantAwake = true; PQ.keepAwake(); render(lastView); });
      const big = h('p', { class: 'big' }, '');
      const sub = h('p', { class: 'sub' }, '');
      const est = h('p', { class: 'sub' }, '');
      const clk = h('p', { class: 'sub' }, '');
      const status = h('div', { class: 'status' }, big, sub, est, clk);
      const onway = h('button', { class: 'btn primary hide', type: 'button' }, "I'm on my way");
      onway.addEventListener('click', async () => {
        onway.disabled = true;
        try { await api('/api/guest/on-my-way', {}); dismissAlert(); } catch (e) { errEl.textContent = e.message; }
        onway.disabled = false;
        if (liveCtl) liveCtl.poll();
      });
      const errEl = h('p', { class: 'err', role: 'alert' }, '');
      const skip = h('button', { class: 'btn', type: 'button' }, 'Skip my turn');
      skip.addEventListener('click', async () => {
        const s = lastView.spot;
        if (s.skipMode === 'end' && !confirm('Move to the end of the line? You will lose your current place.')) return;
        skip.disabled = true; errEl.textContent = '';
        try { await api('/api/guest/skip', {}); } catch (e) { errEl.textContent = e.message; }
        if (liveCtl) liveCtl.poll();
      });
      const share = h('button', { class: 'btn quiet', type: 'button', onclick: openShare }, 'Share my spot');
      const leave = h('button', { class: 'btn quiet', type: 'button', onclick: confirmLeave }, 'Leave line');
      const tk = h('div', null);
      const acts = h('div', null, onway, errEl, skip, share, leave);
      app.append(brand(true), tk, hold, sound, status, VIEW ? h('p', { class: 'fine center' }, 'You are following this spot. Alerts show here too.') : acts);
      return {
        update(nv) {
          const s = nv.spot;
          clear(tk); tk.append(ticket(s, true));
          hold.classList.toggle('hide', !nv.hold); if (nv.hold) hold.textContent = nv.hold.text;
          sound.classList.toggle('hide', PQ.audio.ready());
          const st = statusFor(nv);
          status.className = `status ${st.cls}`;
          big.textContent = st.big; sub.textContent = st.sub;
          sub.classList.toggle('hide', !st.sub);
          est.textContent = s.wait ? `About ${s.wait}` : '';
          est.classList.toggle('hide', !s.wait);
          if (s.clock) clk.textContent = `Your session: about ${PQ.fmtTime(s.clock)}`;
          else clk.textContent = nv.hold && s.wait ? 'Estimates are paused during the break.' : '';
          clk.classList.toggle('hide', !clk.textContent);
          onway.classList.toggle('hide', !(s.state === 'headup' && !s.onTheWay));
          if (s.state === 'headup' && s.onTheWay) { sub.textContent += ' The performer knows you\'re coming.'; }
          if (!VIEW) {
            skip.disabled = !s.canSkip;
            skip.textContent = !s.canSkip ? "You're last in line" : s.skipMode === 'skip' ? `Skip my turn (${2 - s.skips} left)` : 'Move to end of line';
          }
        },
      };
    });
  }

  function screenSession(v) {
    return mount('session', () => {
      app.append(brand(true), ticket(v.spot, true),
        h('div', { class: 'status' }, h('p', { class: 'big' }, 'Your session is happening now'), h('p', { class: 'sub' }, 'Enjoy it.')));
      return { update() {} };
    });
  }

  // ------------------------------------------------------------ overlays
  let alertEl = null; let alertSeq = 0; let alertCtl = null;
  function dismissAlert() {
    PQ.audio.stop();
    if (alertEl) { alertEl.remove(); alertEl = null; }
    alertCtl = null;
    if (lastView && lastView.spot) PQ.store(`pq_seen_${lastView.spot.code}`, String(alertSeq || lastView.spot.alert?.seq || 0));
    document.title = baseTitle;
  }
  const baseTitle = document.title;
  const TITLES = { ondeck: "You're on deck", headup: 'Head up now', promoted: "You're in!" };

  /** Skip / Leave inside the full-screen alert (head up and on deck only). Same server actions as the main page. */
  function alertActions(s, kind) {
    const err = h('p', { class: 'err', role: 'alert' }, '');
    const skip = h('button', { class: 'btn', type: 'button' }, 'Skip my turn');
    const leave = h('button', { class: 'btn', type: 'button' }, 'Leave line');
    const box = h('div', { class: 'inner-acts' }, skip, leave, err);
    const sure = h('div', { class: 'hide' },
      h('p', null, 'Are you sure? You\'ll lose your spot.'));
    const yes = h('button', { class: 'btn danger', type: 'button' }, 'Yes, leave the line');
    const stay = h('button', { class: 'btn', type: 'button' }, 'Stay in line');
    sure.append(yes, stay);
    const askSkipEnd = h('div', { class: 'hide' }, h('p', null, 'Move to the end of the line? You\'ll lose your current place.'));
    const yesEnd = h('button', { class: 'btn danger', type: 'button' }, 'Yes, move to the end');
    const noEnd = h('button', { class: 'btn', type: 'button' }, 'Stay where I am');
    askSkipEnd.append(yesEnd, noEnd);
    const show = (el) => { box.classList.toggle('hide', !!el); sure.classList.toggle('hide', el !== sure); askSkipEnd.classList.toggle('hide', el !== askSkipEnd); };
    const doSkip = async () => {
      skip.disabled = true; err.textContent = '';
      try { await api('/api/guest/skip', {}); dismissAlert(); }
      catch (e) { err.textContent = e.message; show(null); skip.disabled = false; }
      if (liveCtl) liveCtl.poll();
    };
    skip.addEventListener('click', () => { if (lastView.spot.skipMode === 'end') show(askSkipEnd); else doSkip(); });
    yesEnd.addEventListener('click', () => { yesEnd.disabled = true; doSkip(); });
    noEnd.addEventListener('click', () => show(null));
    leave.addEventListener('click', () => show(sure));
    stay.addEventListener('click', () => show(null));
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      try { await api('/api/guest/leave', {}); leftNotice = true; dismissAlert(); }
      catch (e) { err.textContent = e.message; show(null); }
      yes.disabled = false;
      if (liveCtl) liveCtl.poll();
    });
    const refresh = (sp) => {
      skip.disabled = !sp.canSkip;
      skip.textContent = !sp.canSkip ? "You're last in line" : sp.skipMode === 'skip' ? `Skip my turn (${2 - sp.skips} left)` : 'Move to end of line';
    };
    refresh(s);
    return { nodes: [box, sure, askSkipEnd], refresh };
  }

  function showAlert(s) {
    const a = s.alert;
    if (alertEl && alertSeq === a.seq) return;
    if (alertEl) alertEl.remove();
    alertSeq = a.seq;
    const kind = a.kind;
    const body = [h('h2', null, TITLES[kind] || 'Heads up'), h('p', null, a.text)];
    const canAct = !VIEW && (kind === 'headup' || kind === 'ondeck');
    if (!VIEW && kind === 'headup' && !s.onTheWay) {
      const b = h('button', { class: 'btn primary', type: 'button' }, "I'm on my way");
      b.addEventListener('click', async () => {
        b.disabled = true;
        try { await api('/api/guest/on-my-way', {}); } catch { /* the queue screen shows any error */ }
        dismissAlert(); if (liveCtl) liveCtl.poll();
      });
      body.push(b);
    }
    alertCtl = null;
    if (canAct) {
      alertCtl = alertActions(s, kind);
      body.push(...alertCtl.nodes);
    }
    if (!PQ.audio.ready()) {
      const snd = h('button', { class: 'btn', type: 'button' }, 'Tap for sound');
      snd.addEventListener('click', async () => { if (await PQ.audio.unlock()) { PQ.audio.start(kind); snd.remove(); } });
      body.push(snd);
    }
    body.push(h('button', { class: `btn${canAct ? ' small' : ''}`, type: 'button', onclick: dismissAlert }, canAct ? 'Dismiss' : 'Got it'));
    alertEl = h('div', { class: `alert ${kind}`, role: 'alertdialog', 'aria-live': 'assertive' }, h('div', { class: 'inner' }, ...body));
    document.body.append(alertEl);
    document.title = `\u{1F514} ${TITLES[kind] || ''}`;
    if (PQ.audio.ready()) PQ.audio.start(kind);
    else if (PQ.canVibrate()) navigator.vibrate([400, 150, 400, 150, 700]);
  }
  function maybeAlert(v) {
    const s = v.spot;
    if (!s || !s.alert) return;
    const seen = Number(PQ.store(`pq_seen_${s.code}`) || 0);
    if (s.alert.seq > seen) showAlert(s);
    // The reader/host already knows they're on the way: close a "head up" popup that is still showing.
    if (alertEl && s.alert.kind === 'headup' && s.onTheWay) dismissAlert();
    else if (alertEl && alertCtl) alertCtl.refresh(s);
  }

  function modal(...kids) {
    const m = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, h('div', { class: 'sheet' }, ...kids));
    document.body.append(m);
    return { el: m, close: () => m.remove() };
  }
  async function openShare() {
    const qr = h('div', { class: 'qr' });
    const link = h('input', { type: 'text', readonly: true, value: '' });
    const m = modal(h('h2', null, 'Share my spot'),
      h('p', null, "Your partner scans this on their phone to follow your spot. They can watch and get alerts, but they can't change anything."),
      qr, link);
    const copy = h('button', { class: 'btn', type: 'button' }, 'Copy link');
    m.el.firstChild.append(copy, h('button', { class: 'btn quiet', type: 'button', onclick: m.close }, 'Close'));
    try {
      const r = await api('/api/guest/share');
      link.value = r.url;
      const doc = new DOMParser().parseFromString(r.qr, 'image/svg+xml');
      qr.append(document.importNode(doc.documentElement, true));
      copy.addEventListener('click', async () => {
        try {
          if (navigator.share) await navigator.share({ url: r.url, title: 'Follow my spot' });
          else { await navigator.clipboard.writeText(r.url); copy.textContent = 'Copied'; }
        } catch { link.select(); copy.textContent = 'Select and copy the link above'; }
      });
    } catch (e) { qr.textContent = e.message; }
  }
  function confirmLeave() {
    const m = modal(h('h2', null, 'Leave the line?'), h('p', null, 'You will lose your place. You can join again at the back if there is room.'));
    const yes = h('button', { class: 'btn danger', type: 'button' }, 'Leave line');
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      try { await api('/api/guest/leave', {}); leftNotice = true; } catch { /* shown on refresh */ }
      m.close(); if (liveCtl) liveCtl.poll();
    });
    m.el.firstChild.append(yes, h('button', { class: 'btn', type: 'button', onclick: m.close }, 'Stay in line'));
  }

  // ------------------------------------------------------------ router
  function render(v) {
    if (!v) return;
    lastView = v;
    const s = v.spot;
    if (VIEW) {
      if (!s) { screenMessage('gone', 'This shared spot is no longer active.', 'Ask your partner for a new share link.'); return; }
      maybeAlert(v);
      if (s.status === 'waiting') screenQueue(v).update(v);
      else if (s.status === 'in_session') screenSession(v);
      else screenMessage('over', s.status === 'unserved' ? s.endText : 'This session is finished.', null);
      return;
    }
    if (s && (s.status === 'waiting' || s.status === 'in_session')) {
      if (!streaming) { streaming = true; startLive(true); }
      wasSpot = true;
      maybeAlert(v);
      if (!welcomed && PQ.store('pq_welcomed') !== s.code) { screenWelcome(v); return; }
      welcomed = true;
      if (s.status === 'in_session') { screenSession(v); return; }
      screenQueue(v).update(v);
      return;
    }
    if (s && s.status === 'done') { dismissAlert(); screenMessage('done', 'Thanks for coming!', 'We hope you enjoyed your session with Sally.'); return; }
    if (s && (s.status === 'unserved')) { dismissAlert(); screenMessage('unserved', s.endText, 'Thanks for coming to the party.'); return; }
    if (s && (s.status === 'removed' || s.status === 'no_show')) { screenMessage('removed', 'You were taken off the list.', 'If that looks like a mistake, find the host and they can sort it out.'); return; }
    if (s && s.status === 'left') leftNotice = true;
    // no active spot
    if (wasSpot) { wasSpot = false; dismissAlert(); }
    if (findMode) { screenFind(); return; }
    if (v.phase === 'before') { screenBefore(v).update(v); return; }
    if (v.phase === 'closed') { screenMessage('closed', v.closedText, null); return; }
    if (v.full) { screenMessage('full', v.fullText, 'Check back with the host if you want to be added later.'); return; }
    screenSignup(v);
  }

  function startLive(withStream) {
    if (liveCtl) liveCtl.stop();
    liveCtl = PQ.live({
      stream: (VIEW || withStream) ? URLS.stream : null,
      state: URLS.state,
      onData: render,
      onAuthLost: () => { if (VIEW) render({ spot: null, phase: 'open' }); },
    });
  }
  startLive(false);
})();
