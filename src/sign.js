import { qrSvg, wifiPayload } from './qr.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Printable sign (US Letter). Served only to a signed-in host; pulls the final public URL from the request. */
export function renderSign({ joinUrl, wifi }) {
  const hasWifi = wifi && wifi.ssid;
  const net = hasWifi ? esc(wifi.ssid) : '[network]';
  const pw = hasWifi ? esc(wifi.password || '(no password)') : '[password]';
  const mainQr = qrSvg(joinUrl, { margin: 2, fg: '#000', bg: '#fff' });
  const wifiQr = hasWifi ? qrSvg(wifiPayload(wifi.ssid, wifi.password || ''), { margin: 2, fg: '#000', bg: '#fff' }) : '';
  const shown = joinUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Print: session sign</title>
<link rel="icon" href="/assets/favicon.png"><link rel="stylesheet" href="/assets/sign.css"></head>
<body>
<div class="bar noprint"><span>Print this page on US Letter, portrait. Turn on "Background graphics" so the black header prints.</span><button id="print">Print sign</button></div>
<main class="sheet">
  <header class="top"><img src="/assets/logo.png" alt="Panic Productions" class="logo"><div class="presents"><p class="p1">Panic Productions presents</p><p class="p2">Sessions with Sally</p></div></header>
  <h1><span class="ball" aria-hidden="true">\u{1F52E}</span> Book a session</h1>
  <p class="scan">Scan to join the line</p>
  <div class="qr">${mainQr}</div>
  <p class="url">${esc(shown)}</p>
  <ol class="steps">
    <li>Scan the code and enter your name.</li>
    <li>Keep the page open. We'll show an alert and play a sound when it's your turn.</li>
    <li>Turn your volume up and switch your ringer on.</li>
    <li>When it says <b>"Head up now,"</b> go to the top of the stairs.</li>
  </ol>
  <p class="foot">Lost your spot? Scan again. Sessions are about 7 minutes. Pairs welcome.</p>
  <div class="bottom"><p class="wifi">Weak signal? Join our Wi-Fi:<br><b>${net}</b> / <b>${pw}</b></p>
  ${hasWifi ? `<figure class="wq">${wifiQr}<figcaption>Scan to join Wi-Fi</figcaption></figure>` : ''}</div>
</main>
<script src="/assets/sign.js"></script>
</body></html>`;
}
