// CanvasView: document viewport (zoom/pan) + all pointer tools.
// Tools: brush family, eraser, bucket, gradient, shapes, text, eyedropper,
// selections (rect/ellipse/lasso), move, transform, blur brush, pan.
import { Document, geomToPath, pathToGeom, SelectionGeom, Layer } from './engine.js';
import { StrokeEngine, StrokeOptions, BRUSHES } from './brushes.js';
import { gaussianBlur, Img } from '../shared/imageops.js';
import { DEFAULT_SYMMETRY, SymmetrySpec, SymmetryMode, clampSegments } from '../shared/symmetry.js';
import { DEFAULT_PRESSURE_CURVE, PressureCurve, evalPressureCurve } from '../shared/pressure.js';
import { TextureId } from '../shared/brushTexture.js';
import { maskStrokeWeights } from '../shared/layermask.js';

export type ToolId =
  | 'brush' | 'eraser' | 'bucket' | 'gradient' | 'eyedropper' | 'text'
  | 'rect-select' | 'ellipse-select' | 'lasso'
  | 'move' | 'transform' | 'blur' | 'line' | 'rect' | 'ellipse' | 'pan';

export interface ViewOpts {
  color: [number, number, number];
  secondary: [number, number, number];
  brushId: string;
  size: number;
  opacity: number;
  smoothing: number;
  pressureEnabled: boolean;
  /** pen pressure response curve (筆圧カーブ) */
  pressureCurve: PressureCurve;
  fillShape: boolean;
  gradientMode: 'fg-bg' | 'fg-transparent';
  tolerance: number;
  contour: boolean;
  fontSize: number;
  fontFamily: string;
  /** symmetry placement (axis mirrors / radial mandala) */
  symmetry: SymmetrySpec;
  /** brush alpha texture */
  texture: TextureId;
  textureStrength: number;
  /** paint on the active layer's raster mask instead of its pixels */
  maskEdit: boolean;
}

export const DEFAULT_OPTS: ViewOpts = {
  color: [30, 30, 40], secondary: [240, 240, 240],
  brushId: 'pen', size: 12, opacity: 1, smoothing: 0.4, pressureEnabled: true,
  pressureCurve: DEFAULT_PRESSURE_CURVE,
  fillShape: false, gradientMode: 'fg-bg', tolerance: 32, contour: true,
  fontSize: 48, fontFamily: 'sans-serif',
  symmetry: { ...DEFAULT_SYMMETRY },
  texture: 'none', textureStrength: 0.6,
  maskEdit: false,
};

interface DragState { startDoc: [number, number]; lastDoc: [number, number]; button: number; kind: 'paint' | 'select' | 'shape' | 'gradient' | 'pan' | 'move' | 'transform'; data?: Record<string, unknown>; }

export class CanvasView {
  doc: Document;
  opts: ViewOpts = { ...DEFAULT_OPTS };
  tool: ToolId = 'brush';
  zoom = 1;
  panX = 0;
  panY = 0;
  container!: HTMLElement;
  wrapEl!: HTMLElement;
  display!: HTMLCanvasElement;
  overlay!: HTMLCanvasElement;
  private strokeCanvas: HTMLCanvasElement | null = null;
  private strokeEngine = new StrokeEngine();
  private drag: DragState | null = null;
  private spaceDown = false;
  private floatCanvas: HTMLCanvasElement | null = null;
  private floatPos: [number, number] = [0, 0];
  private floatOrig: { layer: Layer; data: ImageData } | null = null;
  private renderQueued = false;
  onStatus: ((s: string) => void) | null = null;
  onCommit: (() => void) | null = null;
  onColorPick: ((c: [number, number, number]) => void) | null = null;

  constructor(doc: Document) {
    this.doc = doc;
  }

  mount(container: HTMLElement): void {
    this.container = container;
    container.innerHTML = '';
    this.wrapEl = document.createElement('div');
    this.wrapEl.className = 'canvas-wrap';
    this.display = document.createElement('canvas');
    this.overlay = document.createElement('canvas');
    this.display.className = 'doc-canvas';
    this.overlay.className = 'doc-overlay';
    this.wrapEl.append(this.display, this.overlay);
    container.append(this.wrapEl);
    this.resizeBacking();
    this.attachEvents();
    this.doc.onChange = () => this.requestRender();
    this.requestRender();
  }

  private resizeBacking(): void {
    for (const c of [this.display, this.overlay]) {
      c.width = this.doc.width;
      c.height = this.doc.height;
    }
    this.updateTransform();
  }

  setDocument(doc: Document): void {
    this.doc = doc;
    doc.onChange = () => this.requestRender();
    this.resizeBacking();
    this.fitView();
    this.requestRender();
  }

  updateTransform(): void {
    this.wrapEl.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
    this.wrapEl.style.imageRendering = this.zoom >= 3 ? 'pixelated' : 'auto';
  }

  fitView(): void {
    const cw = this.container.clientWidth || 800;
    const ch = this.container.clientHeight || 600;
    this.zoom = Math.min(cw / this.doc.width, ch / this.doc.height) * 0.92;
    this.zoom = Math.max(0.02, Math.min(32, this.zoom));
    this.panX = (cw - this.doc.width * this.zoom) / 2;
    this.panY = (ch - this.doc.height * this.zoom) / 2;
    this.updateTransform();
  }

  private toDoc(e: PointerEvent | WheelEvent): [number, number] {
    const rect = this.container.getBoundingClientRect();
    const sx = e.clientX - rect.left - this.panX;
    const sy = e.clientY - rect.top - this.panY;
    return [sx / this.zoom, sy / this.zoom];
  }

  requestRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => { this.renderQueued = false; this.render(); });
  }

  render(): void {
    const ctx = this.display.getContext('2d')!;
    let extra;
    if (this.strokeCanvas && this.doc.activeLayer) {
      const eraser = this.currentStrokeOpts()?.brush.eraser;
      const active = this.doc.activeLayer;
      if (this.opts.maskEdit && !active.isGroup && active.maskCanvas) {
        // live mask-stroke preview: same two reveal/hide passes the commit uses
        const w = maskStrokeWeights(eraser ? null : this.opts.color, this.opts.opacity);
        const passes: { mode: GlobalCompositeOperation; alpha: number }[] = [];
        if (w.reveal > 0) passes.push({ mode: 'source-over', alpha: w.reveal });
        if (w.hide > 0) passes.push({ mode: 'destination-out', alpha: w.hide });
        extra = { canvas: this.strokeCanvas, layer: active, passes };
      } else if (!this.opts.maskEdit) {
        extra = {
          canvas: this.strokeCanvas,
          layer: active,
          mode: (eraser ? 'destination-out' : 'source-over') as GlobalCompositeOperation,
          alpha: this.opts.opacity,
        };
      }
    }
    if (this.floatCanvas && this.floatOrig) {
      // preview floating transform: temporarily blank the layer is too invasive;
      // draw float canvas above composite for feedback
      this.doc.composite(ctx);
      ctx.drawImage(this.floatCanvas, this.floatPos[0], this.floatPos[1]);
      this.drawOverlay();
      return;
    }
    this.doc.composite(ctx, extra);
    this.drawOverlay();
  }

  private drawOverlay(): void {
    const ctx = this.overlay.getContext('2d')!;
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    // selection ants
    if (this.doc.selectionPath) {
      ctx.save();
      ctx.lineWidth = 1 / this.zoom;
      ctx.setLineDash([4 / this.zoom, 3 / this.zoom]);
      ctx.lineDashOffset = -(performance.now() / 60) % 7 / this.zoom;
      ctx.strokeStyle = '#5ab7ff';
      ctx.stroke(this.doc.selectionPath);
      ctx.restore();
    }
    // symmetry guides (axis mirrors / radial mandala spokes)
    const sym = this.opts.symmetry;
    if (sym.mode !== 'off' && (this.tool === 'brush' || this.tool === 'eraser' || this.tool === 'blur')) {
      const cx = this.doc.width / 2, cy = this.doc.height / 2;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,180,84,0.55)';
      ctx.lineWidth = 1 / this.zoom;
      ctx.setLineDash([6 / this.zoom, 4 / this.zoom]);
      ctx.beginPath();
      if (sym.mode === 'vertical' || sym.mode === 'quad' || sym.mode === 'radial') {
        ctx.moveTo(cx, 0); ctx.lineTo(cx, this.doc.height);
      }
      if (sym.mode === 'horizontal' || sym.mode === 'quad') {
        ctx.moveTo(0, cy); ctx.lineTo(this.doc.width, cy);
      }
      if (sym.mode === 'radial') {
        const n = clampSegments(sym.segments);
        const step = (Math.PI * 2) / n;
        const R = Math.hypot(this.doc.width, this.doc.height);
        const count = sym.mirror ? n * 2 : n;
        for (let k = 0; k < count; k++) {
          const a = k * step / (sym.mirror ? 2 : 1);
          ctx.moveTo(cx, cy);
          ctx.lineTo(cx + R * Math.cos(a), cy + R * Math.sin(a));
        }
      }
      ctx.stroke();
      ctx.restore();
    }
    // shape / gradient drag preview
    if (this.drag && (this.drag.kind === 'shape' || this.drag.kind === 'select' || this.drag.kind === 'gradient')) {
      ctx.save();
      ctx.strokeStyle = '#8fd0ff';
      ctx.fillStyle = 'rgba(120,190,255,0.15)';
      ctx.lineWidth = 1 / this.zoom;
      const [sx, sy] = this.drag.startDoc;
      const [cx, cy] = this.drag.lastDoc;
      const x = Math.min(sx, cx), y = Math.min(sy, cy), w = Math.abs(cx - sx), h = Math.abs(cy - sy);
      if (this.drag.kind === 'select') {
        if (this.tool === 'rect-select') { ctx.setLineDash([4 / this.zoom, 3 / this.zoom]); ctx.strokeRect(x, y, w, h); }
        else if (this.tool === 'ellipse-select') { ctx.beginPath(); ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); ctx.setLineDash([4 / this.zoom, 3 / this.zoom]); ctx.stroke(); }
        else if (this.drag.data?.points) {
          const pts = this.drag.data.points as [number, number][];
          ctx.beginPath();
          pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p[0], p[1]) : ctx.lineTo(p[0], p[1])));
          ctx.stroke();
        }
      } else if (this.drag.kind === 'shape') {
        ctx.beginPath();
        if (this.tool === 'line') { ctx.moveTo(sx, sy); ctx.lineTo(cx, cy); ctx.stroke(); }
        else if (this.tool === 'rect') { ctx.rect(x, y, w, h); this.opts.fillShape ? ctx.fill() : ctx.stroke(); }
        else { ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); this.opts.fillShape ? ctx.fill() : ctx.stroke(); }
      } else if (this.drag.kind === 'gradient') {
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(cx, cy); ctx.stroke();
        ctx.beginPath(); ctx.arc(sx, sy, 3 / this.zoom, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(cx, cy, 3 / this.zoom, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    if (this.floatCanvas && this.floatOrig) {
      ctx.save();
      ctx.strokeStyle = '#ffb454';
      ctx.lineWidth = 1 / this.zoom;
      ctx.strokeRect(this.floatPos[0], this.floatPos[1], this.floatCanvas.width, this.floatCanvas.height);
      ctx.restore();
    }
  }

  // ---- event plumbing ------------------------------------------------------
  private attachEvents(): void {
    const el = this.container;
    el.tabIndex = 0;
    el.style.outline = 'none';
    el.addEventListener('pointerdown', e => this.onPointerDown(e));
    el.addEventListener('pointermove', e => this.onPointerMove(e));
    window.addEventListener('pointerup', e => this.onPointerUp(e));
    el.addEventListener('wheel', e => this.onWheel(e), { passive: false });
    window.addEventListener('keydown', e => {
      if (e.code === 'Space' && !(e.target as HTMLElement)?.matches('input,textarea')) { this.spaceDown = true; e.preventDefault(); }
      if (e.key === 'Enter' && this.floatCanvas) this.commitFloat();
      if (e.key === 'Escape' && this.floatCanvas) this.cancelFloat();
    });
    window.addEventListener('keyup', e => { if (e.code === 'Space') this.spaceDown = false; });
    window.addEventListener('resize', () => this.updateTransform());
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const rect = this.container.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const nz = Math.max(0.02, Math.min(32, this.zoom * factor));
    this.panX = mx - (mx - this.panX) * (nz / this.zoom);
    this.panY = my - (my - this.panY) * (nz / this.zoom);
    this.zoom = nz;
    this.updateTransform();
  }

  private cursor(): string {
    switch (this.tool) {
      case 'eyedropper': return 'crosshair';
      case 'bucket': case 'text': return 'crosshair';
      case 'pan': return 'grab';
      case 'rect-select': case 'ellipse-select': case 'lasso': case 'gradient': return 'crosshair';
      case 'transform': return 'move';
      default: return 'crosshair';
    }
  }

  private onPointerDown(e: PointerEvent): void {
    this.container.setPointerCapture?.(e.pointerId);
    const doc = this.toDoc(e);
    const pressure = this.pressureOf(e);
    if (e.button === 1 || this.spaceDown || this.tool === 'pan') {
      this.drag = { startDoc: doc, lastDoc: doc, button: e.button, kind: 'pan' };
      return;
    }
    if (e.button === 2) { this.onColorPick?.(this.pickComposite(doc[0], doc[1])); return; }
    if (e.button !== 0) return;

    switch (this.tool) {
      case 'brush': case 'eraser': case 'blur': {
        this.beginStroke(doc, pressure);
        this.drag = { startDoc: doc, lastDoc: doc, button: 0, kind: 'paint' };
        break;
      }
      case 'bucket': this.applyBucket(doc); break;
      case 'eyedropper': this.onColorPick?.(this.pickComposite(doc[0], doc[1])); break;
      case 'rect-select': case 'ellipse-select': this.drag = { startDoc: doc, lastDoc: doc, button: 0, kind: 'select', data: {} }; break;
      case 'lasso': this.drag = { startDoc: doc, lastDoc: doc, button: 0, kind: 'select', data: { points: [doc] as [number, number][] } }; break;
      case 'line': case 'rect': case 'ellipse': this.drag = { startDoc: doc, lastDoc: doc, button: 0, kind: 'shape', data: {} }; break;
      case 'gradient': this.drag = { startDoc: doc, lastDoc: doc, button: 0, kind: 'gradient', data: {} }; break;
      case 'move': this.beginMove(doc); this.drag = { startDoc: doc, lastDoc: doc, button: 0, kind: 'move', data: {} }; break;
      case 'transform': this.beginFloatFromSelection(); this.drag = { startDoc: doc, lastDoc: doc, button: 0, kind: 'transform', data: {} }; break;
      case 'text': this.beginText(doc); break;
    }
    this.container.style.cursor = this.cursor();
  }

  private onPointerMove(e: PointerEvent): void {
    const doc = this.toDoc(e);
    if (!this.drag) { this.updateCursorPreview(doc); return; }
    const pressure = this.pressureOf(e);
    this.drag.lastDoc = doc;
    switch (this.drag.kind) {
      case 'pan':
        this.panX += e.movementX; this.panY += e.movementY;
        this.updateTransform();
        break;
      case 'paint':
        if (this.tool === 'blur') this.blurStamp(doc, pressure);
        else this.strokeEngine.to(this.strokeCanvas!.getContext('2d')!, doc[0], doc[1], this.currentStrokeOpts()!, pressure);
        this.trackDirty(doc);
        this.requestRender();
        break;
      case 'move': this.updateMove(doc); break;
      case 'transform': this.updateFloat(doc, e.shiftKey); break;
      case 'select': case 'shape': case 'gradient': this.requestRender(); break;
    }
  }

  private onPointerUp(_e: PointerEvent): void {
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    switch (drag.kind) {
      case 'paint': this.commitStroke(); break;
      case 'select': this.commitSelect(drag); break;
      case 'shape': this.commitShape(drag); break;
      case 'gradient': this.commitGradient(drag); break;
      case 'move': this.commitMove(); break;
      case 'transform': /* floats commit on Enter; keep for editing */ break;
    }
  }

  private pressureOf(e: PointerEvent): number {
    const raw = this.opts.pressureEnabled
      ? (e.pointerType === 'pen' || e.pointerType === 'touch' ? Math.max(0.02, e.pressure || 0.5) : 0.85)
      : 1;
    // hardware pressure → user curve (筆圧カーブ) → brush engine
    return Math.max(0, Math.min(1, evalPressureCurve(raw, this.opts.pressureCurve)));
  }

  // ---- brush painting ------------------------------------------------------
  private strokeOptsCache: StrokeOptions | null = null;

  currentStrokeOpts(): StrokeOptions | null {
    if (this.strokeOptsCache) return this.strokeOptsCache;
    const brush = BRUSHES.find(b => b.id === (this.tool === 'eraser' ? 'eraser' : this.opts.brushId)) ?? BRUSHES[0];
    this.strokeOptsCache = {
      brush, size: this.opts.size, opacity: this.opts.opacity,
      color: this.opts.color, smoothing: this.opts.smoothing,
      pressureEnabled: this.opts.pressureEnabled,
      symmetry: { ...this.opts.symmetry, cx: this.doc.width / 2, cy: this.doc.height / 2 },
      texture: this.opts.texture,
      textureStrength: this.opts.textureStrength,
    };
    return this.strokeOptsCache;
  }

  invalidateOpts(): void { this.strokeOptsCache = null; }

  private beginStroke(doc: [number, number], pressure: number): void {
    this.invalidateOpts();
    const layer = this.doc.activeLayer;
    if (layer.isGroup && (this.tool === 'brush' || this.tool === 'eraser' || this.tool === 'blur')) {
      this.onStatus?.('a folder/group cannot be painted on — select a layer inside it');
      return;
    }
    // raster mask editing: make sure a mask surface exists before the first stroke
    if (this.opts.maskEdit && !layer.isGroup && !layer.maskCanvas) this.doc.addLayerMask(layer);
    const c = document.createElement('canvas');
    c.width = this.doc.width; c.height = this.doc.height;
    this.strokeCanvas = c;
    this.dirty = [Math.floor(doc[0]), Math.floor(doc[1]), 1, 1];
    this.strokeEngine.reset();
    this.strokeEngine.to(c.getContext('2d')!, doc[0], doc[1], this.currentStrokeOpts()!, pressure);
    this.requestRender();
  }

  private dirty: [number, number, number, number] = [0, 0, 0, 0];

  private trackDirty(doc: [number, number]): void {
    const r = this.opts.size + 4;
    const x0 = Math.max(0, Math.floor(doc[0] - r)), y0 = Math.max(0, Math.floor(doc[1] - r));
    const x1 = Math.min(this.doc.width, Math.ceil(doc[0] + r)), y1 = Math.min(this.doc.height, Math.ceil(doc[1] + r));
    const [dx, dy, dw, dh] = this.dirty;
    const nx = Math.min(dx, x0), ny = Math.min(dy, y0);
    const nx1 = Math.max(dx + dw, x1), ny1 = Math.max(dy + dh, y1);
    this.dirty = [nx, ny, nx1 - nx, ny1 - ny];
  }

  private commitStroke(): void {
    if (!this.strokeCanvas) { this.strokeEngine.end(); return; }
    const layer = this.doc.activeLayer;
    const rect: [number, number, number, number] = [
      Math.max(0, this.dirty[0]), Math.max(0, this.dirty[1]),
      Math.min(this.doc.width - this.dirty[0], this.dirty[2]), Math.min(this.doc.height - this.dirty[1], this.dirty[3]),
    ];
    // raster mask editing: strokes modify the layer's mask alpha.
    // Photoshop semantics: light paint reveals, dark paint hides, eraser hides.
    if (this.opts.maskEdit && !layer.isGroup) {
      if (!layer.maskCanvas) this.doc.addLayerMask(layer);
      if (layer.maskCanvas) {
        const mctx = layer.maskContext();
        const eraser = this.currentStrokeOpts()?.brush.eraser ?? false;
        const w = maskStrokeWeights(eraser ? null : this.opts.color, this.opts.opacity);
        const before = { rect, data: mctx.getImageData(rect[0], rect[1], rect[2], rect[3]) };
        mctx.save();
        this.applySelectionClip(mctx);
        if (w.reveal > 0) {
          mctx.globalAlpha = w.reveal;
          mctx.globalCompositeOperation = 'source-over';
          mctx.drawImage(this.strokeCanvas, 0, 0);
        }
        if (w.hide > 0) {
          mctx.globalAlpha = w.hide;
          mctx.globalCompositeOperation = 'destination-out';
          mctx.drawImage(this.strokeCanvas, 0, 0);
        }
        mctx.restore();
        const after = { rect, data: mctx.getImageData(rect[0], rect[1], rect[2], rect[3]) };
        this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, target: 'mask', before, after, name: eraser ? 'Mask erase' : 'Mask paint' });
      }
      this.strokeCanvas = null;
      this.strokeEngine.end();
      this.requestRender();
      this.onCommit?.();
      return;
    }
    const before = this.doc.captureRegion(layer, rect);
    const ctx = layer.ctx;
    ctx.save();
    this.applySelectionClip(ctx);
    ctx.globalAlpha = this.opts.opacity;
    if (this.currentStrokeOpts()?.brush.eraser) ctx.globalCompositeOperation = 'destination-out';
    else if (layer.alphaLock) ctx.globalCompositeOperation = 'source-atop'; // alpha lock: paint only on existing pixels
    ctx.drawImage(this.strokeCanvas, 0, 0);
    ctx.restore();
    const after = this.doc.captureRegion(layer, rect);
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after, name: this.tool === 'eraser' ? 'Erase' : `Brush (${this.opts.brushId})` });
    this.strokeCanvas = null;
    this.strokeEngine.end();
    this.requestRender();
    this.onCommit?.();
  }

  applySelectionClip(ctx: CanvasRenderingContext2D): void {
    const p = this.doc.selectionPath;
    if (!p) return;
    if (this.doc.selectionInvert) {
      const full = new Path2D();
      full.rect(0, 0, this.doc.width, this.doc.height);
      full.addPath(p);
      ctx.clip(full, 'evenodd');
    } else ctx.clip(p);
  }

  insideSelection(x: number, y: number): boolean {
    const p = this.doc.selectionPath;
    if (!p) return true;
    const ctx = this.doc.activeLayer.ctx;
    let hit = ctx.isPointInPath(p, x, y);
    if (this.doc.selectionInvert) hit = !hit;
    return hit;
  }

  // ---- blur brush -----------------------------------------------------------
  private blurStamp(doc: [number, number], _pressure: number): void {
    const layer = this.doc.activeLayer;
    const r = Math.max(2, this.opts.size / 2);
    const x0 = Math.max(0, Math.floor(doc[0] - r)), y0 = Math.max(0, Math.floor(doc[1] - r));
    const w = Math.min(this.doc.width - x0, Math.ceil(r * 2)), h = Math.min(this.doc.height - y0, Math.ceil(r * 2));
    if (w < 2 || h < 2) return;
    const region = layer.ctx.getImageData(x0, y0, w, h);
    const blurred = gaussianBlur(region as unknown as Img, 3);
    layer.ctx.save();
    this.applySelectionClip(layer.ctx);
    layer.ctx.globalAlpha = 0.85;
    layer.ctx.putImageData(blurred as unknown as ImageData, x0, y0);
    layer.ctx.restore();
    this.requestRender();
  }

  // ---- bucket ---------------------------------------------------------------
  private applyBucket(doc: [number, number]): void {
    const layer = this.doc.activeLayer;
    if (!this.insideSelection(doc[0], doc[1])) { this.status('click inside the selection'); return; }
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    const [r, g, b] = this.opts.color;
    const count = this.doc.bucketFill(doc[0], doc[1], [r, g, b, 255], this.opts.tolerance, this.opts.contour);
    if (this.doc.selectionPath) {
      // restore pixels outside selection
      const after = layer.ctx.getImageData(0, 0, this.doc.width, this.doc.height);
      for (let y = 0; y < this.doc.height; y++) {
        for (let x = 0; x < this.doc.width; x++) {
          if (!this.insideSelection(x + 0.5, y + 0.5)) {
            const i = (y * this.doc.width + x) * 4;
            after.data[i] = before.data.data[i];
            after.data[i + 1] = before.data.data[i + 1];
            after.data[i + 2] = before.data.data[i + 2];
            after.data[i + 3] = before.data.data[i + 3];
          }
        }
      }
      ctx.putImageData(after, 0, 0);
    }
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after: this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]), name: 'Fill' });
    this.status(`filled ${count} px`);
    this.requestRender();
    this.onCommit?.();
  }

  // ---- selections -----------------------------------------------------------
  private commitSelect(drag: DragState): void {
    const [sx, sy] = drag.startDoc;
    const [cx, cy] = drag.lastDoc;
    let geom: SelectionGeom;
    if (this.tool === 'rect-select') geom = { type: 'rect', x: Math.min(sx, cx), y: Math.min(sy, cy), w: Math.abs(cx - sx), h: Math.abs(cy - sy) };
    else if (this.tool === 'ellipse-select') geom = { type: 'ellipse', x: Math.min(sx, cx), y: Math.min(sy, cy), w: Math.abs(cx - sx), h: Math.abs(cy - sy) };
    else {
      const pts = (drag.data?.points ?? []) as [number, number][];
      if (pts.length > 2) geom = { type: 'lasso', points: pts };
      else { this.doc.selectionPath = null; this.requestRender(); return; }
    }
    this.doc.selectionPath = geomToPath(geom);
    this.doc.selectionInvert = false;
    this.status('selection made — Ctrl+D to deselect');
    this.requestRender();
  }

  selectAll(): void {
    this.doc.selectionPath = geomToPath({ type: 'rect', x: 0, y: 0, w: this.doc.width, h: this.doc.height });
    this.doc.selectionInvert = false;
    this.requestRender();
  }

  deselect(): void { this.doc.selectionPath = null; this.doc.selectionInvert = false; this.requestRender(); }

  invertSelection(): void {
    if (!this.doc.selectionPath) return;
    this.doc.selectionInvert = !this.doc.selectionInvert;
    this.requestRender();
  }

  deleteSelectionContent(): void {
    const layer = this.doc.activeLayer;
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    const ctx = layer.ctx;
    ctx.save();
    this.applySelectionClip(ctx);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = 'rgba(0,0,0,1)';
    ctx.fillRect(0, 0, this.doc.width, this.doc.height);
    ctx.restore();
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after: this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]), name: 'Clear (Del)' });
    this.requestRender();
    this.onCommit?.();
  }

  fillSelection(color: [number, number, number]): void {
    const layer = this.doc.activeLayer;
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    const ctx = layer.ctx;
    ctx.save();
    this.applySelectionClip(ctx);
    if (layer.alphaLock) ctx.globalCompositeOperation = 'source-atop';
    ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`;
    ctx.fillRect(0, 0, this.doc.width, this.doc.height);
    ctx.restore();
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after: this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]), name: 'Fill' });
    this.requestRender();
    this.onCommit?.();
  }

  // ---- shapes / gradient ----------------------------------------------------
  private commitShape(drag: DragState): void {
    const layer = this.doc.activeLayer;
    const [sx, sy] = drag.startDoc;
    const [cx, cy] = drag.lastDoc;
    const x = Math.min(sx, cx), y = Math.min(sy, cy);
    const w = Math.abs(cx - sx), h = Math.abs(cy - sy);
    if (w < 1 && h < 1) return;
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    const ctx = layer.ctx;
    const [r, g, b] = this.opts.color;
    ctx.save();
    this.applySelectionClip(ctx);
    if (layer.alphaLock) ctx.globalCompositeOperation = 'source-atop';
    ctx.strokeStyle = `rgb(${r},${g},${b})`;
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.lineWidth = Math.max(1, this.opts.size / 2);
    ctx.beginPath();
    if (this.tool === 'line') {
      ctx.moveTo(sx, sy); ctx.lineTo(cx, cy);
      ctx.lineCap = 'round';
      ctx.stroke();
    } else if (this.tool === 'rect') {
      ctx.rect(x, y, w, h);
      this.opts.fillShape ? ctx.fill() : ctx.stroke();
    } else {
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      this.opts.fillShape ? ctx.fill() : ctx.stroke();
    }
    ctx.restore();
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after: this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]), name: `Shape (${this.tool})` });
    this.requestRender();
    this.onCommit?.();
  }

  private commitGradient(drag: DragState): void {
    const layer = this.doc.activeLayer;
    const [sx, sy] = drag.startDoc;
    const [cx, cy] = drag.lastDoc;
    if (Math.hypot(cx - sx, cy - sy) < 2) return;
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    const ctx = layer.ctx;
    const [r, g, b] = this.opts.color;
    const [r2, g2, b2] = this.opts.secondary;
    const grad = ctx.createLinearGradient(sx, sy, cx, cy);
    if (this.opts.gradientMode === 'fg-transparent') {
      grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    } else {
      grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
      grad.addColorStop(1, `rgba(${r2},${g2},${b2},1)`);
    }
    ctx.save();
    this.applySelectionClip(ctx);
    if (layer.alphaLock) ctx.globalCompositeOperation = 'source-atop';
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, this.doc.width, this.doc.height);
    ctx.restore();
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after: this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]), name: 'Gradient' });
    this.requestRender();
    this.onCommit?.();
  }

  // ---- move tool ------------------------------------------------------------
  private moveOrig: { layer: Layer; canvas: HTMLCanvasElement } | null = null;
  private moveOffset: [number, number] = [0, 0];

  private beginMove(_doc: [number, number]): void {
    const layer = this.doc.activeLayer;
    this.moveOrig = { layer, canvas: document.createElement('canvas') };
    this.moveOrig.canvas.width = this.doc.width; this.moveOrig.canvas.height = this.doc.height;
    this.moveOrig.canvas.getContext('2d')!.drawImage(layer.canvas, 0, 0);
    this.moveOffset = [0, 0];
  }

  private updateMove(doc: [number, number]): void {
    if (!this.moveOrig) return;
    this.moveOffset = [doc[0] - this.drag!.startDoc[0], doc[1] - this.drag!.startDoc[1]];
    this.requestRender();
  }

  private commitMove(): void {
    if (!this.moveOrig) return;
    const { layer, canvas } = this.moveOrig;
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    const ctx = layer.ctx;
    ctx.clearRect(0, 0, this.doc.width, this.doc.height);
    ctx.drawImage(canvas, Math.round(this.moveOffset[0]), Math.round(this.moveOffset[1]));
    const after = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after, name: 'Move layer' });
    this.moveOrig = null;
    this.requestRender();
    this.onCommit?.();
  }

  // ---- transform (floating selection) ---------------------------------------
  private floatStart: { x: number; y: number; w: number; h: number } | null = null;

  private beginFloatFromSelection(): void {
    if (!this.doc.selectionPath) { this.status('make a selection first'); return; }
    const layer = this.doc.activeLayer;
    const bbox = this.selectionBbox();
    if (!bbox) return;
    const data = layer.ctx.getImageData(bbox.x, bbox.y, bbox.w, bbox.h);
    this.floatOrig = { layer, data };
    const fc = document.createElement('canvas');
    fc.width = bbox.w; fc.height = bbox.h;
    fc.getContext('2d')!.putImageData(data, 0, 0);
    this.floatCanvas = fc;
    this.floatPos = [bbox.x, bbox.y];
    this.floatStart = { ...bbox };
    // clear the original region
    layer.ctx.save();
    this.applySelectionClip(layer.ctx);
    layer.ctx.globalCompositeOperation = 'destination-out';
    layer.ctx.fillRect(bbox.x, bbox.y, bbox.w, bbox.h);
    layer.ctx.restore();
    this.requestRender();
  }

  private selectionBbox(): { x: number; y: number; w: number; h: number } | null {
    const p = this.doc.selectionPath;
    if (!p) return null;
    // rasterize path to compute bbox
    const c = document.createElement('canvas');
    c.width = this.doc.width; c.height = this.doc.height;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#000';
    ctx.fill(p);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
    for (let y = 0; y < c.height; y++) {
      for (let x = 0; x < c.width; x++) {
        if (d[(y * c.width + x) * 4 + 3] > 10) {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  }

  private updateFloat(doc: [number, number], keepRatio: boolean): void {
    if (!this.floatCanvas || !this.floatStart) return;
    const [dx, dy] = [doc[0] - this.drag!.startDoc[0], doc[1] - this.drag!.startDoc[1]];
    // corner zone? scale; center zone? move
    const fx = this.floatPos[0], fy = this.floatPos[1];
    const fw = this.floatCanvas.width, fh = this.floatCanvas.height;
    const nearRight = doc[0] > fx + fw - 12 && doc[0] < fx + fw + 20;
    const nearBottom = doc[1] > fy + fh - 12 && doc[1] < fy + fh + 20;
    if (nearRight || nearBottom) {
      const sx = nearRight ? (dx + fw) / Math.max(4, fw) : 1;
      const sy = nearBottom ? (dy + fh) / Math.max(4, fh) : 1;
      const s = keepRatio ? Math.max(sx, sy) : (sx * sy) ** 0.5 * (sx + sy) / 2;
      const nw = Math.max(4, Math.round(fw * (nearRight ? sx : s)));
      const nh = Math.max(4, Math.round(fh * (nearBottom ? sy : s)));
      const scaled = document.createElement('canvas');
      scaled.width = nw; scaled.height = nh;
      const sctx = scaled.getContext('2d')!;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(this.floatCanvas, 0, 0, nw, nh);
      this.floatCanvas = scaled;
      this.floatPos = [fx, fy];
    } else {
      this.floatPos = [fx + (doc[0] - this.drag!.lastDoc[0] || 0), fy + (doc[1] - this.drag!.lastDoc[1] || 0)];
      // recompute from drag delta relative to float start each move:
      this.floatPos = [this.floatStart.x + dx, this.floatStart.y + dy];
    }
    this.requestRender();
  }

  commitFloat(): void {
    if (!this.floatCanvas || !this.floatOrig) return;
    const layer = this.floatOrig.layer;
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    layer.ctx.save();
    this.applySelectionClip(layer.ctx);
    if (layer.alphaLock) layer.ctx.globalCompositeOperation = 'source-atop';
    layer.ctx.drawImage(this.floatCanvas, Math.round(this.floatPos[0]), Math.round(this.floatPos[1]));
    layer.ctx.restore();
    const after = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after, name: 'Transform' });
    this.floatCanvas = null; this.floatOrig = null; this.floatStart = null;
    this.requestRender();
    this.onCommit?.();
  }

  cancelFloat(): void {
    if (!this.floatOrig) return;
    this.floatOrig.layer.ctx.putImageData(this.floatOrig.data, 0, 0);
    this.floatCanvas = null; this.floatOrig = null; this.floatStart = null;
    this.requestRender();
  }

  hasFloat(): boolean { return this.floatCanvas != null; }

  // ---- text -----------------------------------------------------------------
  private beginText(doc: [number, number]): void {
    const text = window.prompt('Text to place:', 'Hello!');
    if (!text) return;
    const layer = this.doc.activeLayer;
    const before = this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]);
    const ctx = layer.ctx;
    const [r, g, b] = this.opts.color;
    ctx.save();
    if (layer.alphaLock) ctx.globalCompositeOperation = 'source-atop';
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.font = `${this.opts.fontSize}px ${this.opts.fontFamily}`;
    ctx.textBaseline = 'alphabetic';
    const lines = text.split('\n');
    lines.forEach((ln, i) => ctx.fillText(ln, doc[0], doc[1] + i * this.opts.fontSize * 1.2));
    ctx.restore();
    this.doc.pushUndo({ kind: 'stroke', layerId: layer.id, before, after: this.doc.captureRegion(layer, [0, 0, this.doc.width, this.doc.height]), name: 'Text' });
    this.requestRender();
    this.onCommit?.();
  }

  // ---- misc -----------------------------------------------------------------
  private probeCanvas: HTMLCanvasElement | null = null;

  pickComposite(x: number, y: number): [number, number, number] {
    if (!this.probeCanvas) {
      this.probeCanvas = document.createElement('canvas');
      this.probeCanvas.width = this.doc.width; this.probeCanvas.height = this.doc.height;
    }
    const pc = this.probeCanvas;
    if (pc.width !== this.doc.width || pc.height !== this.doc.height) { pc.width = this.doc.width; pc.height = this.doc.height; }
    const ctx = pc.getContext('2d', { willReadFrequently: true })!;
    this.doc.composite(ctx);
    const ix = Math.max(0, Math.min(this.doc.width - 1, Math.floor(x)));
    const iy = Math.max(0, Math.min(this.doc.height - 1, Math.floor(y)));
    const d = ctx.getImageData(ix, iy, 1, 1).data;
    return [d[0], d[1], d[2]];
  }

  private status(s: string): void { this.onStatus?.(s); }

  /** overlay brush cursor preview (small circle at pointer) */
  private cursorPreview: [number, number] | null = null;
  private updateCursorPreview(doc: [number, number]): void {
    this.cursorPreview = doc;
    const ctx = this.overlay.getContext('2d')!;
    // drawn every frame in drawOverlay via cheap pass: skip if not brush tool
    if (this.tool !== 'brush' && this.tool !== 'eraser' && this.tool !== 'blur') return;
    this.drawOverlay();
    const octx = this.overlay.getContext('2d')!;
    octx.save();
    octx.strokeStyle = 'rgba(255,255,255,0.75)';
    octx.lineWidth = 1 / this.zoom;
    octx.beginPath();
    octx.arc(doc[0], doc[1], this.opts.size / 2, 0, Math.PI * 2);
    octx.stroke();
    octx.strokeStyle = 'rgba(0,0,0,0.5)';
    octx.beginPath();
    octx.arc(doc[0], doc[1], this.opts.size / 2 + 1 / this.zoom, 0, Math.PI * 2);
    octx.stroke();
    octx.restore();
    void ctx;
  }
}
