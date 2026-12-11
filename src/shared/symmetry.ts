// Symmetry transforms for the brush engine (DOM-free, unit-testable).
// Modes: off / vertical / horizontal / quad (axis mirrors) / radial
// (rotational symmetry with optional per-sector mirroring = mandala).

export type SymmetryMode = 'off' | 'vertical' | 'horizontal' | 'quad' | 'radial';

export interface SymmetrySpec {
  mode: SymmetryMode;
  /** symmetry center in document coordinates */
  cx: number;
  cy: number;
  /** radial mode: rotational segments (2..24) */
  segments: number;
  /** radial mode: mirror every sector as well (mandala) */
  mirror: boolean;
}

export const SYMMETRY_MIN_SEGMENTS = 2;
export const SYMMETRY_MAX_SEGMENTS = 24;

export const DEFAULT_SYMMETRY: SymmetrySpec = {
  mode: 'off', cx: 0, cy: 0, segments: 8, mirror: true,
};

export function clampSegments(n: number): number {
  if (!Number.isFinite(n)) return SYMMETRY_MIN_SEGMENTS;
  return Math.max(SYMMETRY_MIN_SEGMENTS, Math.min(SYMMETRY_MAX_SEGMENTS, Math.round(n)));
}

/** all stamp positions for one input point; the original point is always first */
export function symmetryPoints(spec: SymmetrySpec, x: number, y: number): [number, number][] {
  const { mode, cx, cy } = spec;
  if (mode === 'vertical') return [[x, y], [2 * cx - x, y]];
  if (mode === 'horizontal') return [[x, y], [x, 2 * cy - y]];
  if (mode === 'quad') return [[x, y], [2 * cx - x, y], [x, 2 * cy - y], [2 * cx - x, 2 * cy - y]];
  if (mode === 'radial') {
    const seg = clampSegments(spec.segments);
    const dx = x - cx, dy = y - cy;
    const r = Math.hypot(dx, dy);
    const base = Math.atan2(dy, dx);
    const step = (Math.PI * 2) / seg;
    const pts: [number, number][] = [];
    for (let k = 0; k < seg; k++) {
      const a = base + k * step;
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      if (spec.mirror) {
        // mirror the rotated copy inside its own sector (across the sector's
        // center axis φ = k·step + step/2): m = 2φ − a = (k+1)·step − base
        const m = (k + 1) * step - base;
        pts.push([cx + r * Math.cos(m), cy + r * Math.sin(m)]);
      }
    }
    // drop coincident duplicates (axis-aligned input points / center point)
    const out: [number, number][] = [];
    outer: for (const p of pts) {
      for (const q of out) {
        const ddx = p[0] - q[0], ddy = p[1] - q[1];
        if (ddx * ddx + ddy * ddy < 1e-9) continue outer;
      }
      out.push(p);
    }
    return out;
  }
  return [[x, y]]; // off
}
