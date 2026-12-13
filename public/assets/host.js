/* Party host dashboard (phone). Line | Messages | Setup. */
(() => {
  const { h, $, clear, api } = PQ;
  const root = $('#app');
  let view = null;
  let live = null;
  let ui = null;
  let tab = 'line';

  // ------------------------------------------------------------ small helpers
  function modal(...kids) {
    const m = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, h('div', { class: 'sheet' }, ...kids));
    document.body.append(m);
    return { el: m, sheet: m.firstChild, close: () => m.remove() };
  }
  function confirmBox(title, text, yesLabel, onYes, danger) {
    const m = modal(h('h2', null, title), text ? h('p', null, text) : null);
    const yes = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button' }, yesLabel);
    yes.addEventListener('click', () => { m.close(); onYes(); });
    m.sheet.append(yes, h('button', { class: 'btn', type: 'button', onclick: m.close }, 'Cancel'));
  }
  let toastEl = null; let toastTimer = null;
  function toast(msg, bad) {
    if (toastEl) toastEl.remove();
    toastEl = h('div', { class: `banner${bad ? ' warn' : ''}`, role: 'status' }, msg);
    ui.toast.append(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { if (toastEl) toastEl.remove(); }, 4500);
  }
  async function act(path, body = {}, okMsg) {
    try { await api(path, body); if (okMsg) toast(okMsg); }
    catch (e) { if (e.status === 401) return start(); toast(e.message, true); }
    if (live) live.poll();
  }
  const dash = ' · ';

  // ------------------------------------------------------------ LINE tab
  function rowFor(s, i, kind) {
    const pills = [];
    if (s.size === 2) pills.push(h('span', { class: 'pill' }, 'pair'));
    if (s.state === 'ondeck') pills.push(h('span', { class: 'pill amber' }, 'on deck'));
    if (s.state === 'headup') pills.push(h('span', { class: 'pill violet' }, 'called'));
    if (s.onTheWay) pills.push(h('span', { class: 'pill ok' }, '✓ on the way'));
    if (s.skips) pills.push(h('span', { class: 'pill' }, `skipped ${s.skips}`));
    if (s.notHere) pills.push(h('span', { class: 'pill amber' }, 'not here'));
    const meta = [];
    if (kind === 'main' && s.start) meta.push(`about ${PQ.fmtTime(s.start)}${s.pastEnd ? ' (past end)' : ''}`);
    const acts = h('div', { class: 'acts' },
      h('button', { class: 'btn slim', type: 'button', onclick: () => confirmBox(`Mark ${s.name} as a no-show?`, 'They come off the list and the line moves up.', 'No-show', () => act('/api/host/no-show', { id: s.id })) }, 'No-show'),
      h('button', { class: 'btn slim', type: 'button', onclick: () => act('/api/host/bump', { id: s.id }) }, 'Bump back'),
      h('button', { class: 'btn slim danger', type: 'button', onclick: () => confirmBox(`Remove ${s.name}?`, 'They are taken off the list.', 'Remove', () => act('/api/host/remove', { id: s.id }), true) }, 'Remove'));
    return h('div', { class: 'row' },
      h('div', { class: 'l1' }, h('span', { class: 'pos' }, i + 1), h('span', { class: 'nm' }, s.name), h('span', { class: 'cd' }, s.code)),
      h('div', { class: 'l2' }, pills, meta.join(dash)),
      acts);
  }

  function renderLine(v) {
    const L = ui.line;
    clear(L);
    const c = v.counts;
    L.append(h('div', { class: 'counts' },
      h('div', null, h('b', null, c.main), h('span', null, 'main list')),
      h('div', null, h('b', null, `${c.waitlist} of ~${c.waitCap}`), h('span', null, 'waitlist')),
      h('div', null, h('b', null, c.done), h('span', null, 'sessions done'))));
    if (v.flags.length) {
      L.append(h('div', { class: 'flags' }, v.flags.map((f) => h('div', { class: `flag ${f.kind}` }, f.text))));
    }
    const pause = v.paused
      ? h('button', { class: 'btn primary', type: 'button', onclick: () => act('/api/host/resume', {}, 'Break ended') }, `Resume (break: ${v.hold ? v.hold.minutes : 0} min left)`)
      : h('button', { class: 'btn', type: 'button', onclick: askPause }, 'Pause for a break');
    const ext = h('button', { class: 'btn', type: 'button', disabled: !v.canExtend }, v.extended ? 'Extended to 10:30 PM' : 'Extend to 10:30 PM');
    ext.addEventListener('click', () => confirmBox('Extend to 10:30 PM?', 'You can only do this once. Waitlisted guests who fit will be moved onto the main list and alerted.', 'Extend', () => act('/api/host/extend', { confirm: true }, 'Extended to 10:30 PM')));
    L.append(h('div', { class: 'tools' }, pause, ext));
    if (v.session) {
      L.append(h('div', { class: 'sec' }, 'In session'),
        h('div', { class: 'row now' }, h('div', { class: 'l1' }, h('span', { class: 'nm' }, v.session.name), h('span', { class: 'cd' }, PQ.fmtMS(v.session.elapsedMs + (v.paused ? 0 : PQ.clock.now() - v.now)))),
          h('div', { class: 'l2' }, v.session.size === 2 ? 'pair' : 'one person')));
    }
    L.append(h('div', { class: 'sec' }, `Main list (${v.main.length} waiting)`));
    if (!v.main.length) L.append(h('p', { class: 'muted' }, 'Nobody waiting on the main list.'));
    v.main.forEach((s, i) => L.append(rowFor(s, i, 'main')));
    L.append(h('div', { class: 'sec' }, `Waitlist (${v.wait.length} of ~${c.waitCap})`));
    if (!v.wait.length) L.append(h('p', { class: 'muted' }, 'Waitlist is empty.'));
    v.wait.forEach((s, i) => L.append(rowFor(s, i, 'wait')));
    L.append(h('div', { class: 'sec' }, 'Activity'));
    const ev = v.events;
    const mk = (e) => h('p', { class: 'act' }, h('b', null, PQ.fmtTime(e.ts)), ' ', e.text);
    ev.slice(0, 6).forEach((e) => L.append(mk(e)));
    if (ev.length > 6) L.append(h('details', null, h('summary', null, 'Earlier activity'), ev.slice(6).map(mk)));
    if (v.finished.length) {
      L.append(h('details', null, h('summary', null, `Finished or removed (${v.finished.length})`),
        v.finished.map((f) => h('p', { class: 'act' }, h('b', null, f.code), ' ', f.name, dash, f.status.replace('_', ' ')))));
    }
  }
  function askPause() {
    const m = modal(h('h2', null, 'How long a break?'), h('p', { class: 'muted' }, 'Guests see "back in about N minutes" and estimates freeze.'));
    for (const mins of [5, 10, 15, 20, 30]) m.sheet.append(h('button', { class: 'btn', type: 'button', onclick: () => { m.close(); act('/api/host/pause', { minutes: mins }, 'Break started'); } }, `${mins} minutes`));
    m.sheet.append(h('button', { class: 'btn quiet', type: 'button', onclick: m.close }, 'Cancel'));
  }

  // ------------------------------------------------------------ MESSAGES tab
  function buildMessages(v) {
    const P = ui.messages;
    clear(P);
    const fields = {};
    P.append(h('p', { class: 'muted' }, 'Edit any message guests see. Placeholders: {name} {minutes} {wait} {time}. Changes apply to the next alert that is sent.'));
    for (const key of Object.keys(v.defaults)) {
      const ta = h('textarea', { id: `m_${key}`, maxlength: 400 });
      ta.value = v.messages[key];
      fields[key] = ta;
      const reset = h('button', { class: 'linkbtn', type: 'button' }, 'Reset to default');
      reset.addEventListener('click', () => { ta.value = v.defaults[key]; });
      P.append(h('div', { class: 'msg' }, h('label', { for: `m_${key}` }, v.labels[key]), ta, reset));
    }
    const save = h('button', { class: 'btn primary', type: 'button' }, 'Save messages');
    save.addEventListener('click', async () => {
      const out = {};
      for (const [k, ta] of Object.entries(fields)) out[k] = ta.value;
      await act('/api/host/messages', { messages: out }, 'Messages saved. They apply to the next alert.');
    });
    P.append(save);
  }

  // ------------------------------------------------------------ SETUP tab
  async function buildSetup(v) {
    const P = ui.setup;
    clear(P);
    const wifiS = h('input', { type: 'text', id: 'ssid', maxlength: 32, autocomplete: 'off', placeholder: 'Network name' });
    const wifiP = h('input', { type: 'text', id: 'wpw', maxlength: 63, autocomplete: 'off', placeholder: 'Password' });
    if (v.wifi) { wifiS.value = v.wifi.ssid; wifiP.value = v.wifi.password || ''; }
    const wifiSave = h('button', { class: 'btn', type: 'button' }, 'Save Wi-Fi details');
    wifiSave.addEventListener('click', () => act('/api/host/wifi', { ssid: wifiS.value, password: wifiP.value }, 'Wi-Fi saved. Reload the sign to see it.'));

    const cur = h('input', { type: 'password', inputmode: 'numeric', maxlength: 4, id: 'cur', placeholder: 'Your host PIN', autocomplete: 'off' });
    const nw = h('input', { type: 'password', inputmode: 'numeric', maxlength: 4, id: 'newpin', placeholder: 'New 4-digit PIN', autocomplete: 'off' });
    const which = h('select', { id: 'which' }, h('option', { value: 'host' }, 'Host PIN (this dashboard)'), h('option', { value: 'reader' }, 'Reader PIN (Sally\'s iPad)'));
    const pinSave = h('button', { class: 'btn', type: 'button' }, 'Change PIN');
    pinSave.addEventListener('click', async () => {
      await act('/api/host/pin', { role: which.value, current: cur.value, pin: nw.value }, which.value === 'reader' ? 'Reader PIN changed. The iPad will ask for the new one.' : 'Host PIN changed. Other devices were signed out.');
      cur.value = ''; nw.value = '';
    });

    const linkBox = h('div', null, h('p', { class: 'muted' }, 'Loading links…'));
    api('/api/host/links').then((r) => {
      clear(linkBox);
      const row = (label, url, qr, note) => {
        const el = h('div', { class: 'linkrow' }, h('b', null, label), h('br'), url, note ? h('div', { class: 'fine' }, note) : null);
        if (qr) { const d = h('div', { class: 'qrs' }); d.append(document.importNode(new DOMParser().parseFromString(qr, 'image/svg+xml').documentElement, true)); el.append(d); }
        return el;
      };
      linkBox.append(
        row('Guest link (the QR sign points here)', r.links.guest, null),
        row('Reader iPad (needs the reader PIN)', r.links.reader, r.qr.reader, 'Scan this with the iPad camera to open it.'),
        row('TV / tablet display (no PIN)', r.links.tv, r.qr.tv, 'Open it on the TV or tablet by the stairs.'),
        h('a', { class: 'btn primary', href: r.links.sign, target: '_blank', rel: 'noopener' }, 'Open printable sign'));
    }).catch(() => { clear(linkBox).append(h('p', { class: 'err' }, 'Could not load links.')); });

    P.append(
      h('div', { class: 'sec' }, 'Links for your devices'), linkBox,
      h('div', { class: 'sec' }, 'Wi-Fi for the sign'),
      h('div', { class: 'field' }, h('label', { for: 'ssid' }, 'Network'), wifiS),
      h('div', { class: 'field' }, h('label', { for: 'wpw' }, 'Password'), wifiP), wifiSave,
      h('div', { class: 'sec' }, 'Change a PIN'),
      h('div', { class: 'field' }, which), h('div', { class: 'field' }, cur), h('div', { class: 'field' }, nw), pinSave);

    ui.testBox = h('div', null);
    P.append(ui.testBox);
    buildTest(v);

    const end = h('button', { class: 'btn danger', type: 'button' }, 'End night and erase all guest data');
    end.addEventListener('click', () => {
      const m = modal(h('h2', null, 'End the night?'),
        h('p', null, 'This permanently erases every guest, spot and activity record. It cannot be undone. Your messages, PINs and Wi-Fi details are kept.'),
        h('label', { for: 'endtxt' }, 'Type END to confirm'));
      const t = h('input', { type: 'text', id: 'endtxt', autocomplete: 'off', autocapitalize: 'characters' });
      const go = h('button', { class: 'btn danger', type: 'button' }, 'Erase everything');
      go.addEventListener('click', async () => { if (t.value.trim().toUpperCase() !== 'END') return; m.close(); await act('/api/host/end-night', { confirm: 'END' }, 'Night ended. All guest data erased.'); });
      m.sheet.append(t, go, h('button', { class: 'btn', type: 'button', onclick: m.close }, 'Cancel'));
    });
    P.append(h('div', { class: 'sec' }, 'End of night'),
      h('p', { class: 'muted' }, 'Everything is also erased automatically 24 hours after the last activity.'), end);
  }

  function buildTest(v) {
    const B = ui.testBox;
    if (!B) return;
    clear(B);
    if (!v.allowTest) return;
    const timeIn = h('input', { type: 'text', id: 'tc', inputmode: 'numeric', placeholder: 'e.g. 18:19 (24-hour)', autocomplete: 'off' });
    let speed = v.testClock ? (PQ.clock.speed || 1) : 1;
    const seg = h('div', { class: 'seg' });
    const speeds = v.speeds.filter((s) => [0, 1, 10, 60].includes(s));
    const btns = speeds.map((s) => {
      const b = h('button', { type: 'button', 'aria-pressed': s === speed ? 'true' : 'false' }, s === 0 ? 'Frozen' : `${s}x`);
      b.addEventListener('click', () => { speed = s; btns.forEach((x, i) => x.setAttribute('aria-pressed', speeds[i] === s)); });
      return b;
    });
    seg.style = null;
    btns.forEach((b) => seg.append(b));
    const setBtn = h('button', { class: 'btn primary', type: 'button' }, 'Set test clock');
    setBtn.addEventListener('click', () => act('/api/host/test-clock', { action: 'set', time: timeIn.value.trim(), speed }, 'Test clock set'));
    const quick = h('div', { class: 'tools' });
    for (const t of ['17:55', '18:00', '18:10', '18:19', '18:29', '18:31', '21:20', '21:29', '22:20']) {
      quick.append(h('button', { class: 'btn slim', type: 'button', onclick: () => act('/api/host/test-clock', { action: 'set', time: t, speed }, `Clock set to ${t}`) }, t));
    }
    B.append(h('div', { class: 'sec' }, 'Test clock (dry run only)'),
      h('p', { class: 'muted' }, `Pretend it is ${v.eventDate} at a time you choose, and fast-forward. Times are Eastern. Speed:`), seg,
      h('div', { class: 'field' }, timeIn), setBtn, quick,
      h('button', { class: 'btn', type: 'button', onclick: () => confirmBox('Erase test data?', 'Removes every guest and activity record but keeps the clock where it is.', 'Erase', () => act('/api/host/test-clock', { action: 'reset' }, 'Test data erased'), true) }, 'Erase all test data'),
      h('button', { class: 'btn danger', type: 'button', onclick: () => confirmBox('Return to real time?', 'Switches to the real clock and erases everything created during testing. Do this before the party.', 'Return to real time', () => act('/api/host/test-clock', { action: 'real' }, 'Back to real time'), true) }, 'Return to real time (erases test data)'));
  }

  // ------------------------------------------------------------ shell
  function build(v) {
    clear(root);
    const testbar = h('div', { class: 'testbar hide', role: 'status' }, '');
    const clockEl = h('small', null, '');
    const toast = h('div', null);
    const line = h('div', null);
    const messages = h('div', { class: 'hide' });
    const setup = h('div', { class: 'hide' });
    const tabs = h('div', { class: 'tabs', role: 'tablist' });
    const panels = { line, messages, setup };
    const tabBtns = {};
    for (const [key, label] of [['line', 'Line'], ['messages', 'Messages'], ['setup', 'Setup']]) {
      const b = h('button', { type: 'button', role: 'tab', 'aria-selected': key === tab ? 'true' : 'false' }, label);
      b.addEventListener('click', () => {
        tab = key;
        for (const k of Object.keys(panels)) { panels[k].classList.toggle('hide', k !== key); tabBtns[k].setAttribute('aria-selected', k === key); }
      });
      tabBtns[key] = b; tabs.append(b);
    }
    const out = h('button', { class: 'linkbtn', type: 'button' }, 'Sign out');
    out.addEventListener('click', async () => { try { await api('/api/auth/logout', {}); } catch { /* ignore */ } if (live) live.stop(); start(); });
    root.append(testbar, h('div', { class: 'host' },
      h('header', null, h('img', { src: '/assets/logo.png', alt: 'Panic Productions', width: 44, height: 44 }), h('div', { class: 't' }, 'Party host', clockEl), h('span', { style: null }), out),
      toast, tabs, line, messages, setup));
    ui = { testbar, clockEl, toast, line, messages, setup, testBox: null };
    buildMessages(v);
    buildSetup(v);
  }

  function render(v) {
    view = v;
    if (!ui) build(v);
    ui.testbar.classList.toggle('hide', !v.testClock);
    if (v.testClock) ui.testbar.textContent = `TEST CLOCK IS ON (${PQ.fmtTime(PQ.clock.now())}, speed ${PQ.clock.speed}x). Not real time.`;
    ui.clockEl.textContent = `${PQ.fmtTime(PQ.clock.now())} Eastern${dash}${v.phase === 'before' ? 'signups not open yet' : v.phase === 'open' ? 'signups open' : 'signups closed'}`;
    renderLine(v);
    if (ui.testBox && ui.lastTest !== `${v.testClock}${v.allowTest}`) { ui.lastTest = `${v.testClock}${v.allowTest}`; buildTest(v); }
  }

  function start() {
    ui = null; view = null;
    api('/api/host/state').then((v) => {
      PQ.clock.sync(v);
      render(v);
      live = PQ.live({ stream: '/api/host/stream', state: '/api/host/state', onData: render, onAuthLost: () => { if (live) live.stop(); start(); } });
    }).catch((e) => {
      if (e.status === 401) PQ.loginScreen('host', root, start, 'Party host');
      else if (e.status === 404) clear(root).append(h('p', { class: 'center' }, 'This link is not valid.'));
      else clear(root).append(h('p', { class: 'center err' }, e.message), h('button', { class: 'btn', onclick: start }, 'Try again'));
    });
  }
  setInterval(() => { if (view && ui) { ui.clockEl.textContent = `${PQ.fmtTime(PQ.clock.now())} Eastern${dash}${view.phase === 'before' ? 'signups not open yet' : view.phase === 'open' ? 'signups open' : 'signups closed'}`; } }, 5000);
  start();
})();
