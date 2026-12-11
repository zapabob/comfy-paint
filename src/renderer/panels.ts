// Studio UI: panels (color, layers, history, navigator), dialogs (new canvas,
// adjustments, LLM settings), menus (filters), file ops, assistant chat,
// status bar.
import { Document, Layer, BlendMode, BLEND_MODES, nextLayerId, pathToGeom, geomToPath, getLayerProps } from './engine.js';
import { CanvasView, ToolId, ViewOpts } from './tools.js';
import { BRUSHES } from './brushes.js';
import {
  Img, gaussianBlur, sharpen, invert, grayscale, sepia, brightnessContrast,
  hueSaturation, posterize, pixelate, vignette, threshold, noise, resizeBilinear, flipImg, rotate90,
} from '../shared/imageops.js';
import { encodePsd, decodePsd } from '../shared/psd.js';
import { SymmetryMode, clampSegments } from '../shared/symmetry.js';
import { DEFAULT_PRESSURE_CURVE, PressureCurve, evalPressureCurve, gammaCurve, sanitizeCurve } from '../shared/pressure.js';
import { TEXTURE_IDS, TextureId } from '../shared/brushTexture.js';
import { maskPlaneFromRgba, rgbaFromMaskPlane } from '../shared/layermask.js';

export interface App {
  doc: Document;
  view: CanvasView;
  opts: ViewOpts;
  apiBase: string;
  appInfo: { version: string; apiPort: number; outputsDir: string; uploadsDir: string } | null;
}

declare global {
  interface Window {
    comfyApp?: {
      getApiBase(): Promise<string>;
      getAppInfo(): Promise<App['appInfo']>;
      pickOpen(o: unknown): Promise<string | null>;
      pickSave(o: unknown): Promise<string | null>;
      writeFile(p: string, b64: string): Promise<boolean>;
      readFile(p: string): Promise<string>;
      readTextFile(p: string): Promise<string>;
      openExternal(u: string): void;
      onMenuAction(cb: (a: string) => void): void;
    };
  }
}

export const app: App = { doc: null as unknown as Document, view: null as unknown as CanvasView, opts: null as unknown as ViewOpts, apiBase: '', appInfo: null };

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T => root.querySelector(sel) as T;
const el = (tag: string, cls?: string, text?: string): HTMLElement => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

export function rgbCss(c: [number, number, number]): string { return `rgb(${c[0]},${c[1]},${c[2]})`; }
export function hex(c: [number, number, number]): string {
  return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
}
export function fromHex(s: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

let recentColors: [number, number, number][] = [];
const swatches: [number, number, number][] = [
  [0, 0, 0], [255, 255, 255], [255, 68, 68], [255, 145, 0], [255, 214, 0], [72, 199, 90],
  [0, 158, 253], [90, 54, 214], [233, 64, 173], [122, 82, 64], [128, 128, 128], [200, 200, 200],
];

// ---------------------------------------------------------------------------
// boot
export async function bootStudio(): Promise<void> {
  if (window.comfyApp) {
    app.apiBase = await window.comfyApp.getApiBase();
    app.appInfo = await window.comfyApp.getAppInfo();
  }
  const restore = (() => { try { return localStorage.getItem('comfypaint-autosave'); } catch { return null; } })();
  if (restore) {
    try {
      app.doc = await Document.loadProject(restore);
    } catch {
      app.doc = new Document(1280, 800, 'transparent');
    }
  } else {
    app.doc = new Document(1280, 800, 'transparent');
  }
  app.view = new CanvasView(app.doc);
  app.opts = app.view.opts;
  app.view.onStatus = s => $('#status-msg').textContent = s;
  app.view.onColorPick = c => { setColor(c); };
  app.view.onCommit = () => { refreshLayersPanel(); refreshHistory(); scheduleAutosave(); };
  app.doc.onChange = () => { refreshLayersPanel(); refreshNavigator(); };
  app.view.mount($('#canvas-host'));
  buildToolRail();
  buildTopbar();
  buildColorPanel();
  buildToolOptions();
  buildLayersPanel();
  buildHistoryPanel();
  buildNavigator();
  buildFiltersMenu();
  buildStatusBar();
  buildAssistant();
  buildNodeGraphButton();
  refreshLayersPanel();
  refreshNavigator();
  refreshHistory();
  wireMenuActions();
  setInterval(scheduleAutosave, 30000);
}

// ---------------------------------------------------------------------------
// autosave
let autosaveTimer: number | null = null;
function scheduleAutosave(): void {
  if (autosaveTimer) window.clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => {
    try { localStorage.setItem('comfypaint-autosave', app.doc.serialize()); } catch { /* quota */ }
  }, 800);
}

// ---------------------------------------------------------------------------
// top bar
function buildTopbar(): void {
  const bar = $('#topbar');
  bar.append(
    brand(),
    btn('New', () => newCanvasDialog()),
    btn('Open', () => openImage()),
    btn('Save Project', () => saveProject()),
    btn('Export PNG', () => exportPng()),
    btn('↶', () => { app.doc.undo(); refreshHistory(); }, 'Undo (Ctrl+Z)'),
    btn('↷', () => { app.doc.redo(); refreshHistory(); }, 'Redo (Ctrl+Y)'),
    btn('Graph', () => toggleNodeGraph(), 'Node graph (Ctrl+G)'),
    btn('AI', () => toggleAssistant(), 'Local LLM assistant'),
    el('span', 'flex-spacer'),
  );
}

function brand(): HTMLElement {
  const b = el('div', 'brand');
  b.append(el('span', 'brand-mark'), el('span', 'brand-name', 'ComfyPaint'));
  return b;
}

function btn(label: string, onClick: () => void, title?: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'tb-btn';
  b.textContent = label;
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

// ---------------------------------------------------------------------------
// tool rail
const TOOL_ICONS: [ToolId, string, string][] = [
  ['brush', '🖌', 'Brush'],
  ['eraser', '⌫', 'Eraser'],
  ['bucket', '🪣', 'Fill (bucket)'],
  ['gradient', 'gradient', 'Gradient'],
  ['eyedropper', '⌖', 'Eyedropper (also right-click)'],
  ['text', 'T', 'Text'],
  ['rect-select', '▭', 'Rectangle select'],
  ['ellipse-select', '◯', 'Ellipse select'],
  ['lasso', 'lasso', 'Lasso select'],
  ['move', '✥', 'Move layer'],
  ['transform', '⤢', 'Transform selection (Enter to commit)'],
  ['blur', 'blur', 'Blur brush'],
  ['line', '／', 'Line'],
  ['rect', '▭', 'Rectangle'],
  ['ellipse', 'ellipse', 'Ellipse'],
  ['pan', '✋', 'Pan (space)'],
];

function buildToolRail(): void {
  const rail = $('#tool-rail');
  for (const [id, icon, title] of TOOL_ICONS) {
    const b = el('button', 'tool-btn');
    b.textContent = icon;
    b.title = title;
    b.dataset.tool = id;
    b.addEventListener('click', () => selectTool(id));
    rail.append(b);
  }
  selectTool('brush');
}

export function selectTool(t: ToolId): void {
  app.view.tool = t;
  for (const b of document.querySelectorAll('.tool-btn')) b.classList.toggle('active', (b as HTMLElement).dataset.tool === t);
  buildToolOptions();
  $('#status-tool').textContent = `Tool: ${t}`;
}

// ---------------------------------------------------------------------------
// color panel
let hue = 220;
let sat = 0.75;
let val = 0.85;

function buildColorPanel(): void {
  const panel = $('#color-panel');
  panel.innerHTML = '';
  const svWrap = el('div', 'sv-wrap');
  const sv = document.createElement('canvas');
  sv.className = 'sv-canvas';
  sv.width = 168; sv.height = 128;
  svWrap.append(sv);
  const cursor = el('div', 'sv-cursor');
  svWrap.append(cursor);
  const hueWrap = el('div', 'hue-wrap');
  const hueCv = document.createElement('canvas');
  hueCv.width = 168; hueCv.height = 14;
  hueCv.className = 'hue-canvas';
  hueWrap.append(hueCv);
  const hueCursor = el('div', 'hue-cursor');
  hueWrap.append(hueCursor);
  const hexRow = el('div', 'hex-row');
  const hexInput = document.createElement('input');
  hexInput.type = 'text';
  hexInput.value = hex(app.opts.color);
  hexInput.className = 'hex-input';
  hexInput.addEventListener('change', () => setColor(fromHex(hexInput.value)));
  hexRow.append(el('span', 'panel-label', 'HEX'), hexInput);
  const swRow = el('div', 'swatches');
  for (const c of swatches) {
    const s = el('button', 'swatch');
    s.style.background = rgbCss(c);
    s.addEventListener('click', () => setColor(c));
    swRow.append(s);
  }
  const recentRow = el('div', 'swatches recent');
  panel.append(svWrap, hueWrap, hexRow, swRow, recentRow);

  const drawSv = () => {
    const ctx = sv.getContext('2d')!;
    const [r, g, b] = hsvToRgb(hue, 1, 1);
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(0, 0, sv.width, sv.height);
    const white = ctx.createLinearGradient(0, 0, sv.width, 0);
    white.addColorStop(0, 'rgba(255,255,255,1)');
    white.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = white; ctx.fillRect(0, 0, sv.width, sv.height);
    const black = ctx.createLinearGradient(0, 0, 0, sv.height);
    black.addColorStop(0, 'rgba(0,0,0,0)');
    black.addColorStop(1, 'rgba(0,0,0,1)');
    ctx.fillStyle = black; ctx.fillRect(0, 0, sv.width, sv.height);
  };
  const drawHue = () => {
    const ctx = hueCv.getContext('2d')!;
    const grad = ctx.createLinearGradient(0, 0, sv.width, 0);
    for (let i = 0; i <= 6; i++) grad.addColorStop(i / 6, `rgb(${hsvToRgb(i * 60, 1, 1).join(',')})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, hueCv.width, hueCv.height);
  };
  const syncCursors = () => {
    const [r, g, b] = hsvToRgb(hue, sat, val);
    cursor.style.left = `${sat * sv.width}px`;
    cursor.style.top = `${(1 - val) * sv.height}px`;
    cursor.style.background = `rgb(${r},${g},${b})`;
    hueCursor.style.left = `${(hue / 360) * hueCv.width - 3}px`;
    hexInput.value = hex([r, g, b]);
  };
  const pick = (e: PointerEvent, target: HTMLElement, apply: (fx: number, fy: number) => void) => {
    const rect = target.getBoundingClientRect();
    apply(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)), Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)));
  };
  sv.addEventListener('pointerdown', e => {
    const move = (ev: PointerEvent) => pick(ev, sv, (fx, fy) => { sat = fx; val = 1 - fy; const c = hsvToRgb(hue, sat, val); setColor(c); syncCursors(); });
    move(e);
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  hueCv.addEventListener('pointerdown', e => {
    const move = (ev: PointerEvent) => pick(ev, hueCv, fx => { hue = fx * 360; const c = hsvToRgb(hue, sat, val); setColor(c); syncCursors(); drawSv(); });
    move(e);
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  drawSv(); drawHue(); syncCursors();
  renderRecent(recentRow);
}

export function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    const a = s * Math.min(v, 1 - v);
    return Math.round(255 * (v - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

export function setColor(c: [number, number, number]): void {
  app.opts.color = c;
  app.view.invalidateOpts();
  const hexInput = document.querySelector('.hex-input') as HTMLInputElement | null;
  if (hexInput) hexInput.value = hex(c);
  pushRecent(c);
}

function pushRecent(c: [number, number, number]): void {
  recentColors = [[...c], ...recentColors.filter(x => x.join() !== c.join())].slice(0, 10);
  const row = document.querySelector('.swatches.recent');
  if (row) renderRecent(row as HTMLElement);
}

function renderRecent(row: HTMLElement): void {
  row.innerHTML = '';
  row.append(el('span', 'panel-label', 'Recent'));
  for (const c of recentColors) {
    const s = el('button', 'swatch');
    s.style.background = rgbCss(c);
    s.addEventListener('click', () => setColor(c));
    row.append(s);
  }
}

// ---------------------------------------------------------------------------
// tool options
function buildToolOptions(): void {
  const panel = $('#tool-options');
  panel.innerHTML = '';
  const t = app.view.tool;
  const slider = (label: string, value: number, min: number, max: number, step: number, apply: (v: number) => void, fmt?: (v: number) => string) => {
    const row = el('div', 'opt-row');
    const lab = el('span', 'panel-label', label);
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(min); input.max = String(max); input.step = String(step);
    input.value = String(value);
    const out = el('span', 'opt-value', fmt ? fmt(value) : String(value));
    input.addEventListener('input', () => {
      const v = Number(input.value);
      out.textContent = fmt ? fmt(v) : String(v);
      apply(v);
      app.view.invalidateOpts();
      app.view.requestRender();
    });
    row.append(lab, input, out);
    panel.append(row);
    return row;
  };
  if (t === 'brush' || t === 'eraser' || t === 'blur') {
    if (t === 'brush') {
      const row = el('div', 'opt-row');
      const lab = el('span', 'panel-label', 'Brush');
      const sel = document.createElement('select');
      for (const b of BRUSHES) {
        const o = document.createElement('option');
        o.value = b.id; o.textContent = b.name;
        if (b.id === app.opts.brushId) o.selected = true;
        sel.append(o);
      }
      sel.addEventListener('change', () => { app.opts.brushId = sel.value; app.view.invalidateOpts(); });
      row.append(lab, sel);
      panel.append(row);
    }
    slider('Size', app.opts.size, 1, 400, 1, v => app.opts.size = v);
    slider('Opacity', app.opts.opacity, 0.02, 1, 0.01, v => app.opts.opacity = v, v => `${Math.round(v * 100)}%`);
    slider('Stabilizer', app.opts.smoothing, 0, 0.95, 0.01, v => app.opts.smoothing = v, v => `${Math.round(v * 100)}%`);
    const pr = el('label', 'opt-row check');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = app.opts.pressureEnabled;
    cb.addEventListener('change', () => app.opts.pressureEnabled = cb.checked);
    pr.append(cb, el('span', 'panel-label', 'Pen pressure'));
    panel.append(pr);
    // --- symmetry (axis mirrors / radial mandala) ---
    const srow = el('div', 'opt-row');
    srow.append(el('span', 'panel-label', 'Symmetry'));
    const ssel = document.createElement('select');
    for (const m of ['off', 'vertical', 'horizontal', 'quad', 'radial'] as SymmetryMode[]) {
      const o = document.createElement('option');
      o.value = m; o.textContent = m;
      if (m === app.opts.symmetry.mode) o.selected = true;
      ssel.append(o);
    }
    ssel.addEventListener('change', () => {
      app.opts.symmetry = { ...app.opts.symmetry, mode: ssel.value as SymmetryMode };
      app.view.invalidateOpts();
      app.view.requestRender();
    });
    srow.append(ssel);
    panel.append(srow);
    slider('Radial segments', app.opts.symmetry.segments, 2, 24, 1,
      v => app.opts.symmetry = { ...app.opts.symmetry, segments: clampSegments(v) });
    const mrow = el('label', 'opt-row check');
    const mcb = document.createElement('input');
    mcb.type = 'checkbox'; mcb.checked = app.opts.symmetry.mirror;
    mcb.addEventListener('change', () => {
      app.opts.symmetry = { ...app.opts.symmetry, mirror: mcb.checked };
      app.view.invalidateOpts(); app.view.requestRender();
    });
    mrow.append(mcb, el('span', 'panel-label', 'Mirror (mandala)'));
    panel.append(mrow);
    // --- brush texture ---
    const trow = el('div', 'opt-row');
    trow.append(el('span', 'panel-label', 'Texture'));
    const tsel = document.createElement('select');
    for (const id of TEXTURE_IDS) {
      const o = document.createElement('option');
      o.value = id; o.textContent = id;
      if (id === app.opts.texture) o.selected = true;
      tsel.append(o);
    }
    tsel.addEventListener('change', () => {
      app.opts.texture = tsel.value as TextureId;
      app.view.invalidateOpts(); app.view.requestRender();
    });
    trow.append(tsel);
    panel.append(trow);
    slider('Texture strength', app.opts.textureStrength, 0, 1, 0.01,
      v => app.opts.textureStrength = v, v => `${Math.round(v * 100)}%`);
    // --- pressure curve editor ---
    buildPressureCurveEditor(panel);
  }
  if (t === 'bucket') {
    slider('Tolerance', app.opts.tolerance, 0, 255, 1, v => app.opts.tolerance = v);
    const row = el('label', 'opt-row check');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = app.opts.contour;
    cb.addEventListener('change', () => app.opts.contour = cb.checked);
    row.append(cb, el('span', 'panel-label', 'Contiguous'));
    panel.append(row);
  }
  if (t === 'gradient') {
    const row = el('div', 'opt-row');
    row.append(el('span', 'panel-label', 'Mode'));
    const sel = document.createElement('select');
    for (const m of ['fg-bg', 'fg-transparent']) {
      const o = document.createElement('option'); o.value = m; o.textContent = m;
      if (m === app.opts.gradientMode) o.selected = true;
      sel.append(o);
    }
    sel.addEventListener('change', () => app.opts.gradientMode = sel.value as ViewOpts['gradientMode']);
    row.append(sel);
    panel.append(row);
  }
  if (t === 'line' || t === 'rect' || t === 'ellipse') {
    slider('Stroke', app.opts.size, 1, 200, 1, v => app.opts.size = v);
    const row = el('label', 'opt-row check');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = app.opts.fillShape;
    cb.addEventListener('change', () => app.opts.fillShape = cb.checked);
    row.append(cb, el('span', 'panel-label', 'Filled'));
    panel.append(row);
  }
  if (t === 'text') {
    slider('Font size', app.opts.fontSize, 6, 400, 1, v => app.opts.fontSize = v);
    const row = el('div', 'opt-row');
    row.append(el('span', 'panel-label', 'Font'));
    const sel = document.createElement('select');
    for (const f of ['sans-serif', 'serif', 'monospace', 'cursive', 'system-ui']) {
      const o = document.createElement('option'); o.value = f; o.textContent = f;
      if (f === app.opts.fontFamily) o.selected = true;
      sel.append(o);
    }
    sel.addEventListener('change', () => app.opts.fontFamily = sel.value);
    row.append(sel);
    panel.append(row);
  }
  // secondary color (for gradient fg->bg)
  const sec = el('div', 'opt-row');
  const secBtn = el('button', 'swatch');
  secBtn.style.background = rgbCss(app.opts.secondary);
  secBtn.addEventListener('click', () => {
    const inp = document.createElement('input');
    inp.type = 'color'; inp.value = hex(app.opts.secondary);
    inp.addEventListener('change', () => { app.opts.secondary = fromHex(inp.value); secBtn.style.background = rgbCss(app.opts.secondary); });
    inp.click();
  });
  sec.append(el('span', 'panel-label', 'Secondary'), secBtn);
  panel.append(sec);
}

// ---------------------------------------------------------------------------
// layers panel
export function refreshLayersPanel(): void {
  const list = $('#layer-list');
  if (!list) return;
  list.innerHTML = '';
  // visible rows in bottom→top order, honoring collapsed groups
  const rows: { l: Layer; depth: number }[] = [];
  for (const l of app.doc.layers) {
    if (l.parentId != null) {
      const parent = app.doc.layers.find(p => p.id === l.parentId);
      if (parent && !parent.expanded) continue;
      rows.push({ l, depth: 1 });
    } else {
      rows.push({ l, depth: 0 });
    }
  }
  for (const { l, depth } of [...rows].reverse()) {
    const row = el('div', 'layer-row');
    row.classList.toggle('active', l.id === app.doc.activeLayerId);
    if (depth) row.style.paddingLeft = '18px';
    const thumb = document.createElement('canvas');
    thumb.className = 'layer-thumb';
    thumb.width = 44; thumb.height = 34;
    const tctx = thumb.getContext('2d')!;
    tctx.fillStyle = '#26272e';
    tctx.fillRect(0, 0, thumb.width, thumb.height);
    const s = Math.min(thumb.width / app.doc.width, thumb.height / app.doc.height);
    if (l.isGroup) {
      tctx.font = '16px sans-serif';
      tctx.textAlign = 'center'; tctx.textBaseline = 'middle';
      tctx.fillStyle = '#c8c9d4';
      tctx.fillText('📁', thumb.width / 2, thumb.height / 2 + 1);
    } else {
      tctx.drawImage(l.canvas, (thumb.width - app.doc.width * s) / 2, (thumb.height - app.doc.height * s) / 2, app.doc.width * s, app.doc.height * s);
    }
    const name = el('span', 'layer-name', l.name);
    if (l.isGroup) name.textContent = `${l.expanded ? '▾' : '▸'} ${l.name}`;
    const eye = el('button', 'layer-eye', l.visible ? '👁' : '–');
    eye.addEventListener('click', e => {
      e.stopPropagation();
      const before = getLayerProps(l);
      l.visible = !l.visible;
      app.doc.setLayerProps(l, before, 'Toggle visibility');
      refreshLayersPanel();
      app.view.requestRender();
    });
    row.append(eye, thumb, name);
    if (l.maskCanvas) {
      const chip = el('span', 'layer-mask-chip', '▣');
      chip.title = 'has raster layer mask';
      row.append(chip);
    }
    row.addEventListener('click', () => {
      if (l.isGroup) l.expanded = !l.expanded;
      app.doc.activeLayerId = l.id;
      refreshLayersPanel();
      app.view.requestRender();
    });
    list.append(row);
  }
  const active = app.doc.activeLayer;
  const opSlider = $('#layer-opacity') as HTMLInputElement | null;
  if (opSlider) opSlider.value = String(active.opacity);
  const blendSel = $('#layer-blend') as HTMLSelectElement | null;
  if (blendSel) blendSel.value = active.blend;
  const lockBox = $('#layer-alphalock') as HTMLInputElement | null;
  if (lockBox) lockBox.checked = active.alphaLock;
  const clipBox = $('#layer-clip') as HTMLInputElement | null;
  if (clipBox) clipBox.checked = active.clipped;
  const maskEditBox = $('#layer-maskedit') as HTMLInputElement | null;
  if (maskEditBox) {
    maskEditBox.checked = app.opts.maskEdit;
    maskEditBox.disabled = active.isGroup;
  }
  $('#layer-name-label').textContent = active.name;
}

function buildLayersPanel(): void {
  const panel = $('#layers-panel');
  panel.innerHTML = '';
  panel.append(el('div', 'panel-title', 'Layers'));
  const list = el('div', 'layer-list');
  list.id = 'layer-list';
  panel.append(list);
  const props = el('div', 'layer-props');
  const nameRow = el('div', 'opt-row');
  nameRow.append(el('span', 'panel-label', 'Active'));
  const nameLabel = el('span', 'opt-value');
  nameLabel.id = 'layer-name-label';
  nameRow.append(nameLabel);
  const opRow = el('div', 'opt-row');
  opRow.append(el('span', 'panel-label', 'Opacity'));
  const op = document.createElement('input');
  op.type = 'range'; op.min = '0'; op.max = '1'; op.step = '0.01';
  op.id = 'layer-opacity';
  op.addEventListener('change', () => {
    const l = app.doc.activeLayer;
    const before = getLayerProps(l);
    l.opacity = Number(op.value);
    app.doc.setLayerProps(l, before, 'Layer opacity');
    app.view.requestRender();
  });
  opRow.append(op);
  const blendRow = el('div', 'opt-row');
  blendRow.append(el('span', 'panel-label', 'Blend'));
  const blend = document.createElement('select');
  blend.id = 'layer-blend';
  for (const m of BLEND_MODES) {
    const o = document.createElement('option');
    o.value = m; o.textContent = m;
    blend.append(o);
  }
  blend.addEventListener('change', () => {
    const l = app.doc.activeLayer;
    const before = getLayerProps(l);
    l.blend = blend.value as typeof l.blend;
    app.doc.setLayerProps(l, before, 'Layer blend');
    app.view.requestRender();
  });
  blendRow.append(blend);
  const lockRow = el('div', 'opt-row');
  lockRow.append(el('span', 'panel-label', 'Alpha lock'));
  const lock = document.createElement('input');
  lock.type = 'checkbox';
  lock.id = 'layer-alphalock';
  lock.title = 'Paint only on existing pixels (透明ピクセル保護)';
  lock.addEventListener('change', () => {
    const l = app.doc.activeLayer;
    const before = getLayerProps(l);
    l.alphaLock = lock.checked;
    app.doc.setLayerProps(l, before, l.alphaLock ? 'Enable alpha lock' : 'Disable alpha lock');
    app.view.requestRender();
  });
  lockRow.append(lock);
  const clipRow = el('div', 'opt-row');
  clipRow.append(el('span', 'panel-label', 'Clip to below'));
  const clip = document.createElement('input');
  clip.type = 'checkbox';
  clip.id = 'layer-clip';
  clip.title = 'クリッピングマスク: draw this layer only where the layer below is opaque';
  clip.addEventListener('change', () => {
    const l = app.doc.activeLayer;
    const before = getLayerProps(l);
    l.clipped = clip.checked;
    app.doc.setLayerProps(l, before, l.clipped ? 'Enable clipping mask' : 'Disable clipping mask');
    app.view.requestRender();
  });
  clipRow.append(clip);
  const maskRow = el('div', 'opt-row');
  maskRow.append(el('span', 'panel-label', 'Layer mask'));
  const maskEdit = document.createElement('input');
  maskEdit.type = 'checkbox';
  maskEdit.id = 'layer-maskedit';
  maskEdit.title = 'マスク編集: 淡い色=表示, 暗い色=隠す, 消しゴム=隠す';
  maskEdit.addEventListener('change', () => { app.opts.maskEdit = maskEdit.checked; });
  maskRow.append(maskEdit,
    mini('＋▣', 'Add layer mask', () => { app.doc.addLayerMask(app.doc.activeLayer); refreshLayersPanel(); app.view.requestRender(); }),
    mini('▣✓', 'Apply mask (bake into pixels)', () => { app.doc.removeLayerMask(app.doc.activeLayer, true); refreshLayersPanel(); app.view.requestRender(); }),
    mini('▣✕', 'Discard mask', () => { app.doc.removeLayerMask(app.doc.activeLayer, false); refreshLayersPanel(); app.view.requestRender(); }),
  );
  props.append(nameRow, opRow, blendRow, lockRow, clipRow, maskRow);
  panel.append(props);
  const actions = el('div', 'layer-actions');
  actions.append(
    mini('+', 'Add layer', () => { app.doc.createLayer(`Layer ${app.doc.layers.length + 1}`); }),
    mini('📁+', 'New group (folder)', () => { app.doc.createGroup(`Group ${app.doc.layers.filter(x => x.isGroup).length + 1}`); }),
    mini('→📁', 'Move active layer into the nearest group below', () => {
      const a = app.doc.activeLayer;
      const idx = app.doc.layers.indexOf(a);
      for (let i = idx - 1; i >= 0; i--) {
        if (app.doc.layers[i].isGroup) { app.doc.setLayerParent(a, app.doc.layers[i]); return; }
      }
    }),
    mini('←📁', 'Move active layer out of its group', () => app.doc.setLayerParent(app.doc.activeLayer, null)),
    mini('⧉', 'Duplicate', () => app.doc.duplicateLayer(app.doc.activeLayer)),
    mini('⇧', 'Move up', () => app.doc.moveLayer(app.doc.activeLayer, 1)),
    mini('⇩', 'Move down', () => app.doc.moveLayer(app.doc.activeLayer, -1)),
    mini('⤓', 'Merge down', () => app.doc.mergeDown(app.doc.activeLayer)),
    mini('🗑', 'Delete', () => app.doc.removeLayer(app.doc.activeLayer)),
  );
  panel.append(actions);
}

// draggable pen-pressure response curve (筆圧カーブ): 5 handles at
// input 0 / 0.25 / 0.5 / 0.75 / 1, vertical drag only
function buildPressureCurveEditor(panel: HTMLElement): void {
  const row = el('div', 'opt-row');
  row.append(el('span', 'panel-label', 'Pressure curve'));
  const cv = document.createElement('canvas');
  cv.className = 'curve-canvas';
  cv.width = 132; cv.height = 88;
  row.append(cv);
  panel.append(row);
  const presets = el('div', 'opt-row');
  for (const [label, curve] of [
    ['Linear', DEFAULT_PRESSURE_CURVE], ['Soft', gammaCurve(0.5)], ['Hard', gammaCurve(2.2)],
  ] as [string, PressureCurve][]) {
    const b = el('button', 'mini-btn', label);
    b.addEventListener('click', () => {
      app.opts.pressureCurve = sanitizeCurve(curve.points);
      draw();
      app.view.invalidateOpts();
    });
    presets.append(b);
  }
  panel.append(presets);

  const IN = [0, 0.25, 0.5, 0.75, 1];
  let dragging = -1;
  const px = (xin: number) => xin * cv.width;
  const py = (out: number) => (1 - out) * cv.height;

  const draw = (): void => {
    const g = cv.getContext('2d')!;
    g.fillStyle = '#191a20';
    g.fillRect(0, 0, cv.width, cv.height);
    g.strokeStyle = '#2c2d36';
    g.lineWidth = 1;
    g.beginPath();
    for (const t of IN) {
      g.moveTo(px(t), 0); g.lineTo(px(t), cv.height);
      g.moveTo(0, py(t)); g.lineTo(cv.width, py(t));
    }
    g.stroke();
    const curve = app.opts.pressureCurve;
    g.strokeStyle = '#5ab7ff';
    g.lineWidth = 2;
    g.beginPath();
    for (let i = 0; i <= 44; i++) {
      const x = i / 44;
      const y = evalPressureCurve(x, curve);
      if (i === 0) g.moveTo(px(x), py(y)); else g.lineTo(px(x), py(y));
    }
    g.stroke();
    for (let i = 0; i < IN.length; i++) {
      const y = evalPressureCurve(IN[i], curve);
      g.beginPath();
      g.arc(px(IN[i]), py(y), i === dragging ? 6 : 4.5, 0, Math.PI * 2);
      g.fillStyle = i === dragging ? '#ffd27a' : '#5ab7ff';
      g.fill();
    }
  };

  cv.addEventListener('pointerdown', e => {
    const rect = cv.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / rect.width;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < IN.length; i++) {
      const d = Math.abs(fx - IN[i]);
      if (d < bestD) { bestD = d; best = i; }
    }
    dragging = best;
    draw();
    const move = (ev: PointerEvent) => {
      if (dragging < 0) return;
      const r = cv.getBoundingClientRect();
      const fy = (ev.clientY - r.top) / r.height;
      const out = Math.max(0, Math.min(1, 1 - fy));
      const pts = IN.map((xin, i) => ({ in: xin, out: i === dragging ? out : evalPressureCurve(xin, app.opts.pressureCurve) }));
      app.opts.pressureCurve = sanitizeCurve(pts);
      draw();
      app.view.invalidateOpts();
    };
    const up = () => {
      dragging = -1;
      draw();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  draw();
}

function mini(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'mini-btn';
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

// ---------------------------------------------------------------------------
// history panel
function refreshHistory(): void {
  const list = $('#history-list');
  if (!list) return;
  list.innerHTML = '';
  for (const h of app.doc.historyList()) {
    const row = el('div', 'history-row');
    row.append(el('span', '', h.name));
    row.addEventListener('click', () => { app.doc.travelTo(h.id); refreshHistory(); refreshLayersPanel(); app.view.requestRender(); });
    list.append(row);
  }
}

function buildHistoryPanel(): void {
  const panel = $('#history-panel');
  panel.innerHTML = '';
  panel.append(el('div', 'panel-title', 'History'));
  const list = el('div', 'history-list');
  list.id = 'history-list';
  panel.append(list);
}

// ---------------------------------------------------------------------------
// navigator
function refreshNavigator(): void {
  const nav = $('#navigator-canvas') as HTMLCanvasElement | null;
  if (!nav) return;
  nav.width = 200;
  nav.height = Math.max(30, Math.round(200 * (app.doc.height / app.doc.width)));
  const ctx = nav.getContext('2d')!;
  ctx.fillStyle = '#1c1d24';
  ctx.fillRect(0, 0, nav.width, nav.height);
  app.doc.composite(ctx);
  ctx.save();
  ctx.strokeStyle = '#6ea8ff';
  const vw = (app.view.container.clientWidth || 800) / app.view.zoom;
  const vh = (app.view.container.clientHeight || 600) / app.view.zoom;
  ctx.lineWidth = 1;
  ctx.strokeRect(0, 0, nav.width, nav.height);
  void vw; void vh;
  ctx.restore();
}

function buildNavigator(): void {
  const panel = $('#navigator-panel');
  panel.innerHTML = '';
  panel.append(el('div', 'panel-title', 'Navigator'));
  const nav = document.createElement('canvas');
  nav.id = 'navigator-canvas';
  nav.addEventListener('click', () => app.view.fitView());
  panel.append(nav);
  const zoomRow = el('div', 'opt-row');
  const zin = mini('+', 'Zoom in', () => { app.view.zoom = Math.min(32, app.view.zoom * 1.2); app.view.updateTransform(); $('#status-zoom').textContent = `${Math.round(app.view.zoom * 100)}%`; });
  const zout = mini('−', 'Zoom out', () => { app.view.zoom = Math.max(0.02, app.view.zoom / 1.2); app.view.updateTransform(); $('#status-zoom').textContent = `${Math.round(app.view.zoom * 100)}%`; });
  const fit = mini('⛶', 'Fit', () => app.view.fitView());
  zoomRow.append(zout, zin, fit, el('span', 'panel-label', 'Fit'));
  panel.append(zoomRow);
}

// ---------------------------------------------------------------------------
// filters / image menu
function buildFiltersMenu(): void {
  const panel = $('#filters-panel');
  panel.innerHTML = '';
  panel.append(el('div', 'panel-title', 'Filters & Image'));
  const grid = el('div', 'filter-grid');
  const filters: [string, (img: Img) => Img][] = [
    ['Blur 4', img => gaussianBlur(img, 4)],
    ['Blur 12', img => gaussianBlur(img, 12)],
    ['Sharpen', img => sharpen(img, 0.6)],
    ['Invert', img => invert(img)],
    ['Grayscale', img => grayscale(img)],
    ['Sepia', img => sepia(img)],
    ['Posterize', img => posterize(img, 5)],
    ['Pixelate', img => pixelate(img, 8)],
    ['Vignette', img => vignette(img, 0.55)],
    ['Threshold', img => threshold(img, 128)],
    ['Noise', img => noise(img, 0.18)],
  ];
  for (const [label, fn] of filters) {
    const b = el('button', 'filter-btn', label);
    b.addEventListener('click', () => applyFilter(fn, label));
    grid.append(b);
  }
  panel.append(grid);
  const adjRow = el('div', 'filter-grid');
  const b1 = el('button', 'filter-btn', 'Bright/Contrast…');
  b1.addEventListener('click', () => adjustDialog('Brightness / Contrast',
    [{ label: 'Brightness', min: -1, max: 1, step: 0.01, value: 0 },
     { label: 'Contrast', min: -1, max: 1, step: 0.01, value: 0 }],
    (img, p) => brightnessContrast(img, p[0], p[1])));
  const b2 = el('button', 'filter-btn', 'Hue / Sat…');
  b2.addEventListener('click', () => adjustDialog('Hue / Saturation',
    [{ label: 'Hue', min: -180, max: 180, step: 1, value: 0 },
     { label: 'Saturation', min: 0, max: 3, step: 0.01, value: 1 },
     { label: 'Lightness', min: 0, max: 3, step: 0.01, value: 1 }],
    (img, p) => hueSaturation(img, p[0], p[1], p[2])));
  adjRow.append(b1, b2);
  panel.append(adjRow);
  const imgRow = el('div', 'filter-grid');
  const r1 = el('button', 'filter-btn', 'Flip H');
  r1.addEventListener('click', () => transformLayer(img => flipImg(img, true), 'Flip horizontal'));
  const r2 = el('button', 'filter-btn', 'Flip V');
  r2.addEventListener('click', () => transformLayer(img => flipImg(img, false), 'Flip vertical'));
  const r3 = el('button', 'filter-btn', 'Rotate 90°');
  r3.addEventListener('click', () => {
    const doc = app.doc;
    const snaps = doc.layers.map(l => ({ layer: l, img: rotate90({ data: l.ctx.getImageData(0, 0, doc.width, doc.height), width: doc.width, height: doc.height }, 1) }));
    const newW = doc.height, newH = doc.width;
    doc.width = newW; doc.height = newH;
    for (const s of snaps) {
      s.layer.canvas.width = newW; s.layer.canvas.height = newH;
      s.layer.ctx.putImageData(s.img as unknown as ImageData, 0, 0);
    }
    app.view.resizeBacking();
    app.view.fitView();
    refreshNavigator();
    refreshLayersPanel();
  });
  const r4 = el('button', 'filter-btn', 'Canvas size…');
  r4.addEventListener('click', () => resizeDialog());
  const r5 = el('button', 'filter-btn', 'Scale image…');
  r5.addEventListener('click', () => scaleDialog());
  imgRow.append(r1, r2, r3, r4, r5);
  panel.append(imgRow);
}

function applyFilter(fn: (img: Img) => Img, label: string): void {
  const layer = app.doc.activeLayer;
  const doc = app.doc;
  const before = doc.captureRegion(layer, [0, 0, doc.width, doc.height]);
  const img: Img = { data: layer.ctx.getImageData(0, 0, doc.width, doc.height).data, width: doc.width, height: doc.height };
  const out = fn(img);
  layer.ctx.save();
  app.view.applySelectionClip(layer.ctx);
  layer.ctx.putImageData(out as unknown as ImageData, 0, 0);
  layer.ctx.restore();
  doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after: doc.captureRegion(layer, [0, 0, doc.width, doc.height]), name: label });
  app.view.requestRender();
  scheduleAutosave();
}

/** live-preview dialog for parameterized filters */
function adjustDialog(title: string, params: { label: string; min: number; max: number; step: number; value: number }[], apply: (img: Img, p: number[]) => Img): void {
  const layer = app.doc.activeLayer;
  const doc = app.doc;
  const beforeData = layer.ctx.getImageData(0, 0, doc.width, doc.height);
  const before: Img = { data: beforeData.data, width: doc.width, height: doc.height };
  const values = params.map(p => p.value);
  const modal = openModal(title);
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    const row = el('div', 'opt-row');
    row.append(el('span', 'panel-label', p.label));
    const inp = document.createElement('input');
    inp.type = 'range';
    inp.min = String(p.min); inp.max = String(p.max); inp.step = String(p.step);
    inp.value = String(p.value);
    const out = el('span', 'opt-value', String(p.value));
    inp.addEventListener('input', () => {
      values[i] = Number(inp.value);
      out.textContent = inp.value;
      // live preview: restore then apply within selection
      layer.ctx.putImageData(beforeData, 0, 0);
      const out2 = apply(before, values);
      layer.ctx.save();
      app.view.applySelectionClip(layer.ctx);
      layer.ctx.putImageData(out2 as unknown as ImageData, 0, 0);
      layer.ctx.restore();
      app.view.requestRender();
    });
    row.append(inp, out);
    modal.body.append(row);
  }
  modal.footer.append(
    buttonEl('Cancel', 'btn', () => {
      layer.ctx.putImageData(beforeData, 0, 0);
      app.view.requestRender();
      modal.close();
    }),
    buttonEl('Apply', 'btn primary', () => {
      const after = doc.captureRegion(layer, [0, 0, doc.width, doc.height]);
      doc.pushUndo({ kind: 'stroke', layerId: layer.id, before: { rect: [0, 0, doc.width, doc.height], data: beforeData }, after, name: title });
      modal.close();
      scheduleAutosave();
    }),
  );
}

function transformLayer(fn: (img: Img) => Img, label: string): void { applyFilter(fn, label); }

function resizeDialog(): void {
  const doc = app.doc;
  const modal = openModal('Canvas size');
  const wRow = el('div', 'opt-row');
  const wIn = numberInput(doc.width, 16, 8192);
  const hRow = el('div', 'opt-row');
  const hIn = numberInput(doc.height, 16, 8192);
  wRow.append(el('span', 'panel-label', 'Width'), wIn);
  hRow.append(el('span', 'panel-label', 'Height'), hIn);
  const anchor = el('div', 'opt-row');
  anchor.append(el('span', 'panel-label', 'Content: top-left, canvas expands right/down'));
  modal.body.append(wRow, hRow, anchor);
  modal.footer.append(buttonEl('Cancel', 'btn', modal.close), buttonEl('Resize', 'btn primary', () => {
    doc.resizeCanvas(Math.round(Number(wIn.value)), Math.round(Number(hIn.value)));
    app.view.resizeBacking();
    app.view.fitView();
    refreshNavigator();
    refreshLayersPanel();
    refreshHistory();
    modal.close();
  }));
}

function scaleDialog(): void {
  const doc = app.doc;
  const modal = openModal('Scale image');
  const wIn = numberInput(doc.width, 16, 8192);
  const hIn = numberInput(doc.height, 16, 8192);
  const keep = document.createElement('input');
  keep.type = 'checkbox'; keep.checked = true;
  const keepRow = el('label', 'opt-row check');
  keepRow.append(keep, el('span', 'panel-label', 'Keep aspect'));
  const ratio = doc.width / doc.height;
  wIn.addEventListener('input', () => { if (keep.checked) hIn.value = String(Math.round(Number(wIn.value) / ratio)); });
  hIn.addEventListener('input', () => { if (keep.checked) wIn.value = String(Math.round(Number(hIn.value) * ratio)); });
  const wRow = el('div', 'opt-row');
  wRow.append(el('span', 'panel-label', 'Width'), wIn);
  const hRow = el('div', 'opt-row');
  hRow.append(el('span', 'panel-label', 'Height'), hIn);
  modal.body.append(wRow, hRow, keepRow);
  modal.footer.append(buttonEl('Cancel', 'btn', modal.close), buttonEl('Scale', 'btn primary', () => {
    const nw = Math.round(Number(wIn.value)), nh = Math.round(Number(hIn.value));
    for (const l of doc.layers) {
      const src = { data: l.ctx.getImageData(0, 0, doc.width, doc.height), width: doc.width, height: doc.height };
      const out = resizeBilinear(src as unknown as Img, nw, nh);
      l.canvas.width = nw; l.canvas.height = nh;
      l.ctx.putImageData(out as unknown as ImageData, 0, 0);
    }
    doc.width = nw; doc.height = nh;
    app.view.resizeBacking();
    app.view.fitView();
    refreshNavigator();
    modal.close();
  }));
}

function numberInput(value: number, min: number, max: number): HTMLInputElement {
  const i = document.createElement('input');
  i.type = 'number';
  i.value = String(value);
  i.min = String(min); i.max = String(max);
  return i;
}

// ---------------------------------------------------------------------------
// modal helper
function openModal(title: string): { body: HTMLElement; footer: HTMLElement; close: () => void } {
  let backdrop = document.querySelector('.modal-backdrop') as HTMLElement | null;
  if (backdrop) backdrop.remove();
  backdrop = el('div', 'modal-backdrop');
  const modal = el('div', 'modal');
  const head = el('div', 'modal-title', title);
  const body = el('div', 'modal-body');
  const footer = el('div', 'modal-footer');
  modal.append(head, body, footer);
  backdrop.append(modal);
  document.body.append(backdrop);
  const close = () => backdrop!.remove();
  backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });
  return { body, footer, close };
}

function buttonEl(label: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

// ---------------------------------------------------------------------------
// new canvas dialog
function newCanvasDialog(): void {
  const modal = openModal('New canvas');
  const presets: [string, number, number][] = [
    ['HD 1920×1080', 1920, 1080], ['Square 2048', 2048, 2048], ['A4 300dpi', 2480, 3508],
    ['Postcard 1600×1200', 1600, 1200], ['Icon 512', 512, 512], ['Custom', 1280, 800],
  ];
  const row = el('div', 'opt-row');
  row.append(el('span', 'panel-label', 'Preset'));
  const sel = document.createElement('select');
  const wIn = numberInput(1280, 16, 8192);
  const hIn = numberInput(800, 16, 8192);
  for (const [label, w, h] of presets) {
    const o = document.createElement('option');
    o.value = `${w}x${h}`; o.textContent = label;
    sel.append(o);
  }
  sel.addEventListener('change', () => {
    const [w, h] = sel.value.split('x').map(Number);
    wIn.value = String(w); hIn.value = String(h);
  });
  row.append(sel);
  const wRow = el('div', 'opt-row');
  wRow.append(el('span', 'panel-label', 'Width'), wIn);
  const hRow = el('div', 'opt-row');
  hRow.append(el('span', 'panel-label', 'Height'), hIn);
  const bgRow = el('div', 'opt-row');
  bgRow.append(el('span', 'panel-label', 'Background'));
  const bgSel = document.createElement('select');
  for (const b of ['transparent', 'white', 'black', 'custom']) {
    const o = document.createElement('option');
    o.value = b; o.textContent = b;
    bgSel.append(o);
  }
  const bgCustom = el('input') as HTMLInputElement;
  bgCustom.type = 'color';
  bgCustom.value = '#ffffff';
  bgCustom.style.display = 'none';
  bgSel.addEventListener('change', () => bgCustom.style.display = bgSel.value === 'custom' ? '' : 'none');
  bgRow.append(bgSel, bgCustom);
  modal.body.append(row, wRow, hRow, bgRow);
  modal.footer.append(buttonEl('Cancel', 'btn', modal.close), buttonEl('Create', 'btn primary', () => {
    const w = Math.round(Number(wIn.value)), h = Math.round(Number(hIn.value));
    const bg = bgSel.value === 'transparent' ? 'transparent' : bgSel.value === 'custom' ? bgCustom.value : bgSel.value;
    switchDocument(new Document(w, h, bg as string | 'transparent'));
    modal.close();
  }));
}

export function switchDocument(doc: Document): void {
  app.doc = doc;
  app.view.setDocument(doc);
  doc.onChange = () => { refreshLayersPanel(); refreshNavigator(); };
  refreshLayersPanel();
  refreshNavigator();
  refreshHistory();
  $('#status-size').textContent = `${doc.width}×${doc.height}`;
}

// ---------------------------------------------------------------------------
// file ops
export async function openImage(): Promise<void> {
  const path = window.comfyApp ? await window.comfyApp.pickOpen({
    title: 'Open image',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  }) : null;
  if (!path) return;
  const b64 = await window.comfyApp!.readFile(path);
  await loadUrlToDoc(dataUrlFromB64(b64, path));
}

function dataUrlFromB64(b64: string, path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? 'png';
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
  return `data:${mime};base64,${b64}`;
}

export async function loadUrlToDoc(dataUrl: string): Promise<void> {
  const img = new Image();
  await new Promise<void>((res, rej) => {
    img.onload = () => res();
    img.onerror = () => rej(new Error('image decode failed'));
    img.src = dataUrl;
  });
  const pristine = app.doc.layers.length === 1 && isBlank(app.doc.layers[0]);
  if (pristine) {
    const doc = new Document(img.naturalWidth, img.naturalHeight, 'transparent');
    doc.layers[0].ctx.drawImage(img, 0, 0);
    doc.layers[0].name = 'Image';
    switchDocument(doc);
  } else {
    const doc = app.doc;
    const layer = doc.createLayer('Image');
    const s = Math.min(1, doc.width / img.naturalWidth, doc.height / img.naturalHeight);
    layer.ctx.drawImage(img, (doc.width - img.naturalWidth * s) / 2, (doc.height - img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
    app.view.requestRender();
    refreshLayersPanel();
  }
  scheduleAutosave();
}

function isBlank(l: Layer): boolean {
  const d = l.ctx.getImageData(0, 0, l.width, l.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) return false;
  return true;
}

export async function saveProject(): Promise<void> {
  const json = app.doc.serialize();
  if (!window.comfyApp) { downloadDataUrl('data:application/json;base64,' + btoa(unescape(encodeURIComponent(json))), `${app.doc.name}.comfypaint.json`); return; }
  const path = await window.comfyApp.pickSave({
    title: 'Save project', defaultPath: `${app.doc.name}.comfypaint.json`,
    filters: [{ name: 'ComfyPaint project', extensions: ['comfypaint.json'] }],
  });
  if (!path) return;
  await window.comfyApp.writeFile(path, btoa(unescape(encodeURIComponent(json))));
  $('#status-msg').textContent = `project saved: ${path}`;
}

export async function openProject(): Promise<void> {
  const path = window.comfyApp ? await window.comfyApp.pickOpen({
    title: 'Open project', filters: [{ name: 'ComfyPaint project', extensions: ['comfypaint.json', 'json'] }],
  }) : null;
  if (!path) return;
  const json = await window.comfyApp!.readTextFile(path);
  switchDocument(await Document.loadProject(json));
}

function downloadDataUrl(dataUrl: string, name: string): void {
  const a = document.createElement('a');
  a.href = dataUrl; a.download = name;
  a.click();
}

export async function exportPng(): Promise<void> {
  const flat = app.doc.flatten();
  const dataUrl = flat.toDataURL('image/png');
  const b64 = dataUrl.split(',')[1];
  if (!window.comfyApp) { downloadDataUrl(dataUrl, `${app.doc.name}.png`); return; }
  const path = await window.comfyApp.pickSave({
    title: 'Export PNG', defaultPath: `${app.doc.name}.png`,
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  if (!path) return;
  await window.comfyApp.writeFile(path, b64);
  $('#status-msg').textContent = `exported: ${path}`;
}

export async function exportPsd(): Promise<void> {
  // gather per-layer RGBA (bottom → top as stored). Group shells carry no
  // pixels — their visibility/opacity are folded into member layers and the
  // folder name prefixes each member (real folder records are not emitted).
  const groupOf = (l: Layer): Layer | null =>
    l.parentId == null ? null : (app.doc.layers.find(g => g.isGroup && g.id === l.parentId) ?? null);
  const layers = [];
  for (const l of app.doc.layers) {
    if (l.isGroup) continue;
    const g = groupOf(l);
    const d = l.ctx.getImageData(0, 0, app.doc.width, app.doc.height);
    const entry: Record<string, unknown> = {
      name: g ? `${g.name} / ${l.name}` : l.name,
      rgba: new Uint8Array(d.data),
      opacity: Math.max(0, Math.min(1, l.opacity * (g ? g.opacity : 1))),
      blend: l.blend,
      visible: l.visible && (g ? g.visible : true),
      clipped: l.clipped,
    };
    if (l.maskCanvas) {
      entry.mask = maskPlaneFromRgba(l.maskContext().getImageData(0, 0, app.doc.width, app.doc.height).data);
    }
    layers.push(entry);
  }
  const bytes = encodePsd({ width: app.doc.width, height: app.doc.height, layers });
  let b64 = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) b64 += btoa(String.fromCharCode(...bytes.subarray(i, i + chunk)));
  const name = `${app.doc.name}.psd`;
  if (!window.comfyApp) {
    const a = document.createElement('a');
    a.href = `data:image/vnd.adobe.photoshop;base64,${b64}`;
    a.download = name;
    a.click();
    return;
  }
  const path = await window.comfyApp.pickSave({
    title: 'Export PSD', defaultPath: name,
    filters: [{ name: 'Photoshop (PSD)', extensions: ['psd'] }],
  });
  if (!path) return;
  await window.comfyApp.writeFile(path, b64);
  $('#status-msg').textContent = `exported PSD: ${path}`;
}

/** Import a layered PSD back into the studio (layers, opacity, blend, clip
 *  flags; raster masks attach as live, editable layer masks). */
export async function importPsd(): Promise<void> {
  const path = window.comfyApp ? await window.comfyApp.pickOpen({
    title: 'Import PSD', filters: [{ name: 'Photoshop (PSD)', extensions: ['psd'] }],
  }) : null;
  if (!path) return;
  const b64 = await window.comfyApp!.readFile(path);
  const bytes = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
  let result: ReturnType<typeof decodePsd>;
  try {
    result = decodePsd(bytes);
  } catch (err) {
    $('#status-msg').textContent = `PSD import failed: ${(err as Error).message}`;
    return;
  }
  const doc = new Document(result.width, result.height, 'transparent');
  const built: Layer[] = [];
  for (const pl of result.layers) {
    const blend = (BLEND_MODES as string[]).includes(pl.blend) ? pl.blend as BlendMode : 'normal';
    const l = new Layer(result.width, result.height, pl.name, pl.visible, Math.max(0, Math.min(1, pl.opacity)), blend);
    l.ctx.putImageData(new ImageData(pl.rgba, result.width, result.height), 0, 0);
    l.clipped = pl.clipped;
    l.id = nextLayerId();
    // raster layer masks attach as live, editable layer masks (non-destructive)
    if (pl.mask && pl.mask.length === result.width * result.height) {
      l.ensureMask();
      l.maskContext().putImageData(new ImageData(rgbaFromMaskPlane(pl.mask), result.width, result.height), 0, 0);
    }
    built.push(l);
  }
  doc.layers = built;
  doc.name = (path.split(/[\\/]/).pop() ?? 'Imported').replace(/\.psd$/i, '') || 'Imported';
  doc.activeLayerId = built[built.length - 1]?.id ?? doc.activeLayerId;
  doc.undoStack = []; doc.redoStack = [];
  const note = result.warnings.length ? ` (${result.warnings.length} note${result.warnings.length === 1 ? '' : 's'})` : '';
  $('#status-msg').textContent = `imported PSD: ${path}${note}`;
  switchDocument(doc);
}

// ---------------------------------------------------------------------------
// status bar
function buildStatusBar(): void {
  $('#status-size').textContent = `${app.doc.width}×${app.doc.height}`;
  $('#status-zoom').textContent = `${Math.round(app.view.zoom * 100)}%`;
  $('#status-api').textContent = `API :${app.appInfo?.apiPort ?? '—'}`;
}

// ---------------------------------------------------------------------------
// assistant (local LLM chat)
let llmProviders: { id: string; kind: string; baseUrl: string; models: string[]; source: string }[] = [];

function buildAssistant(): void {
  const drawer = $('#assistant');
  drawer.innerHTML = '';
  const head = el('div', 'assistant-head');
  head.append(el('span', 'panel-title', 'AI Assistant (local LLM)'));
  const close = el('button', 'mini-btn', '×');
  close.addEventListener('click', () => toggleAssistant());
  head.append(close);
  const status = el('div', 'assistant-status');
  status.id = 'assistant-status';
  const msgs = el('div', 'assistant-msgs');
  msgs.id = 'assistant-msgs';
  const inputRow = el('div', 'assistant-input');
  const input = document.createElement('textarea');
  input.id = 'assistant-input';
  input.placeholder = 'Ask the local LLM… (Enter to send, Shift+Enter newline)';
  const send = el('button', 'btn primary', 'Send');
  send.addEventListener('click', () => void sendAssistant(input));
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendAssistant(input); }
  });
  const quick = el('div', 'assistant-quick');
  for (const q of ['Suggest a color palette', 'Composition ideas', 'Layer naming']) {
    const b = el('button', 'chip', q);
    b.addEventListener('click', () => { input.value = q; void sendAssistant(input); });
    quick.append(b);
  }
  inputRow.append(input, send);
  drawer.append(head, status, quick, msgs, inputRow);
  void refreshLlmStatus();
}

export async function refreshLlmStatus(): Promise<void> {
  const status = $('#assistant-status');
  if (!status) return;
  try {
    const res = await fetch(`${app.apiBase}/llm/providers`);
    const j = await res.json() as { providers: typeof llmProviders };
    llmProviders = j.providers;
    if (!llmProviders.length) {
      status.innerHTML = 'No local LLM detected. Start <b>Ollama</b>, <b>LM Studio</b> or <b>llama-server</b>, or add an endpoint in Settings.';
      const settingsBtn = el('button', 'chip', '⚙ LLM settings');
      settingsBtn.addEventListener('click', () => llmSettingsDialog());
      status.append(document.createElement('br'), settingsBtn);
    } else {
      status.innerHTML = llmProviders.map(p => `<span class="ok">●</span> ${p.id} — ${p.models[0] ?? 'no model loaded'}`).join('<br>');
    }
  } catch {
    status.textContent = 'API server unreachable.';
  }
}

const chatHistory: { role: 'user' | 'assistant'; content: string }[] = [];

async function sendAssistant(input: HTMLTextAreaElement): Promise<void> {
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  const msgs = $('#assistant-msgs');
  msgs.append(el('div', 'msg user', text));
  chatHistory.push({ role: 'user', content: text });
  const pending = el('div', 'msg assistant pending', '…');
  msgs.append(pending);
  msgs.scrollTop = msgs.scrollHeight;
  try {
    const res = await fetch(`${app.apiBase}/llm/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: chatHistory, max_tokens: 512, temperature: 0.8 }),
    });
    const j = await res.json() as { text?: string; error?: string };
    pending.classList.remove('pending');
    pending.textContent = j.text ?? j.error ?? '(empty response)';
    chatHistory.push({ role: 'assistant', content: j.text ?? '' });
    msgs.scrollTop = msgs.scrollHeight;
  } catch (err) {
    pending.classList.remove('pending');
    pending.textContent = `request failed: ${(err as Error).message}`;
  }
}

function llmSettingsDialog(): void {
  const modal = openModal('Local LLM settings');
  const info = el('div', 'modal-info');
  info.textContent = 'ComfyPaint talks to any local OpenAI-compatible server or Ollama. Detected providers are listed below.';
  modal.body.append(info);
  const list = el('div', 'llm-provider-list');
  for (const p of llmProviders) {
    const row = el('div', 'opt-row');
    row.append(el('span', '', `${p.id} (${p.source}) — ${p.models.join(', ') || 'no models'}`));
    list.append(row);
  }
  modal.body.append(list);
  const urlRow = el('div', 'opt-row');
  const urlIn = document.createElement('input');
  urlIn.type = 'text';
  urlIn.placeholder = 'http://127.0.0.1:11434 (ollama) or http://127.0.0.1:1234/v1';
  urlRow.append(el('span', 'panel-label', 'Add endpoint'), urlIn);
  modal.body.append(urlRow);
  const bundledRow = el('div', 'opt-row');
  const bundledBtn = el('button', 'btn', 'Launch bundled llama-server…');
  bundledBtn.addEventListener('click', async () => {
    try {
      const res = await fetch(`${app.apiBase}/llm/bundled/find`);
      const j = await res.json() as { server: string | null; models: string[]; running: { running: boolean; port?: number } };
      if (j.running.running) { info.textContent = `bundled llama-server already running on port ${j.running.port}`; return; }
      if (!j.server) { info.textContent = 'llama-server.exe not found on this machine.'; return; }
      info.textContent = `llama-server: ${j.server}\nmodels: ${j.models.length ? j.models.join(', ') : 'none found'}`;
      const pick = document.createElement('select');
      for (const m of j.models) {
        const o = document.createElement('option'); o.value = m; o.textContent = m.split(/[\\/]/).pop();
        pick.append(o);
      }
      modal.body.append(pick);
      const go = el('button', 'btn primary', 'Start server');
      go.addEventListener('click', async () => {
        try {
          const r2 = await fetch(`${app.apiBase}/llm/bundled/launch`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: pick.value }),
          });
          const j2 = await r2.json() as { provider?: unknown; error?: string };
          info.textContent = j2.error ?? `launched: ${JSON.stringify(j2.provider)}`;
          void refreshLlmStatus();
        } catch (err) { info.textContent = `launch failed: ${(err as Error).message}`; }
      });
      modal.body.append(go);
    } catch (err) {
      info.textContent = `lookup failed: ${(err as Error).message}`;
    }
  });
  bundledRow.append(bundledBtn);
  modal.body.append(bundledRow);
  modal.footer.append(
    buttonEl('Detect now', 'btn', async () => {
      const res = await fetch(`${app.apiBase}/llm/detect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ providers: urlIn.value.trim() ? [{ id: `manual@${urlIn.value}`, kind: /11434/.test(urlIn.value) ? 'ollama' : 'openai-compat', baseUrl: urlIn.value.replace(/\/$/, ''), source: 'manual' }] : [] }) });
      const j = await res.json() as { providers: typeof llmProviders };
      llmProviders = j.providers;
      list.innerHTML = '';
      for (const p of llmProviders) {
        const row = el('div', 'opt-row');
        row.append(el('span', '', `${p.id} (${p.source}) — ${p.models.join(', ') || 'no models'}`));
        list.append(row);
      }
      void refreshLlmStatus();
    }),
    buttonEl('Close', 'btn primary', modal.close),
  );
}

// ---------------------------------------------------------------------------
// assistant + node graph toggles
export function toggleAssistant(): void {
  $('#assistant').classList.toggle('open');
  void refreshLlmStatus();
}

export function toggleNodeGraph(): void {
  const overlay = $('#nodegraph');
  overlay.classList.toggle('open');
  if (overlay.classList.contains('open')) {
    // lazy init
    const w = window as unknown as { __nodeGraphInited?: boolean; initNodeGraph?: () => void };
    if (!w.__nodeGraphInited && w.initNodeGraph) { w.__nodeGraphInited = true; w.initNodeGraph(); }
  }
}

function buildNodeGraphButton(): void { /* topbar button already wired */ }

// ---------------------------------------------------------------------------
// menu wiring
function wireMenuActions(): void {
  window.comfyApp?.onMenuAction(a => {
    switch (a) {
      case 'new': newCanvasDialog(); break;
      case 'open': void openImage(); break;
      case 'open-project': void openProject(); break;
      case 'save-project': void saveProject(); break;
      case 'export-png': void exportPng(); break;
      case 'export-psd': void exportPsd(); break;
      case 'import-psd': void importPsd(); break;
      case 'undo': app.doc.undo(); refreshHistory(); refreshLayersPanel(); break;
      case 'redo': app.doc.redo(); refreshHistory(); refreshLayersPanel(); break;
      case 'toggle-graph': toggleNodeGraph(); break;
      case 'about': void openAbout(); break;
    }
  });
}

async function openAbout(): Promise<void> {
  const modal = openModal('About ComfyPaint');
  modal.body.innerHTML = `<b>ComfyPaint Studio v${app.appInfo?.version ?? '1.0.0'}</b><br>
  Full painting studio — layers, blend modes, pressure brushes, selections, filters —<br>
  with a ComfyUI-compatible node graph API on port ${app.appInfo?.apiPort ?? '?'} and a local-LLM assistant.<br>
  API: ${app.apiBase}`;
  modal.footer.append(buttonEl('Close', 'btn primary', modal.close));
}

// restore selection geometry helper
export function currentSelectionGeom(): SelectionGeom | null {
  return app.doc.selectionPath ? pathToGeom(app.doc.selectionPath) : null;
}
