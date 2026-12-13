import QRCode from 'qrcode';

/** Returns an SVG string (one <path>, crisp edges) for the given text. */
export function qrSvg(text, { margin = 2, fg = '#000', bg = '#fff' } = {}) {
  const q = QRCode.create(String(text), { errorCorrectionLevel: 'M' });
  const n = q.modules.size;
  const d = q.modules.data;
  let p = '';
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (d[y * n + x]) p += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }
  const s = n + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" shape-rendering="crispEdges" role="img"><rect width="${s}" height="${s}" fill="${bg}"/><path d="${p}" fill="${fg}"/></svg>`;
}

const esc = (s) => String(s).replace(/([\\;,:"])/g, '\\$1');
/** Standard Wi-Fi join QR payload understood by iOS and Android cameras. */
export function wifiPayload(ssid, password) {
  return password ? `WIFI:T:WPA;S:${esc(ssid)};P:${esc(password)};;` : `WIFI:T:nopass;S:${esc(ssid)};;`;
}
