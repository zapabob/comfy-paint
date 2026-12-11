// Re-sample the ComfyPaint doc-canvas after bringing the window to foreground,
// then capture a screenshot (works once the window is visible/rAF unthrottled).
import WebSocket from 'ws';
import fs from 'node:fs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

let id = 0;
const pending = new Map();
ws.on('message', raw => {
  const m = JSON.parse(raw.toString());
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((res, rej) => {
  const mid = ++id;
  pending.set(mid, m => (m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result)));
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const evalJs = async expression => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
};

await send('Runtime.enable');
await send('Page.enable');

// any rAF refresh should now run in foreground; wait a moment
await sleep(1500);

const rect = JSON.parse(await evalJs(`JSON.stringify((r => ({x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)}))(document.querySelector('canvas.doc-canvas').getBoundingClientRect()))`));
const x0 = rect.x + Math.round(rect.w * 0.25), y0 = rect.y + Math.round(rect.h * 0.35);
const x1 = rect.x + Math.round(rect.w * 0.70), y1 = rect.y + Math.round(rect.h * 0.62);

const samples = await evalJs(`(async () => {
  const c = document.querySelector('canvas.doc-canvas');
  const ctx = c.getContext('2d');
  const r = c.getBoundingClientRect();
  const kx = c.width / r.width, ky = c.height / r.height;
  const pts = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    const bx = Math.round((${x0} + (${x1} - ${x0}) * t - r.x) * kx);
    const by = Math.round((${y0} + (${y1} - ${y0}) * t - r.y) * ky);
    const d = ctx.getImageData(Math.max(0, bx - 6), Math.max(0, by - 6), 13, 13).data;
    let maxA = 0, sumA = 0;
    for (let p = 3; p < d.length; p += 4) { const a = d[p]; sumA += a; if (a > maxA) maxA = a; }
    pts.push({ t: +t.toFixed(2), maxA, sumA });
  }
  // also probe a wide box around the whole stroke for any ink
  const d2 = ctx.getImageData(Math.round((${x0} - r.x) * kx) - 10, Math.round((${y0} - r.y) * ky) - 10, Math.round(((${x1} - ${x0}) * kx) + 20), Math.round(((${y1} - ${y0}) * ky) + 20)).data;
  let ink = 0;
  for (let p = 3; p < d2.length; p += 4) if (d2[p] > 0) ink++;
  return JSON.stringify({ pts, inkPixels: ink, bg: [d2[0], d2[1], d2[2], d2[3]] });
})()`);
console.log('doc-canvas ink:', samples);

const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(new URL('./pen-stroke.png', import.meta.url), Buffer.from(shot.data, 'base64'));
console.log('screenshot saved');
ws.close();
process.exit(0);
