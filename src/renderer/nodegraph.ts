// ComfyUI-style node graph editor. DOM nodes on a pannable/zoomable canvas
// with SVG bezier wires, a node palette, workflow save/load, queue execution
// through the ComfyPaint API (POST /prompt + WS progress) and image previews.
import { NODE_DEFS, NODE_MAP } from '../shared/nodes.js';
import { app } from './panels.js';

interface GraphNode { id: string; class_type: string; x: number; y: number; params: Record<string, unknown>; }
interface Wire { toId: string; toParam: string; fromId: string; fromSlot: number; }
type HistoryNodeOut = { images?: { filename: string }[] };
type HistoryEntryPayload = { status: { completed: boolean; status_str: string }; outputs: Record<string, Record<string, HistoryNodeOut>> };
type HistoryPayload = Record<string, HistoryEntryPayload>;

let nodes: GraphNode[] = [];
let nextId = 1;
let zoom = 1;
let panX = 40;
let panY = 40;
let container: HTMLElement;
let wireSvg: SVGElement;
let graphHost: HTMLElement;
let clientId = 'comfypaint-' + Math.random().toString(16).slice(2);
let ws: WebSocket | null = null;

const linkTypes = new Set(['IMAGE', 'MASK', 'STRING']);

export function initNodeGraph(): void {
  graphHost = document.getElementById('nodegraph')!;
  graphHost.innerHTML = '';
  const head = el('div', 'graph-head');
  const title = el('span', 'graph-title', 'Node Graph — ComfyUI-compatible workflow');
  const runBtn = el('button', 'btn primary', '▶ Queue (Run)');
  runBtn.addEventListener('click', () => void runWorkflow());
  const saveBtn = el('button', 'btn', 'Save workflow');
  saveBtn.addEventListener('click', () => saveWorkflow());
  const loadBtn = el('button', 'btn', 'Load workflow');
  loadBtn.addEventListener('click', () => void loadWorkflowDialog());
  const addBtn = el('button', 'btn', 'Add node');
  addBtn.addEventListener('click', e => showPalette(e as MouseEvent));
  const fromCanvas = el('button', 'btn', 'Canvas → graph');
  fromCanvas.addEventListener('click', () => void sendCanvasToGraph());
  const toCanvas = el('button', 'btn', 'Output → canvas');
  toCanvas.addEventListener('click', () => void sendOutputToCanvas());
  const status = el('span', 'graph-status');
  status.id = 'graph-status';
  const closeBtn = el('button', 'mini-btn', '×');
  closeBtn.addEventListener('click', () => (document.getElementById('nodegraph') as HTMLElement).classList.remove('open'));
  head.append(title, status, runBtn, addBtn, fromCanvas, toCanvas, saveBtn, loadBtn, closeBtn);

  graphHost.append(head);
  const view = el('div', 'graph-view');
  view.id = 'graph-view';
  container = el('div', 'graph-container');
  container.id = 'graph-container';
  wireSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  wireSvg.classList.add('wires');
  container.append(wireSvg);
  view.append(container);
  graphHost.append(view);
  const outputs = el('div', 'graph-outputs');
  outputs.id = 'graph-outputs';
  graphHost.append(outputs);

  wireGraphEvents(view);
  connectWs(status);
  if (!nodes.length) seedDefaultWorkflow();
  renderAll();
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------------------------------------------------------------------------
// seeding / rendering
function seedDefaultWorkflow(): void {
  const n1 = makeNode('GradientImage', 60, 60);
  n1.params.width = 768; n1.params.height = 512;
  const n2 = makeNode('NoiseImage', 60, 320);
  n2.params.width = 768; n2.params.height = 512;
  const n3 = makeNode('Blend', 420, 120);
  n3.params.mode = 'soft-light'; n3.params.opacity = 0.6;
  n3.params.base = [n1.id, 0]; n3.params.layer = [n2.id, 0];
  const n4 = makeNode('LLMPalette', 60, 560);
  const n5 = makeNode('SaveImage', 780, 120);
  n5.params.image = [n3.id, 0];
  n5.params.filename_prefix = 'ComfyPaint';
}

function makeNode(class_type: string, x: number, y: number): GraphNode {
  const def = NODE_MAP[class_type];
  const n: GraphNode = { id: String(nextId++), class_type, x, y, params: {} };
  for (const spec of def.input) n.params[spec.name] = spec.default ?? (spec.type === 'IMAGE' ? null : '');
  nodes.push(n);
  return n;
}

function renderAll(): void {
  container.querySelectorAll('.gnode').forEach(n => n.remove());
  for (const n of nodes) container.append(renderNode(n));
  redrawWires();
}

function renderNode(n: GraphNode): HTMLElement {
  const def = NODE_MAP[n.class_type];
  const node = el('div', 'gnode');
  node.dataset.id = n.id;
  node.style.left = `${n.x}px`;
  node.style.top = `${n.y}px`;
  const head = el('div', 'gnode-head', def.display);
  node.append(head);
  // output ports
  const outRow = el('div', 'gnode-ports out');
  def.output.forEach((o, i) => {
    const port = el('div', 'port out');
    port.dataset.node = n.id;
    port.dataset.slot = String(i);
    port.dataset.type = o.type;
    port.title = `${o.name} (${o.type})`;
    const lab = el('span', 'port-label', o.name);
    outRow.append(port, lab);
  });
  if (def.output.length) node.append(outRow);
  // params
  for (const spec of def.input) {
    if (spec.type === 'IMAGE' || spec.type === 'MASK') {
      const row = el('div', 'gnode-ports in');
      const port = el('div', 'port in');
      port.dataset.node = n.id;
      port.dataset.param = spec.name;
      port.dataset.type = spec.type;
      port.title = `${spec.name} (${spec.type})`;
      row.append(port, el('span', 'port-label', spec.name));
      node.append(row);
      continue;
    }
    const row = el('div', 'gnode-param');
    row.append(el('span', 'param-label', spec.name));
    const v = n.params[spec.name];
    let widget: HTMLElement;
    if (spec.type === 'BOOLEAN') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = v === true || v === 'True';
      cb.addEventListener('change', () => n.params[spec.name] = cb.checked);
      widget = cb;
    } else if (spec.type === 'COMBO') {
      const sel = document.createElement('select');
      for (const o of spec.options ?? []) {
        const opt = document.createElement('option');
        opt.value = o; opt.textContent = o;
        sel.append(opt);
      }
      sel.value = String(v);
      sel.addEventListener('change', () => n.params[spec.name] = sel.value);
      widget = sel;
    } else if (spec.type === 'STRING' && spec.multiline) {
      const ta = document.createElement('textarea');
      ta.rows = 2;
      ta.value = String(v ?? '');
      ta.addEventListener('change', () => n.params[spec.name] = ta.value);
      widget = ta;
    } else {
      const num = document.createElement('input');
      num.type = 'number';
      num.value = String(v ?? '');
      if (spec.min != null) num.min = String(spec.min);
      if (spec.max != null) num.max = String(spec.max);
      num.step = String(spec.step ?? 1);
      num.addEventListener('change', () => n.params[spec.name] = spec.type === 'INT' || spec.type === 'SEED' ? Math.round(Number(num.value)) : Number(num.value));
      widget = num;
    }
    row.append(widget);
    node.append(row);
  }
  // drag handle + delete
  const del = el('button', 'gnode-del', '×');
  del.title = 'Delete node';
  del.addEventListener('click', e => {
    e.stopPropagation();
    nodes = nodes.filter(x => x.id !== n.id);
    for (const other of nodes) {
      for (const [k, v] of Object.entries(other.params)) {
        if (Array.isArray(v) && v[0] === n.id) delete other.params[k];
      }
    }
    renderAll();
  });
  head.append(del);
  head.addEventListener('pointerdown', e => startNodeDrag(e, node, n));
  return node;
}

// ---------------------------------------------------------------------------
// node dragging
function startNodeDrag(e: PointerEvent, nodeEl: HTMLElement, n: GraphNode): void {
  e.preventDefault();
  const startX = e.clientX, startY = e.clientY;
  const ox = n.x, oy = n.y;
  const move = (ev: PointerEvent) => {
    n.x = ox + (ev.clientX - startX) / zoom;
    n.y = oy + (ev.clientY - startY) / zoom;
    nodeEl.style.left = `${n.x}px`;
    nodeEl.style.top = `${n.y}px`;
    redrawWires();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

// ---------------------------------------------------------------------------
// wires
function redrawWires(): void {
  const svg = wireSvg as unknown as SVGSVGElement;
  svg.innerHTML = '';
  const cRect = container.getBoundingClientRect();
  for (const n of nodes) {
    const def = NODE_MAP[n.class_type];
    for (const spec of def.input) {
      if (!linkTypes.has(spec.type)) continue;
      const v = n.params[spec.name];
      if (!Array.isArray(v)) continue;
      const [fromId, slot] = v as [string, number];
      const inPort = container.querySelector(`.port.in[data-node="${n.id}"][data-param="${spec.name}"]`) as HTMLElement | null;
      const outPort = container.querySelector(`.port.out[data-node="${fromId}"][data-slot="${slot}"]`) as HTMLElement | null;
      if (!inPort || !outPort) continue;
      const a = centerInContainer(outPort, cRect);
      const b = centerInContainer(inPort, cRect);
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const dx = Math.max(40, (b.x - a.x) / 2);
      path.setAttribute('d', `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`);
      path.setAttribute('class', 'wire');
      svg.append(path);
    }
  }
}

function centerInContainer(portEl: HTMLElement, cRect: DOMRect): { x: number; y: number } {
  const r = portEl.getBoundingClientRect();
  return { x: (r.left + r.width / 2 - cRect.left) / zoom, y: (r.top + r.height / 2 - cRect.top) / zoom };
}

// ---------------------------------------------------------------------------
// graph view events: pan/zoom, port connect, palette
function wireGraphEvents(view: HTMLElement): void {
  view.tabIndex = 0;
  view.addEventListener('wheel', e => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoom = Math.max(0.25, Math.min(2.5, zoom * factor));
    applyGraphTransform();
  });
  view.addEventListener('pointerdown', e => {
    if (e.button === 1 || e.shiftKey || (e.target === view || e.target === container)) {
      const sx = e.clientX, sy = e.clientY, ox = panX, oy = panY;
      const move = (ev: PointerEvent) => {
        panX = ox + ev.clientX - sx;
        panY = oy + ev.clientY - sy;
        applyGraphTransform();
      };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      if (e.button === 2) return;
      if (e.button === 0 && (e.target === view || e.target === container) && !e.shiftKey) { /* also pan */ }
      return;
    }
  });
  view.addEventListener('contextmenu', e => { e.preventDefault(); showPalette(e); });
  container.addEventListener('pointerdown', e => {
    const portEl = (e.target as HTMLElement).closest('.port') as HTMLElement | null;
    if (!portEl) return;
    e.stopPropagation();
    e.preventDefault();
    const isOut = portEl.classList.contains('out');
    const ghost = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    ghost.setAttribute('class', 'wire ghost');
    wireSvg.append(ghost);
    const cRect = container.getBoundingClientRect();
    const from = centerInContainer(portEl, cRect);
    const move = (ev: PointerEvent) => {
      const cur = { x: (ev.clientX - cRect.left) / zoom, y: (ev.clientY - cRect.top) / zoom };
      const dx = Math.max(40, Math.abs(cur.x - from.x) / 2);
      const a = isOut ? from : cur;
      const b = isOut ? cur : from;
      ghost.setAttribute('d', `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`);
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      ghost.remove();
      const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.port') as HTMLElement | null;
      if (!target) return;
      if (isOut && target.classList.contains('in')) connect(outNodeSlot(portEl), target);
      else if (!isOut && target.classList.contains('out')) connect(outNodeSlot(target), portEl);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  applyGraphTransform();
}

function outNodeSlot(portEl: HTMLElement): { fromId: string; fromSlot: number } {
  return { fromId: portEl.dataset.node!, fromSlot: Number(portEl.dataset.slot ?? 0) };
}

function connect(from: { fromId: string; fromSlot: number }, inPort: HTMLElement): void {
  const toId = inPort.dataset.node!;
  const toParam = inPort.dataset.param!;
  const toNode = nodes.find(n => n.id === toId);
  if (!toNode || toNode.id === from.fromId) return;
  const def = NODE_MAP[toNode.class_type];
  const spec = def.input.find(i => i.name === toParam);
  if (!spec) return;
  const fromNode = nodes.find(n => n.id === from.fromId)!;
  const fromDef = NODE_MAP[fromNode.class_type];
  if (!fromDef.output[from.fromSlot] || fromDef.output[from.fromSlot].type !== spec.type) {
    setStatus(`type mismatch: ${fromDef.output[from.fromSlot]?.type ?? '?'} → ${spec.type}`);
    return;
  }
  toNode.params[toParam] = [from.fromId, from.fromSlot];
  redrawWires();
}

function applyGraphTransform(): void {
  container.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  redrawWires();
}

// ---------------------------------------------------------------------------
// palette
function showPalette(e: MouseEvent): void {
  document.querySelector('.palette')?.remove();
  const menu = el('div', 'palette');
  const cats = new Map<string, typeof NODE_DEFS>();
  for (const d of NODE_DEFS) {
    if (!cats.has(d.category)) cats.set(d.category, []);
    cats.get(d.category)!.push(d);
  }
  const rect = graphHost.getBoundingClientRect();
  menu.style.left = `${e.clientX - rect.left}px`;
  menu.style.top = `${e.clientY - rect.top}px`;
  for (const [cat, defs] of cats) {
    menu.append(el('div', 'palette-cat', cat));
    for (const d of defs) {
      const item = el('button', 'palette-item', d.display);
      item.addEventListener('click', () => {
        makeNode(d.class_type, (e.clientX - rect.left - panX) / zoom, (e.clientY - rect.top - panY) / zoom);
        renderAll();
        menu.remove();
      });
      menu.append(item);
    }
  }
  graphHost.append(menu);
  setTimeout(() => window.addEventListener('pointerdown', function close(ev) {
    if (!menu.contains(ev.target as Node)) { menu.remove(); window.removeEventListener('pointerdown', close); }
  }), 0);
}

// ---------------------------------------------------------------------------
// workflow <-> prompt conversion
export function buildPrompt(): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
  const prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {};
  for (const n of nodes) {
    prompt[n.id] = { class_type: n.class_type, inputs: JSON.parse(JSON.stringify(n.params)) };
  }
  return prompt;
}

async function runWorkflow(): Promise<void> {
  const prompt = buildPrompt();
  try {
    const res = await fetch(`${app.apiBase}/prompt`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, client_id: clientId }),
    });
    const j = await res.json() as { prompt_id?: string; error?: { errors: { message: string }[] } };
    if (!res.ok || j.error) {
      setStatus(`error: ${j.error?.errors?.map(e => e.message).join('; ') ?? res.status}`);
      return;
    }
    setStatus(`queued ${j.prompt_id}`);
    const promptId = j.prompt_id!;
    // poll history until finished (WS drives highlights meanwhile)
    const poll = setInterval(async () => {
      try {
        const h = await fetch(`${app.apiBase}/history/${promptId}`);
        const hj = await h.json() as HistoryPayload;
        const entry = hj[promptId];
        if (entry?.status?.completed) {
          clearInterval(poll);
          setStatus(`done (${entry.status.status_str})`);
          showHistoryOutputs(entry.outputs);
        }
      } catch { /* keep polling */ }
    }, 700);
  } catch (err) {
    setStatus(`request failed: ${(err as Error).message}`);
  }
}

function showHistoryOutputs(outputs: Record<string, Record<string, { images?: { filename: string }[] }>>): void {
  const strip = document.getElementById('graph-outputs')!;
  strip.innerHTML = '';
  for (const [, nodeOut] of Object.entries(outputs)) {
    for (const [, v] of Object.entries(nodeOut)) {
      const imgs = (v as { images?: { filename: string }[] })?.images ?? [];
      for (const im of imgs) {
        const img = document.createElement('img');
        img.className = 'output-thumb';
        img.src = `${app.apiBase}/view?filename=${encodeURIComponent(im.filename)}&type=output`;
        img.title = im.filename;
        img.addEventListener('dblclick', () => void sendOutputToCanvas(im.filename));
        strip.append(img);
      }
    }
  }
  setStatus(`outputs ready — double-click a thumbnail to load onto canvas`);
}

async function sendCanvasToGraph(): Promise<void> {
  const flat = app.doc.flatten();
  const b64 = flat.toDataURL('image/png').split(',')[1];
  const blob = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const fd = new FormData();
  fd.append('image', new Blob([blob], { type: 'image/png' }), 'canvas_export.png');
  const res = await fetch(`${app.apiBase}/upload/image`, { method: 'POST', body: fd });
  const j = await res.json() as { name: string };
  const n = makeNode('LoadImage', 60, 60);
  n.params.image = j.name;
  renderAll();
  setStatus(`uploaded as ${j.name} — LoadImage node added`);
}

async function sendOutputToCanvas(filename?: string): Promise<void> {
  if (!filename) {
    // load the newest output file
    const res = await fetch(`${app.apiBase}/history`);
    const j = await res.json() as HistoryPayload;
    const entries = Object.entries(j).sort((a, b) => Number(a[0].split('-')[0]) - Number(b[0].split('-')[0]));
    const last = entries.reverse().find(([, e]) => e.status?.completed);
    if (!last) { setStatus('no completed outputs yet'); return; }
    for (const [, v] of Object.entries(last[1].outputs)) {
      for (const [, v2] of Object.entries(v)) {
        const imgs = (v2 as { images?: { filename: string }[] })?.images ?? [];
        if (imgs.length) { filename = imgs[0].filename; break; }
      }
      if (filename) break;
    }
    if (!filename) { setStatus('no images in last output'); return; }
  }
  const img = new Image();
  img.src = `${app.apiBase}/view?filename=${encodeURIComponent(filename)}&type=output`;
  await new Promise<void>(res => { img.onload = () => res(); img.onerror = () => res(); });
  const doc = app.doc;
  const layer = doc.createLayer(filename.replace(/[^\w-]+/g, '_'));
  const s = Math.min(1, doc.width / img.naturalWidth, doc.height / img.naturalHeight);
  layer.ctx.drawImage(img, (doc.width - img.naturalWidth * s) / 2, (doc.height - img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
  app.view.requestRender();
  document.getElementById('nodegraph')!.classList.remove('open');
}

// ---------------------------------------------------------------------------
// workflow save/load
export function saveWorkflow(): string {
  const json = JSON.stringify({ format: 'comfypaint-workflow', version: 1, nodes, nextId }, null, 2);
  return json;
}

async function loadWorkflowDialog(): Promise<void> {
  if (window.comfyApp) {
    const path = await window.comfyApp.pickOpen({ title: 'Load workflow', filters: [{ name: 'Workflow', extensions: ['json'] }] });
    if (!path) return;
    const json = await window.comfyApp.readTextFile(path);
    loadWorkflowJson(json);
  } else {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'application/json';
    inp.addEventListener('change', async () => {
      const f = inp.files?.[0];
      if (f) loadWorkflowJson(await f.text());
    });
    inp.click();
  }
}

export function loadWorkflowJson(json: string): void {
  const o = JSON.parse(json);
  if (o.format !== 'comfypaint-workflow') { setStatus('not a ComfyPaint workflow file'); return; }
  nodes = o.nodes;
  nextId = o.nextId ?? Math.max(...nodes.map(n => Number(n.id) + 1), 1);
  renderAll();
  setStatus('workflow loaded');
}

function download(json: string, name: string): void {
  const a = document.createElement('a');
  a.href = 'data:application/json;base64,' + btoa(unescape(encodeURIComponent(json)));
  a.download = name;
  a.click();
}

function saveWorkflowDialog(): void {
  if (window.comfyApp) {
    void window.comfyApp.pickSave({ title: 'Save workflow', defaultPath: 'workflow.comfygraph.json' }).then(async p => {
      if (!p) return;
      await window.comfyApp!.writeFile(p, btoa(unescape(encodeURIComponent(saveWorkflow()))));
      setStatus('workflow saved');
    });
  } else download(saveWorkflow(), 'workflow.comfygraph.json');
}
void saveWorkflowDialog;

// ---------------------------------------------------------------------------
// websocket progress
function connectWs(statusEl: HTMLElement): void {
  try {
    ws = new WebSocket(`${app.apiBase.replace(/^http/, 'ws')}/ws?clientId=${clientId}`);
    ws.onmessage = ev => {
      try {
        const m = JSON.parse(ev.data) as { type: string; node?: string; value?: number; max?: number; status?: string };
        if (m.type === 'executing' && m.node) highlight(m.node);
        else if (m.type === 'executing' && !m.node) highlight(null);
        else if (m.type === 'progress' && m.node) setStatus(`node ${m.node}: ${Math.round(((m.value ?? 0) / (m.max ?? 1)) * 100)}%`);
        else if (m.type === 'status') setStatus(m.status ?? '');
      } catch { /* binary or unknown frames ignored */ }
    };
    ws.onclose = () => { setTimeout(() => { try { connectWs(statusEl); } catch { /* ignore */ } }, 4000); };
  } catch { /* no ws */ }
}

function highlight(nodeId: string | null): void {
  for (const n of container.querySelectorAll('.gnode')) n.classList.remove('executing');
  if (nodeId) container.querySelector(`.gnode[data-id="${nodeId}"]`)?.classList.add('executing');
}

function setStatus(s: string): void {
  const elx = document.getElementById('graph-status');
  if (elx) elx.textContent = s;
}

// click handlers used from the topbar
export function runWorkflowClick(): void { void runWorkflow(); }
