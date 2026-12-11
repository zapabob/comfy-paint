// Brush engine: stamp-based strokes with pressure, flow, hardness, spacing,
// jitter, grain, texture and stabilizer. Strokes render to a scratch canvas
// which the document compositor previews over the active layer.
import { SymmetrySpec, symmetryPoints } from '../shared/symmetry.js';
import { textureTile, TextureId, TEXTURE_TILE_SIZE } from '../shared/brushTexture.js';

export interface BrushDef {
  id: string;
  name: string;
  /** stamp core hardness 0..1 */
  hardness: number;
  /** per-stamp alpha multiplier 0..1 */
  flow: number;
  /** stamp spacing as fraction of size */
  spacing: number;
  /** random position jitter as fraction of size */
  jitter: number;
  /** per-stamp grain speckle 0..1 */
  grain: number;
  /** pressure scales size */
  sizePressure: boolean;
  /** pressure scales opacity */
  opacityPressure: boolean;
  /** eraser mode stamps remove instead of paint */
  eraser?: boolean;
  /** screentone dots pattern */
  tone?: boolean;
}

export const BRUSHES: BrushDef[] = [
  { id: 'pen', name: 'Pen', hardness: 1, flow: 0.9, spacing: 0.06, jitter: 0, grain: 0, sizePressure: true, opacityPressure: true },
  { id: 'pencil', name: 'Pencil', hardness: 0.82, flow: 0.75, spacing: 0.05, jitter: 0.06, grain: 0.35, sizePressure: true, opacityPressure: true },
  { id: 'ink', name: 'Inking Pen', hardness: 1, flow: 1, spacing: 0.03, jitter: 0, grain: 0, sizePressure: true, opacityPressure: false },
  { id: 'airbrush', name: 'Airbrush', hardness: 0.04, flow: 0.06, spacing: 0.02, jitter: 0.02, grain: 0, sizePressure: true, opacityPressure: true },
  { id: 'soft', name: 'Soft Round', hardness: 0.35, flow: 0.35, spacing: 0.06, jitter: 0, grain: 0, sizePressure: true, opacityPressure: true },
  { id: 'watercolor', name: 'Watercolor', hardness: 0.12, flow: 0.09, spacing: 0.045, jitter: 0.12, grain: 0.12, sizePressure: true, opacityPressure: true },
  { id: 'marker', name: 'Marker', hardness: 0.95, flow: 0.4, spacing: 0.09, jitter: 0, grain: 0, sizePressure: false, opacityPressure: false },
  { id: 'glow', name: 'Glow', hardness: 0.02, flow: 0.04, spacing: 0.02, jitter: 0.03, grain: 0, sizePressure: true, opacityPressure: false },
  { id: 'tone', name: 'Screentone', hardness: 1, flow: 1, spacing: 0.12, jitter: 0, grain: 0, sizePressure: true, opacityPressure: false, tone: true },
  { id: 'eraser', name: 'Eraser', hardness: 0.7, flow: 0.6, spacing: 0.05, jitter: 0, grain: 0, sizePressure: true, opacityPressure: true, eraser: true },
  { id: 'eraser-hard', name: 'Hard Eraser', hardness: 1, flow: 1, spacing: 0.04, jitter: 0, grain: 0, sizePressure: true, opacityPressure: false, eraser: true },
];

export interface StrokeOptions {
  brush: BrushDef;
  size: number;
  opacity: number;      // master opacity 0..1
  color: [number, number, number]; // rgb
  smoothing: number;    // stabilizer 0..0.95
  pressureEnabled: boolean;
  /** symmetry placement (off / axis mirrors / radial mandala) */
  symmetry: SymmetrySpec;
  /** alpha texture punched through every stamp ('none' = plain) */
  texture?: TextureId;
  /** texture strength 0..1 (fraction of ink removed by dark tile areas) */
  textureStrength?: number;
}

/** one stamp = radial gradient disc (with hardness, grain, tone pattern) */
export function stamp(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, o: StrokeOptions, pressure: number, rnd: () => number): void {
  const b = o.brush;
  const pressureScale = o.pressureEnabled && o.brush.sizePressure ? (0.25 + 0.75 * pressure) : 1;
  const r = Math.max(0.5, (size * pressureScale) / 2);
  const alphaScale = o.pressureEnabled && o.brush.opacityPressure ? (0.15 + 0.85 * pressure) : 1;
  const alpha = Math.max(0, Math.min(1, b.flow * alphaScale));

  const jx = b.jitter ? (rnd() * 2 - 1) * b.jitter * r : 0;
  const jy = b.jitter ? (rnd() * 2 - 1) * b.jitter * r : 0;
  const px = x + jx, py = y + jy;

  const draw = (cx: number, cy: number) => {
    if (b.tone) {
      stampTone(ctx, cx, cy, r, o, alpha, rnd);
      return;
    }
    const [cr, cg, cb] = o.color;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    const inner = `rgba(${cr},${cg},${cb},${alpha})`;
    const outerStop = 0.2 + 0.8 * b.hardness;
    const outer = `rgba(${cr},${cg},${cb},0)`;
    g.addColorStop(0, inner);
    g.addColorStop(outerStop, inner.replace(/[\d.]+\)$/, `${alpha * 0.95})`));
    g.addColorStop(1, outer);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    if (b.grain > 0) {
      // punch speckles
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      const speckles = Math.round(b.grain * 40 * (r / 6));
      for (let i = 0; i < speckles; i++) {
        const a = rnd() * Math.PI * 2;
        const d = rnd() * r;
        ctx.fillStyle = `rgba(0,0,0,${b.grain * alpha * 0.8})`;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, Math.max(0.4, r * 0.04), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    if (o.texture && o.texture !== 'none' && (o.textureStrength ?? 0.6) > 0) {
      // punch the texture tile through the stamp (fixed 64px scale, tiled)
      const strength = Math.max(0, Math.min(1, o.textureStrength ?? 0.6));
      const tex = getTextureCanvas(o.texture);
      const ts = TEXTURE_TILE_SIZE;
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.globalAlpha = strength;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.clip();
      const x0 = Math.floor((cx - r) / ts) * ts;
      const y0 = Math.floor((cy - r) / ts) * ts;
      for (let ty = y0; ty < cy + r; ty += ts) {
        for (let tx = x0; tx < cx + r; tx += ts) ctx.drawImage(tex, tx, ty, ts, ts);
      }
      ctx.restore();
    }
  };

  for (const [sx, sy] of symmetryPoints(o.symmetry, px, py)) draw(sx, sy);
}

/** halftone dot stamp (manga screentone) */
function stampTone(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, o: StrokeOptions, alpha: number, rnd: () => number): void {
  const [cr, cg, cb] = o.color;
  const cell = Math.max(3, r / 2);
  ctx.fillStyle = `rgba(${cr},${cg},${cb},${alpha})`;
  const gx0 = Math.floor((x - r) / cell) * cell;
  const gy0 = Math.floor((y - r) / cell) * cell;
  for (let gy = gy0; gy <= y + r; gy += cell) {
    for (let gx = gx0; gx <= x + r; gx += cell) {
      const dx = gx + cell / 2 - x, dy = gy + cell / 2 - y;
      if (dx * dx + dy * dy <= r * r) {
        const dot = cell * 0.38;
        ctx.beginPath();
        ctx.arc(gx + cell / 2, gy + cell / 2, dot, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

// texture tile canvases are built once per texture id (white pixels whose
// alpha channel carries the procedural mask)
const textureCanvases = new Map<TextureId, HTMLCanvasElement>();
function getTextureCanvas(id: TextureId): HTMLCanvasElement {
  let c = textureCanvases.get(id);
  if (!c) {
    const tile = textureTile(id);
    c = document.createElement('canvas');
    c.width = TEXTURE_TILE_SIZE; c.height = TEXTURE_TILE_SIZE;
    const tctx = c.getContext('2d')!;
    const img = tctx.createImageData(TEXTURE_TILE_SIZE, TEXTURE_TILE_SIZE);
    for (let i = 0; i < tile.length; i++) {
      img.data[i * 4] = 255; img.data[i * 4 + 1] = 255; img.data[i * 4 + 2] = 255;
      img.data[i * 4 + 3] = tile[i];
    }
    tctx.putImageData(img, 0, 0);
    textureCanvases.set(id, c);
  }
  return c;
}

export class StrokeEngine {
  private lastX = 0;
  private lastY = 0;
  private smoothedX = 0;
  private smoothedY = 0;
  private carry = 0;
  private started = false;

  reset(): void { this.started = false; this.carry = 0; }

  /** advance the stroke; stamps into ctx along the smoothed path */
  to(ctx: CanvasRenderingContext2D, x: number, y: number, o: StrokeOptions, pressure: number, rnd: () => number = Math.random): void {
    if (!this.started) {
      this.started = true;
      this.smoothedX = x; this.smoothedY = y;
      this.lastX = x; this.lastY = y;
      this.carry = 0;
      stamp(ctx, x, y, o.size, o, pressure, rnd);
      return;
    }
    const s = 1 - o.smoothing; // smoothing 0..0.95 → lerp factor
    this.smoothedX += (x - this.smoothedX) * s;
    this.smoothedY += (y - this.smoothedY) * s;
    const dx = this.smoothedX - this.lastX;
    const dy = this.smoothedY - this.lastY;
    let d = Math.hypot(dx, dy);
    if (d < 0.01) return;
    const step = Math.max(1, o.size * o.brush.spacing);
    let need = step - this.carry;
    let pos = 0;
    let guard = 0;
    while (d >= need && guard++ < 4000) {
      pos += need;
      stamp(ctx, this.lastX + dx * (pos / d), this.lastY + dy * (pos / d), o.size, o, pressure, rnd);
      d -= need;
      this.carry = 0;
      need = step;
    }
    this.carry += d;
    this.lastX = this.smoothedX; this.lastY = this.smoothedY;
  }

  end(): void { this.started = false; this.carry = 0; }
}
