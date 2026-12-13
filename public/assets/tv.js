/* TV / tablet display by the stairs. First name + last initial only. */
(() => {
  const { h, $, clear } = PQ;
  const root = $('#app');
  const tok = location.pathname.split('/').pop();
  let view = null;
  let cd = null;

  function render(v) {
    view = v;
    clear(root);
    const head = h('div', { class: 'top' },
      h('img', { src: '/assets/logo.png', alt: 'Panic Productions' }),
      h('div', null, h('p', { class: 't1' }, 'Sessions with Sally'), h('p', { class: 't2' }, 'Panic Productions')));
    let mid; let foot;
    if (v.phase === 'before') {
      cd = h('p', { class: 'now' }, '');
      mid = h('div', null, h('p', { class: 'cap' }, `Signups open at ${PQ.fmtTime(v.openAt)}`), cd);
      tickCountdown();
      foot = h('div', { class: 'foot' }, h('span', null, 'Scan the QR code to join the line'));
    } else {
      cd = null;
      const left = h('div', null,
        h('p', { class: 'cap' }, 'Now'), h('p', { class: 'now' }, v.now_ || '\u2014'),
        h('p', { class: 'cap' }, 'Up next'), h('p', { class: 'next' }, v.next || '\u2014'));
      const right = h('div', null, h('p', { class: 'cap' }, 'On deck'),
        v.list.length ? h('ul', null, v.list.map((n) => h('li', null, n))) : h('p', { class: 'more' }, '\u2014'),
        v.more ? h('p', { class: 'more' }, `+ ${v.more} more waiting`) : null);
      mid = h('div', { class: 'mid' }, left, right);
      const closed = v.phase === 'closed';
      foot = h('div', { class: 'foot' },
        h('span', null, closed ? 'Signups are closed for tonight' : 'Scan the QR code to join the line'),
        h('span', null, `${v.done} sessions done${v.waitlist ? ` · ${v.waitlist} on the waitlist` : ''}`));
    }
    const kids = [head];
    if (v.hold) kids.push(h('div', { class: 'holdbar' }, `Short break, back in about ${v.hold.minutes} min`));
    kids.push(mid, foot);
    root.append(h('div', { class: 'tvw' }, ...kids));
  }
  function tickCountdown() { if (cd && view) cd.textContent = PQ.fmtCountdown(view.openAt - PQ.clock.now()); }
  setInterval(tickCountdown, 1000);

  PQ.live({
    stream: `/api/tv/${tok}/stream`, state: `/api/tv/${tok}/state`, onData: render,
    onAuthLost: () => { clear(root).append(h('p', { class: 'center' }, 'This display link is not valid.')); },
  });
})();
