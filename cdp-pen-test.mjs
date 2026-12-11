// CDP pen-input test for the installed ComfyPaint app.
// Injects trusted pointer events (pointerType 'pen', ramping force) into the
// renderer, records what the page's pointer handlers see, samples canvas
// pixels along the stroke, and saves a screenshot.
import WebSocket from 'ws';
import fs from 'node:fs';

const CDP_HTTP = 'http://127.0.0.1:9222';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const targets = await (await fetch(CDP_HTTP + '/json')).json();
const page = targets.find(t => t.type === 'page');
if (!page) throw new Error('no page target: ' + JSON.stringify(targets.map(t => t.type)));

const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

let id = 0;
const pending = new Map();
ws.on('message', raw => {
  const m = JSON.parse(raw.toString());
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, m => (m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result)));
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r.result.value;
}

await send('Runtime.enable');
await send('Page.enable');

// 1. instrument pointer events
console.log('instrument:', await evalJs(`(() => {
  window.__penEv = [];
  document.addEventListener('pointerdown', e => window.__penEv.push({ t: 'down', pt: e.pointerType, p: e.pressure, x: e.clientX, y: e.clientY }), true);
  document.addEventListener('pointermove', e => { if (e.buttons || e.pressure) window.__penEv.push({ t: 'move', pt: e.pointerType, p: e.pressure, x: e.clientX, y: e.clientY }); }, true);
  document.addEventListener('pointerup', e => window.__penEv.push({ t: 'up', pt: e.pointerType, p: e.pressure }), true);
  return 'ok';
})()`));

// 2. find the paint canvas
const canvases = await evalJs(`JSON.stringify([...document.querySelectorAll('canvas')].map(c => {
  const r = c.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), cw: c.width, ch: c.height, id: c.id, cls: c.className };
}))`);
const list = JSON.parse(canvases);
console.log('canvases:', JSON.stringify(list));
const cv = list.filter(c => c.w > 100 && c.h > 100).sort((a, b) => b.w * b.h - a.w * a.h)[0];
if (!cv) throw new Error('no visible paint canvas');
const x0 = cv.x + Math.round(cv.w * 0.25), y0 = cv.y + Math.round(cv.h * 0.35);
const x1 = cv.x + Math.round(cv.w * 0.70), y1 = cv.y + Math.round(cv.h * 0.62);

// 3. clear event log, dispatch pen stroke with force ramp 0.15 -> 1.0
await evalJs(`window.__penEv = []; 'ok'`);
const mouse = async (type, x, y, opts = {}) => send('Input.dispatchMouseEvent', { type, x, y, pointerType: 'pen', ...opts });
await mouse('mouseMoved', x0, y0);
await sleep(80);
await mouse('mousePressed', x0, y0, { button: 'left', buttons: 1, clickCount: 1, force: 0.15 });
await sleep(60);
const STEPS = 16;
const forces = [];
for (let i = 1; i <= STEPS; i++) {
  const t = i / STEPS;
  const x = Math.round(x0 + (x1 - x0) * t), y = Math.round(y0 + (y1 - y0) * t);
  const f = 0.15 + 0.85 * t;
  forces.push(+f.toFixed(2));
  await mouse('mouseMoved', x, y, { buttons: 1, force: +f.toFixed(2) });
  await sleep(25);
}
await mouse('mouseReleased', x1, y1, { button: 'left', buttons: 0, clickCount: 1, force: 1 });
await sleep(400);

// 4. what did the page see
const evs = await evalJs(`JSON.stringify((window.__penEv || []).slice(0, 6)) + ' ... total=' + (window.__penEv || []).length`);
console.log('page pointer events:', evs);

// 5. sample canvas pixels along the stroke line
const samples = await evalJs(`(async () => {
  const cs = [...document.querySelectorAll('canvas')];
  const big = cs.filter(c => c.getBoundingClientRect().width > 100).sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const ctx = big.getContext('2d');
  const r = big.getBoundingClientRect();
  const sx = r.x, sy = r.y;
  const pts = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    const px = sx + ${x0} + (${x1} - ${x0}) * t - sx; // client->canvas local
    const localX = Math.round(${x0} + (${x1} - ${x0}) * t - (sx));
    const localY = Math.round(${y0} + (${y1} - ${y0}) * t - (sy));
    // canvas backing store may be scaled vs css size
    const kx = big.width / r.width, ky = big.height / r.height;
    const bx = Math.round(localX * kx), by = Math.round(localY * ky);
    const d = ctx.getImageData(Math.max(0, bx - 6), Math.max(0, by - 6), 13, 13).data;
    let maxA = 0, sumA = 0;
    for (let p = 3; p < d.length; p += 4) { const a = d[p]; sumA += a; if (a > maxA) maxA = a; }
    pts.push({ t: +t.toFixed(2), maxA, sumA });
  }
  return JSON.stringify(pts);
})()`);
console.log('canvas alpha along ramp:', samples);

// 6. screenshot
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(new URL('./pen-stroke.png', import.meta.url), Buffer.from(shot.data, 'base64'));
console.log('screenshot saved');
ws.close();
