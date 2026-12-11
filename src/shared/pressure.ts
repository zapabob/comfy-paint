// Pen pressure curve mapping (DOM-free, unit-testable).
// A curve is a sorted list of control points over normalized input 0..1 →
// output 0..1; evaluation is piecewise-linear between control points.
// The renderer maps hardware pressure through this curve before it reaches
// the brush engine (クリスタ-style 筆圧カーブ).

export interface PressurePoint { in: number; out: number }
export interface PressureCurve { points: PressurePoint[] }

/** identity curve */
export const DEFAULT_PRESSURE_CURVE: PressureCurve = {
  points: [{ in: 0, out: 0 }, { in: 0.5, out: 0.5 }, { in: 1, out: 1 }],
};

/** clamp, sort and anchor a control-point list; endpoints forced to (0,·)/(1,·) */
export function sanitizeCurve(raw: PressurePoint[]): PressureCurve {
  const pts = raw
    .filter(p => Number.isFinite(p.in) && Number.isFinite(p.out))
    .map(p => ({ in: Math.max(0, Math.min(1, p.in)), out: Math.max(0, Math.min(1, p.out)) }))
    .sort((a, b) => a.in - b.in);
  // drop duplicates on the same input (keep the last)
  const dedup: PressurePoint[] = [];
  for (const p of pts) {
    const prev = dedup[dedup.length - 1];
    if (prev && Math.abs(prev.in - p.in) < 1e-6) dedup[dedup.length - 1] = p;
    else dedup.push(p);
  }
  if (dedup.length === 0 || dedup[0].in > 0) dedup.unshift({ in: 0, out: dedup.length ? dedup[0].out : 0.5 });
  if (dedup[dedup.length - 1].in < 1) dedup.push({ in: 1, out: dedup[dedup.length - 1].out });
  return { points: dedup };
}

export function evalPressureCurve(p: number, curve: PressureCurve): number {
  const pts = curve.points.length >= 2 ? curve.points : DEFAULT_PRESSURE_CURVE.points;
  const x = Math.max(0, Math.min(1, Number.isFinite(p) ? p : 0.5));
  if (x <= pts[0].in) return pts[0].out;
  if (x >= pts[pts.length - 1].in) return pts[pts.length - 1].out;
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i].in) {
      const a = pts[i - 1], b = pts[i];
      const t = (x - a.in) / Math.max(1e-9, b.in - a.in);
      return a.out + (b.out - a.out) * t;
    }
  }
  return pts[pts.length - 1].out;
}

/** sample a power curve p^gamma into control points (for presets/sliders) */
export function gammaCurve(gamma: number): PressureCurve {
  const g = Number.isFinite(gamma) ? Math.max(0.1, Math.min(5, gamma)) : 1;
  const pts: PressurePoint[] = [];
  for (const x of [0, 0.25, 0.5, 0.75, 1]) pts.push({ in: x, out: Math.pow(x, g) });
  return { points: pts };
}
