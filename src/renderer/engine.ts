// Document model: layers, compositing, undo history, project serialization.
import { Img, floodFill } from '../shared/imageops.js';

export type BlendMode =
  | 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten'
  | 'color-dodge' | 'color-burn' | 'hard-light' | 'soft-light' | 'difference'
  | 'exclusion' | 'hue' | 'saturation' | 'color' | 'luminosity';

export const BLEND_MODES: BlendMode[] = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity'];

let layerSeq = 1;
export function nextLayerId(): number { return layerSeq++; }

export class Layer {
  id = 0;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  /** paint only on existing (opaque) pixels — 透明ピクセル保護 / alpha lock */
  alphaLock = false;
  /** clip this layer to the alpha of the nearest non-clipped layer below — クリッピングマスク */
  clipped = false;
  /** raster layer mask: canvas whose ALPHA channel multiplies layer visibility */
  maskCanvas: HTMLCanvasElement | null = null;
  private maskCtx: CanvasRenderingContext2D | null = null;
  /** folder/group layer (no own art; children are layers with parentId === id) */
  isGroup = false;
  /** owning group id (null = top level) */
  parentId: number | null = null;
  /** UI collapse state for groups */
  expanded = true;
  constructor(public width: number, public height: number, public name: string,
    public visible = true, public opacity = 1, public blend: BlendMode = 'normal', public locked = false) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width; this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
  }
  toDataURL(): string { return this.canvas.toDataURL('image/png'); }
  maskToDataURL(): string | null { return this.maskCanvas ? this.maskCanvas.toDataURL('image/png') : null; }

  /** create (or reset) the raster mask filled fully white = show everything */
  ensureMask(): HTMLCanvasElement {
    if (!this.maskCanvas) {
      this.maskCanvas = document.createElement('canvas');
      this.maskCanvas.width = this.width; this.maskCanvas.height = this.height;
      this.maskCtx = this.maskCanvas.getContext('2d', { willReadFrequently: true })!;
    }
    this.maskCtx!.clearRect(0, 0, this.width, this.height);
    this.maskCtx!.fillStyle = '#ffffff';
    this.maskCtx!.fillRect(0, 0, this.width, this.height);
    return this.maskCanvas;
  }

  /** mask painting context (throws if the layer has no mask) */
  maskContext(): CanvasRenderingContext2D {
    if (!this.maskCtx) this.ensureMask();
    return this.maskCtx!;
  }

  /** remove the mask; when `apply` the mask is baked into the layer pixels first */
  deleteMask(apply: boolean): void {
    if (!this.maskCanvas) return;
    if (apply) {
      this.ctx.save();
      this.ctx.globalCompositeOperation = 'destination-in';
      this.ctx.drawImage(this.maskCanvas, 0, 0);
      this.ctx.restore();
    }
    this.setMaskCanvas(null);
  }

  /** swap the mask canvas (undo/redo); recreates the cached 2d context */
  setMaskCanvas(c: HTMLCanvasElement | null): void {
    this.maskCanvas = c;
    this.maskCtx = c ? c.getContext('2d', { willReadFrequently: true }) : null;
  }
}

export interface HistoryEntryInfo { id: number; name: string; }

/** full per-layer property bag tracked by undo */
export interface LayerProps { visible: boolean; opacity: number; blend: BlendMode; alphaLock: boolean; clipped: boolean; }
export function getLayerProps(l: Layer): LayerProps {
  return { visible: l.visible, opacity: l.opacity, blend: l.blend, alphaLock: l.alphaLock, clipped: l.clipped };
}

export type SelectionGeom =
  | { type: 'rect'; x: number; y: number; w: number; h: number }
  | { type: 'ellipse'; x: number; y: number; w: number; h: number }
  | { type: 'lasso'; points: [number, number][] };

type UndoEntry =
  | { kind: 'stroke'; id?: number; layerId: number; target?: 'layer' | 'mask'; before: { rect: [number, number, number, number]; data: ImageData }; after: { rect: [number, number, number, number]; data: ImageData }; name: string }
  | { kind: 'layer-add'; id?: number; layerId: number; name: string }
  | { kind: 'layer-remove'; id?: number; layer: Layer; index: number; unparented?: number[]; name: string }
  | { kind: 'layer-order'; id?: number; before: number[]; after: number[]; name: string }
  | { kind: 'layer-props'; id?: number; layerId: number; before: LayerProps; after: LayerProps; name: string }
  | { kind: 'layer-parent'; id?: number; layerId: number; before: number | null; after: number | null; beforeOrder: number[]; afterOrder: number[]; name: string }
  | { kind: 'layer-mask'; id?: number; layerId: number; beforeMask: HTMLCanvasElement | null; afterMask: HTMLCanvasElement | null; beforePix: ImageData | null; afterPix: ImageData | null; name: string }
  | { kind: 'doc-resize'; id?: number; before: { w: number; h: number }; after: { w: number; h: number }; beforeSnaps: Snap[]; afterSnaps: Snap[]; name: string };

interface Snap { id: number; canvas: HTMLCanvasElement; mask?: HTMLCanvasElement | null }

export function geomToPath(g: SelectionGeom): Path2D {
  const p = new Path2D();
  if (g.type === 'rect') p.rect(g.x, g.y, g.w, g.h);
  else if (g.type === 'ellipse') p.ellipse(g.x + g.w / 2, g.y + g.h / 2, Math.abs(g.w / 2), Math.abs(g.h / 2), 0, 0, Math.PI * 2);
  else {
    g.points.forEach((pt, i) => (i === 0 ? p.moveTo(pt[0], pt[1]) : p.lineTo(pt[0], pt[1])));
    p.closePath();
  }
  (p as unknown as { _geom: SelectionGeom })._geom = g;
  return p;
}

export function pathToGeom(p: Path2D): SelectionGeom | null {
  return (p as unknown as { _geom?: SelectionGeom })._geom ?? null;
}

export function cloneCanvas(c: HTMLCanvasElement): HTMLCanvasElement {
  const n = document.createElement('canvas');
  n.width = c.width; n.height = c.height;
  n.getContext('2d')!.drawImage(c, 0, 0);
  return n;
}

export class Document {
  width: number;
  height: number;
  layers: Layer[] = [];
  activeLayerId = 0;
  name = 'Untitled';
  undoStack: UndoEntry[] = [];
  redoStack: UndoEntry[] = [];
  private undoSeq = 1;
  selectionPath: Path2D | null = null;
  selectionInvert = false;
  onChange: (() => void) | null = null;

  constructor(width: number, height: number, bg: string | 'transparent' = 'transparent') {
    this.width = width; this.height = height;
    const base = new Layer(width, height, 'Background', true, 1, 'normal');
    base.id = nextLayerId();
    this.activeLayerId = base.id;
    if (bg !== 'transparent') {
      base.ctx.fillStyle = bg;
      base.ctx.fillRect(0, 0, width, height);
    }
    this.layers.push(base);
  }

  get activeLayer(): Layer { return this.layers.find(l => l.id === this.activeLayerId) ?? this.layers[0]; }

  createLayer(name: string, insertAbove = true): Layer {
    const l = new Layer(this.width, this.height, name);
    l.id = nextLayerId();
    const idx = insertAbove ? this.layers.indexOf(this.activeLayer) + 1 : this.layers.length;
    this.layers.splice(idx, 0, l);
    this.activeLayerId = l.id;
    this.pushUndo({ kind: 'layer-add', layerId: l.id, name: `Add layer ${name}` });
    this.changed();
    return l;
  }

  /** layers whose parentId === group.id, in compositing (flat) order */
  groupChildren(group: Layer, list: Layer[] = this.layers): Layer[] {
    return list.filter(l => l.parentId === group.id);
  }

  /** create an empty folder/group above the active layer */
  createGroup(name: string): Layer {
    const g = new Layer(this.width, this.height, name);
    g.isGroup = true;
    g.id = nextLayerId();
    const idx = this.layers.indexOf(this.activeLayer) + 1;
    this.layers.splice(idx, 0, g);
    this.activeLayerId = g.id;
    this.pushUndo({ kind: 'layer-add', layerId: g.id, name: `Add group ${name}` });
    this.changed();
    return g;
  }

  /** move a layer into `parent` (or out to top level when null); keeps flat order adjacent */
  setLayerParent(layer: Layer, parent: Layer | null): boolean {
    if (layer.isGroup) return false;               // no nested groups
    if (parent && (!parent.isGroup || parent.parentId != null)) return false;
    const beforeParent = layer.parentId;
    const afterParent = parent ? parent.id : null;
    if (beforeParent === afterParent) return false;
    const beforeOrder = this.layers.map(l => l.id);
    layer.parentId = afterParent;
    // keep the layer adjacent to its new family: after the group's existing children
    if (parent) {
      const kids = this.groupChildren(parent);
      const anchor = kids.length ? this.layers.indexOf(kids[kids.length - 1]) : this.layers.indexOf(parent);
      const cur = this.layers.indexOf(layer);
      this.layers.splice(cur, 1);
      const insertAt = cur <= anchor ? anchor : anchor + 1;
      this.layers.splice(insertAt, 0, layer);
    }
    const afterOrder = this.layers.map(l => l.id);
    this.activeLayerId = layer.id;
    this.pushUndo({ kind: 'layer-parent', layerId: layer.id, before: beforeParent, after: afterParent, beforeOrder, afterOrder, name: parent ? `Move into ${parent.name}` : `Move out of group` });
    this.changed();
    return true;
  }

  duplicateLayer(layer: Layer): Layer {
    const l = new Layer(this.width, this.height, `${layer.name} copy`, layer.visible, layer.opacity, layer.blend, layer.locked);
    l.alphaLock = layer.alphaLock;
    l.clipped = layer.clipped;
    l.isGroup = layer.isGroup;
    l.parentId = layer.parentId;
    l.ctx.drawImage(layer.canvas, 0, 0);
    if (layer.maskCanvas) {
      l.ensureMask();
      l.maskCtx!.drawImage(layer.maskCanvas, 0, 0);
    }
    l.id = nextLayerId();
    const idx = this.layers.indexOf(layer) + 1;
    this.layers.splice(idx, 0, l);
    this.activeLayerId = l.id;
    this.pushUndo({ kind: 'layer-add', layerId: l.id, name: `Duplicate ${layer.name}` });
    this.changed();
    return l;
  }

  removeLayer(layer: Layer): void {
    if (this.layers.length <= 1) return;
    const idx = this.layers.indexOf(layer);
    // deleting a group unparents its children (recorded for undo)
    let unparented: number[] | undefined;
    if (layer.isGroup) {
      const kids = this.groupChildren(layer);
      if (kids.length) {
        unparented = kids.map(k => k.id);
        for (const k of kids) k.parentId = null;
      }
    }
    this.layers.splice(idx, 1);
    if (this.activeLayerId === layer.id) this.activeLayerId = this.layers[Math.max(0, idx - 1)].id;
    this.pushUndo({ kind: 'layer-remove', layer, index: idx, unparented, name: `Delete ${layer.name}` });
    this.changed();
  }

  moveLayer(layer: Layer, dir: -1 | 1): void {
    const idx = this.layers.indexOf(layer);
    const to = idx + dir;
    if (to < 0 || to >= this.layers.length) return;
    const before = this.layers.map(l => l.id);
    this.layers.splice(to, 0, this.layers.splice(idx, 1)[0]);
    this.pushUndo({ kind: 'layer-order', before, after: this.layers.map(l => l.id), name: 'Reorder layer' });
    this.changed();
  }

  setLayerProps(layer: Layer, before: LayerProps, name: string): void {
    this.pushUndo({ kind: 'layer-props', layerId: layer.id, before, after: getLayerProps(layer), name });
    this.changed();
  }

  mergeDown(layer: Layer): void {
    const idx = this.layers.indexOf(layer);
    if (idx <= 0) return;
    const below = this.layers[idx - 1];
    if (layer.isGroup || below.isGroup) return; // group merges are not supported
    // bake the upper layer's raster mask into a temp copy before merging
    let src: HTMLCanvasElement = layer.canvas;
    if (layer.maskCanvas) {
      const tmp = cloneCanvas(layer.canvas);
      const t = tmp.getContext('2d')!;
      t.globalCompositeOperation = 'destination-in';
      t.drawImage(layer.maskCanvas, 0, 0);
      t.globalCompositeOperation = 'source-over';
      src = tmp;
    }
    if (layer.clipped) {
      // clip-aware merge: blend layer over base on a scratch, then mask to base alpha
      const tmp = cloneCanvas(below.canvas);
      const tctx = tmp.getContext('2d')!;
      tctx.save();
      tctx.globalAlpha = layer.opacity;
      tctx.globalCompositeOperation = layer.blend === 'normal' ? 'source-over' : layer.blend;
      tctx.drawImage(src, 0, 0);
      tctx.restore();
      tctx.globalCompositeOperation = 'destination-in';
      tctx.drawImage(below.canvas, 0, 0);
      below.ctx.clearRect(0, 0, below.width, below.height);
      below.ctx.drawImage(tmp, 0, 0);
    } else {
      below.ctx.save();
      below.ctx.globalAlpha = layer.opacity;
      below.ctx.globalCompositeOperation = layer.blend === 'normal' ? 'source-over' : layer.blend;
      below.ctx.drawImage(src, 0, 0);
      below.ctx.restore();
    }
    this.layers.splice(idx, 1);
    this.activeLayerId = below.id;
    this.pushUndo({ kind: 'layer-remove', layer, index: idx, name: `Merge ${layer.name}` });
    this.changed();
  }

  captureRegion(layer: Layer, rect: [number, number, number, number]): { rect: [number, number, number, number]; data: ImageData } {
    const [x, y, w, h] = rect;
    return { rect, data: layer.ctx.getImageData(x, y, w, h) };
  }

  restoreRegion(layer: Layer, snap: { rect: [number, number, number, number]; data: ImageData }): void {
    layer.ctx.putImageData(snap.data, snap.rect[0], snap.rect[1]);
  }

  pushUndo(entry: UndoEntry): void {
    entry.id = this.undoSeq++;
    this.undoStack.push(entry);
    if (this.undoStack.length > 120) this.undoStack.shift();
    this.redoStack = [];
  }

  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoStack.length > 0; }

  undo(): void {
    const e = this.undoStack.pop();
    if (!e) return;
    this.applyUndo(e);
    this.redoStack.push(e);
    this.changed();
  }

  redo(): void {
    const e = this.redoStack.pop();
    if (!e) return;
    this.applyRedo(e);
    this.undoStack.push(e);
    this.changed();
  }

  historyList(): HistoryEntryInfo[] {
    return [...this.undoStack].reverse().map(e => ({ id: e.id!, name: e.name }));
  }

  /** time travel: walk undo/redo until the entry with `id` is at the top */
  travelTo(id: number): void {
    let guard = 0;
    while (this.undoStack.length && this.undoStack[this.undoStack.length - 1].id !== id && guard++ < 200) this.undo();
    if (this.undoStack.length && this.undoStack[this.undoStack.length - 1].id === id) return;
    guard = 0;
    while (this.redoStack.length && guard++ < 200) {
      const e = this.redoStack[this.redoStack.length - 1];
      this.redo();
      if (e.id === id) break;
    }
  }

  private layerById(id: number): Layer | undefined { return this.layers.find(l => l.id === id); }

  private applyUndo(e: UndoEntry): void {
    switch (e.kind) {
      case 'stroke': {
        const l = this.layerById(e.layerId);
        if (!l) break;
        if (e.target === 'mask') { if (l.maskCanvas) this.restoreRegionTo(l.maskContext(), e.before); }
        else this.restoreRegionTo(l.ctx, e.before);
        break;
      }
      case 'layer-add': {
        const l = this.layerById(e.layerId);
        if (l) {
          this.layers.splice(this.layers.indexOf(l), 1);
          if (this.activeLayerId === e.layerId) this.activeLayerId = this.layers[this.layers.length - 1]?.id ?? 1;
        }
        break;
      }
      case 'layer-remove': {
        if (e.unparented) {
          for (const id of e.unparented) { const k = this.layerById(id); if (k) k.parentId = e.layer.isGroup ? e.layer.id : null; }
        }
        this.layers.splice(Math.min(e.index, this.layers.length), 0, e.layer);
        break;
      }
      case 'layer-order': this.layers.sort((a, b) => e.before.indexOf(a.id) - e.before.indexOf(b.id)); break;
      case 'layer-props': {
        const l = this.layerById(e.layerId)!;
        l.visible = e.before.visible; l.opacity = e.before.opacity; l.blend = e.before.blend;
        l.alphaLock = e.before.alphaLock; l.clipped = e.before.clipped;
        break;
      }
      case 'layer-parent': {
        const l = this.layerById(e.layerId);
        if (!l) break;
        l.parentId = e.before;
        this.layers.sort((a, b) => e.beforeOrder.indexOf(a.id) - e.beforeOrder.indexOf(b.id));
        break;
      }
      case 'layer-mask': {
        const l = this.layerById(e.layerId);
        if (!l) break;
        l.setMaskCanvas(e.beforeMask);
        if (e.beforePix) l.ctx.putImageData(e.beforePix, 0, 0);
        break;
      }
      case 'doc-resize': this.applyResize(e.before.w, e.before.h, e.beforeSnaps); break;
    }
  }

  private applyRedo(e: UndoEntry): void {
    switch (e.kind) {
      case 'stroke': {
        const l = this.layerById(e.layerId);
        if (!l) break;
        if (e.target === 'mask') { if (l.maskCanvas) this.restoreRegionTo(l.maskContext(), e.after); }
        else this.restoreRegionTo(l.ctx, e.after);
        break;
      }
      case 'layer-add': {
        const l = this.layerById(e.layerId);
        if (!l) break;
        const idx = this.layers.indexOf(this.activeLayer) + 1;
        this.layers.splice(idx, 0, l);
        this.activeLayerId = l.id;
        break;
      }
      case 'layer-remove': {
        const idx = this.layers.indexOf(e.layer);
        if (idx !== -1) this.layers.splice(idx, 1);
        if (e.unparented) {
          for (const id of e.unparented) { const k = this.layerById(id); if (k) k.parentId = null; }
        }
        if (this.activeLayerId === e.layer.id) this.activeLayerId = this.layers[this.layers.length - 1]?.id ?? 1;
        break;
      }
      case 'layer-order': this.layers.sort((a, b) => e.after.indexOf(a.id) - e.after.indexOf(b.id)); break;
      case 'layer-props': {
        const l = this.layerById(e.layerId)!;
        l.visible = e.after.visible; l.opacity = e.after.opacity; l.blend = e.after.blend;
        l.alphaLock = e.after.alphaLock; l.clipped = e.after.clipped;
        break;
      }
      case 'layer-parent': {
        const l = this.layerById(e.layerId);
        if (!l) break;
        l.parentId = e.after;
        this.layers.sort((a, b) => e.afterOrder.indexOf(a.id) - e.afterOrder.indexOf(b.id));
        break;
      }
      case 'layer-mask': {
        const l = this.layerById(e.layerId);
        if (!l) break;
        l.setMaskCanvas(e.afterMask);
        if (e.afterPix) l.ctx.putImageData(e.afterPix, 0, 0);
        break;
      }
      case 'doc-resize': this.applyResize(e.after.w, e.after.h, e.afterSnaps); break;
    }
  }

  /** restore a captured region into an arbitrary 2d context (layer or mask) */
  private restoreRegionTo(target: CanvasRenderingContext2D, snap: { rect: [number, number, number, number]; data: ImageData }): void {
    target.putImageData(snap.data, snap.rect[0], snap.rect[1]);
  }

  private applyResize(w: number, h: number, snaps: Snap[]): void {
    this.width = w; this.height = h;
    for (const l of this.layers) {
      l.canvas.width = w; l.canvas.height = h;
      const snap = snaps.find(s => s.id === l.id);
      if (snap) l.ctx.drawImage(snap.canvas, 0, 0);
      const sm = snap?.mask ?? null;
      if (sm || l.maskCanvas) {
        const mc = document.createElement('canvas');
        mc.width = w; mc.height = h;
        if (sm) mc.getContext('2d')!.drawImage(sm, 0, 0);
        l.setMaskCanvas(sm ? mc : null);
      }
    }
    this.changed();
  }

  /** Resize canvas keeping existing content at top-left; undoable. */
  resizeCanvas(w: number, h: number): void {
    const beforeSnaps = this.layers.map(l => ({ id: l.id, canvas: cloneCanvas(l.canvas), mask: l.maskCanvas ? cloneCanvas(l.maskCanvas) : null }));
    const afterSnaps: Snap[] = [];
    this.width = w; this.height = h;
    for (const l of this.layers) {
      // capture the post-resize content BEFORE clearing, then repaint it
      const after = document.createElement('canvas');
      after.width = w; after.height = h;
      after.getContext('2d')!.drawImage(l.canvas, 0, 0);
      let maskSnap: HTMLCanvasElement | null = null;
      if (l.maskCanvas) {
        maskSnap = document.createElement('canvas');
        maskSnap.width = w; maskSnap.height = h;
        maskSnap.getContext('2d')!.drawImage(l.maskCanvas, 0, 0);
      }
      l.canvas.width = w; l.canvas.height = h;
      l.ctx.drawImage(after, 0, 0);
      if (maskSnap) {
        const mc = document.createElement('canvas');
        mc.width = w; mc.height = h;
        mc.getContext('2d')!.drawImage(maskSnap, 0, 0);
        l.setMaskCanvas(mc);
      }
      afterSnaps.push({ id: l.id, canvas: after, mask: maskSnap });
    }
    this.pushUndo({
      kind: 'doc-resize',
      before: { w: beforeSnaps[0].canvas.width, h: beforeSnaps[0].canvas.height },
      after: { w, h }, beforeSnaps, afterSnaps, name: 'Resize canvas',
    });
    this.changed();
  }

  /** add a raster layer mask (white = show all), undoable */
  addLayerMask(layer: Layer): void {
    if (layer.isGroup || layer.maskCanvas) return;
    const m = layer.ensureMask();
    this.pushUndo({ kind: 'layer-mask', layerId: layer.id, beforeMask: null, afterMask: cloneCanvas(m), beforePix: null, afterPix: null, name: 'Add layer mask' });
    this.changed();
  }

  /** remove the raster layer mask; `apply` bakes it into the layer pixels first */
  removeLayerMask(layer: Layer, apply: boolean): void {
    if (!layer.maskCanvas) return;
    const beforeMask = cloneCanvas(layer.maskCanvas);
    const beforePix = apply ? layer.ctx.getImageData(0, 0, this.width, this.height) : null;
    layer.deleteMask(apply);
    const afterPix = apply ? layer.ctx.getImageData(0, 0, this.width, this.height) : null;
    this.pushUndo({
      kind: 'layer-mask', layerId: layer.id, beforeMask, afterMask: null,
      beforePix, afterPix, name: apply ? 'Apply layer mask' : 'Discard layer mask',
    });
    this.changed();
  }

  /** Flatten visible layers to a fresh canvas (what gets exported). */
  flatten(): HTMLCanvasElement {
    const c = document.createElement('canvas');
    c.width = this.width; c.height = this.height;
    const ctx = c.getContext('2d')!;
    this.compositeList(ctx, this.layers);
    return c;
  }

  /** scratch canvas reused while compositing one frame */
  private clipScratch: HTMLCanvasElement | null = null;
  private clipScratchCtx: CanvasRenderingContext2D | null = null;
  /** per-depth scratch canvases for group subtree compositing */
  private groupScratchPool: HTMLCanvasElement[] = [];
  /** scratch for raster mask combination */
  private maskScratch: HTMLCanvasElement | null = null;
  private maskScratchCtx: CanvasRenderingContext2D | null = null;

  private sizedScratch(c: HTMLCanvasElement | null): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
    if (!c || c.width !== this.width || c.height !== this.height) {
      c = document.createElement('canvas');
      c.width = this.width; c.height = this.height;
    }
    return { canvas: c, ctx: c.getContext('2d')! };
  }

  /**
   * draw `list` (bottom → top) onto ctx.
   * Group layers composite their children (list order) into a per-depth
   * offscreen, then apply the group's opacity/blend/visibility.
   * Per-layer raster masks multiply alpha; clipped layers are masked to the
   * nearest visible non-clipped layer below WITHIN the same list (group scope).
   */
  private compositeList(
    ctx: CanvasRenderingContext2D, list: Layer[], depth = 0,
    extra?: { canvas: HTMLCanvasElement; layer: Layer; mode?: GlobalCompositeOperation; alpha?: number; passes?: { mode: GlobalCompositeOperation; alpha: number }[] },
  ): void {
    const passes = extra
      ? (extra.passes ?? [{ mode: extra.mode ?? 'source-over', alpha: extra.alpha ?? 1 }])
      : [];
    for (const l of list) {
      if (l.isGroup) {
        if (!l.visible) continue;
        const kids = list.filter(k => k.parentId === l.id);
        if (!kids.length) continue;
        const off = this.sizedScratch(this.groupScratchPool[depth] ?? null);
        this.groupScratchPool[depth] = off.canvas;
        off.ctx.clearRect(0, 0, this.width, this.height);
        this.compositeList(off.ctx, kids, depth + 1, extra && kids.includes(extra.layer) ? extra : undefined);
        ctx.save();
        ctx.globalAlpha = l.opacity;
        ctx.globalCompositeOperation = l.blend === 'normal' ? 'source-over' : l.blend;
        ctx.drawImage(off.canvas, 0, 0);
        ctx.restore();
        continue;
      }
      if (l.parentId != null) continue; // child handled inside its group
      if (!l.visible) continue;
      const isExtra = extra && extra.layer === l;
      const raw = isExtra ? extra!.canvas : l.canvas;
      let src: HTMLCanvasElement | null = raw;
      if (l.clipped) {
        src = this.maskSource(src, l, list);
        if (!src) continue;
      }
      if (l.maskCanvas) {
        src = this.maskCombine(src, l);
      }
      if (isExtra) {
        // stroke preview: support several composite passes (raster-mask paint
        // needs a source-over reveal pass and a destination-out hide pass)
        for (const p of passes) {
          if (p.alpha <= 0) continue;
          ctx.save();
          ctx.globalAlpha = p.alpha;
          ctx.globalCompositeOperation = p.mode;
          ctx.drawImage(src, 0, 0);
          ctx.restore();
        }
      } else {
        ctx.save();
        ctx.globalAlpha = l.opacity;
        ctx.globalCompositeOperation = l.blend === 'normal' ? 'source-over' : l.blend;
        ctx.drawImage(src, 0, 0);
        ctx.restore();
      }
    }
  }

  /** multiply `src` alpha by the layer's raster mask alpha */
  private maskCombine(src: HTMLCanvasElement, layer: Layer): HTMLCanvasElement {
    const s = this.sizedScratch(this.maskScratch);
    this.maskScratch = s.canvas;
    this.maskScratchCtx = s.ctx;
    s.ctx.clearRect(0, 0, this.width, this.height);
    s.ctx.drawImage(src, 0, 0);
    s.ctx.globalCompositeOperation = 'destination-in';
    s.ctx.drawImage(layer.maskCanvas!, 0, 0);
    s.ctx.globalCompositeOperation = 'source-over';
    return s.canvas;
  }

  /** mask `src` by the clip base (nearest visible non-clipped layer below `layer` in `list`); returns null to skip */
  private maskSource(src: HTMLCanvasElement, layer: Layer, list: Layer[]): HTMLCanvasElement | null {
    let base: Layer | null = null;
    for (let i = list.indexOf(layer) - 1; i >= 0; i--) {
      if (!list[i].isGroup && !list[i].clipped) { base = list[i]; break; }
    }
    if (!base || !base.visible) return null;
    const s = this.sizedScratch(this.clipScratch);
    this.clipScratch = s.canvas;
    this.clipScratchCtx = s.ctx;
    s.ctx.clearRect(0, 0, this.width, this.height);
    s.ctx.drawImage(src, 0, 0);
    s.ctx.globalCompositeOperation = 'destination-in';
    s.ctx.drawImage(base.canvas, 0, 0);
    s.ctx.globalCompositeOperation = 'source-over';
    return s.canvas;
  }

  /** composite onto a prepared 2d context (live view); optional stroke preview layer */
  composite(ctx: CanvasRenderingContext2D, extra?: { canvas: HTMLCanvasElement; layer: Layer; mode?: GlobalCompositeOperation; alpha?: number; passes?: { mode: GlobalCompositeOperation; alpha: number }[] }): void {
    ctx.clearRect(0, 0, this.width, this.height);
    this.compositeList(ctx, this.layers, 0, extra);
  }

  /** bucket fill on the active layer; returns replaced pixel count. Honors alpha lock (transparent pixels stay untouched). */
  bucketFill(x: number, y: number, color: [number, number, number, number], tolerance: number, contiguous: boolean): number {
    const l = this.activeLayer;
    const img = l.ctx.getImageData(0, 0, this.width, this.height);
    let count = 0;
    let origAlpha: Uint8ClampedArray | null = null;
    if (l.alphaLock) {
      origAlpha = new Uint8ClampedArray(this.width * this.height);
      for (let i = 3, j = 0; i < img.data.length; i += 4, j++) origAlpha[j] = img.data[i];
    }
    if (contiguous) {
      count = floodFill(img as unknown as Img, x, y, color, tolerance);
    } else {
      const si = ((Math.floor(y) * this.width) + Math.floor(x)) * 4;
      const tr = img.data[si], tg = img.data[si + 1], tb = img.data[si + 2], ta = img.data[si + 3];
      for (let i = 0; i < img.data.length; i += 4) {
        if (Math.abs(img.data[i] - tr) <= tolerance && Math.abs(img.data[i + 1] - tg) <= tolerance &&
          Math.abs(img.data[i + 2] - tb) <= tolerance && Math.abs(img.data[i + 3] - ta) <= tolerance) {
          img.data[i] = color[0]; img.data[i + 1] = color[1]; img.data[i + 2] = color[2]; img.data[i + 3] = color[3];
          count++;
        }
      }
    }
    if (origAlpha) {
      for (let i = 0, j = 0; i < img.data.length; i += 4, j++) {
        if (origAlpha[j] === 0) { img.data[i] = 0; img.data[i + 1] = 0; img.data[i + 2] = 0; img.data[i + 3] = 0; }
      }
    }
    l.ctx.putImageData(img, 0, 0);
    return count;
  }

  changed(): void { this.onChange?.(); }

  serialize(): string {
    return JSON.stringify({
      format: 'comfypaint-project', version: 2,
      name: this.name, width: this.width, height: this.height,
      activeLayerId: this.activeLayerId,
      selection: this.selectionPath ? pathToGeom(this.selectionPath) : null,
      layers: this.layers.map(l => ({
        id: l.id, name: l.name, visible: l.visible, opacity: l.opacity, blend: l.blend,
        locked: l.locked, alphaLock: l.alphaLock, clipped: l.clipped,
        isGroup: l.isGroup, parentId: l.parentId, expanded: l.expanded,
        maskDataUrl: l.maskToDataURL(), dataUrl: l.toDataURL(),
      })),
    });
  }

  static async loadProject(json: string): Promise<Document> {
    const o = JSON.parse(json);
    if (o.format !== 'comfypaint-project') throw new Error('not a ComfyPaint project file');
    const doc = new Document(o.width, o.height);
    doc.name = o.name ?? 'Untitled';
    doc.layers = [];
    layerSeq = 1;
    for (const lo of o.layers) {
      const l = new Layer(o.width, o.height, lo.name, lo.visible, lo.opacity, lo.blend, lo.locked);
      l.alphaLock = !!lo.alphaLock;
      l.clipped = !!lo.clipped;
      l.isGroup = !!lo.isGroup;
      l.parentId = lo.parentId ?? null;
      l.expanded = lo.expanded !== false;
      l.id = lo.id;
      layerSeq = Math.max(layerSeq, lo.id + 1);
      if (lo.maskDataUrl) {
        await new Promise<void>(res => {
          const img = new Image();
          img.onload = () => {
            l.ensureMask();
            l.maskContext().drawImage(img, 0, 0, o.width, o.height);
            res();
          };
          img.onerror = () => res();
          img.src = lo.maskDataUrl;
        });
      }
      await new Promise<void>(res => {
        const img = new Image();
        img.onload = () => { l.ctx.drawImage(img, 0, 0); res(); };
        img.onerror = () => res();
        img.src = lo.dataUrl;
      });
      doc.layers.push(l);
    }
    doc.activeLayerId = o.activeLayerId ?? doc.layers[doc.layers.length - 1]?.id ?? 0;
    if (o.selection) doc.selectionPath = geomToPath(o.selection as SelectionGeom);
    doc.undoStack = []; doc.redoStack = [];
    doc.changed();
    return doc;
  }
}
