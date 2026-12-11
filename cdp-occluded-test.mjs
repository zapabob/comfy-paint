// Occluded-window canvas fix verification:
// 1. instrument pointer events, 2. inject trusted pen stroke (force ramp),
// 3. sample doc-canvas ink WHILE THE WINDOW IS COVERED, 4. print verdict.
import WebSocket from 'ws';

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

console.log('instrument:', await evalJs(`(() => {
  window.__penEv = [];
  document.addEventListener('pointerdown', e => window.__penEv.push({ pt: e.pointerType, p: e.pressure }), true);
  document.addEventListener('pointermove', e => { if (e.buttons) window.__penEv.push({ pt: e.pointerType, p: e.pressure }); }, true);
  return 'ok';
})()`));

const rect = JSON.parse(await evalJs(`JSON.stringify((r => ({x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)}))(document.querySelector('canvas.doc-canvas').getBoundingClientRect()))`));
const x0 = rect.x + Math.round(rect.w * 0.25), y0 = rect.y + Math.round(rect.h * 0.35);
const x1 = rect.x + Math.round(rect.w * 0.70), y1 = rect.y + Math.round(rect.h * 0.62);

const mouse = (type, x, y, opts = {}) => send('Input.dispatchMouseEvent', { type, x, y, pointerType: 'pen', ...opts });
await evalJs(`window.__penEv = []; 'ok'`);
await mouse('mouseMoved', x0, y0);
await sleep(60);
await mouse('mousePressed', x0, y0, { button: 'left', buttons: 1, clickCount: 1, force: 0.2 });
await sleep(50);
for (let i = 1; i <= 12; i++) {
  const t = i / 12;
  await mouse('mouseMoved', Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), { buttons: 1, force: +(0.2 + 0.8 * t).toFixed(2) });
  await sleep(25);
}
await mouse('mouseReleased', x1, y1, { button: 'left', buttons: 0, clickCount: 1, force: 1 });
console.log('pointer events seen by page:', await evalJs(`(window.__penEv || []).length`));

// let rAF run a bit while the window stays occluded
await sleep(1500);

const res = JSON.parse(await evalJs(`(async () => {
  const c = document.querySelector('canvas.doc-canvas');
  const ctx = c.getContext('2d');
  const r = c.getBoundingClientRect();
  const kx = c.width / r.width, ky = c.height / r.height;
  const d = ctx.getImageData(Math.round((${x0} - r.x) * kx) - 10, Math.round((${y0} - r.y) * ky) - 10, Math.round(((${x1} - ${x0}) * kx) + 20), Math.round(((${y1} - ${y0}) * ky) + 20)).data;
  let ink = 0;
  for (let p = 3; p < d.length; p += 4) if (d[p] > 0) ink++;
  return JSON.stringify({ inkPixels: ink });
})()`));
console.log('OCCLUDED doc-canvas ink:', JSON.stringify(res));
console.log(res.inkPixels > 100 ? 'FIX VERIFIED: composite ran while occluded' : 'STILL BROKEN: no composite while occluded');
ws.close();
process.exit(0);
