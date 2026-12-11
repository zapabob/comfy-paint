import test from 'node:test';
import assert from 'node:assert/strict';
import { symmetryPoints, clampSegments, DEFAULT_SYMMETRY } from '../src/shared/symmetry.ts';
import {
  DEFAULT_PRESSURE_CURVE, sanitizeCurve, evalPressureCurve, gammaCurve,
} from '../src/shared/pressure.ts';
import { textureTile, mulberry32, TEXTURE_IDS, TEXTURE_TILE_SIZE } from '../src/shared/brushTexture.ts';

// ---- symmetry ---------------------------------------------------------------

test('symmetry vertical/horizontal mirror across the center', () => {
  const v = symmetryPoints({ ...DEFAULT_SYMMETRY, mode: 'vertical', cx: 100, cy: 50 }, 130, 40);
  assert.deepEqual(v, [[130, 40], [70, 40]]);
  const h = symmetryPoints({ ...DEFAULT_SYMMETRY, mode: 'horizontal', cx: 100, cy: 50 }, 130, 80);
  assert.deepEqual(h, [[130, 80], [130, 20]]);
});

test('symmetry quad yields 4 mirrored points', () => {
  const pts = symmetryPoints({ ...DEFAULT_SYMMETRY, mode: 'quad', cx: 50, cy: 50 }, 70, 30);
  assert.equal(pts.length, 4);
  assert.deepEqual(pts, [[70, 30], [30, 30], [70, 70], [30, 70]]);
});

test('symmetry off passes the point through', () => {
  assert.deepEqual(symmetryPoints(DEFAULT_SYMMETRY, 3, 9), [[3, 9]]);
});

test('radial symmetry: n rotations preserve distance from center', () => {
  const spec = { ...DEFAULT_SYMMETRY, mode: 'radial', cx: 0, cy: 0, segments: 6, mirror: false };
  const pts = symmetryPoints(spec, 10, 0);
  assert.equal(pts.length, 6);
  for (const [x, y] of pts) assert.ok(Math.abs(Math.hypot(x, y) - 10) < 1e-9, 'radius kept');
  const angles = pts.map(([x, y]) => Math.atan2(y, x)).sort((a, b) => a - b);
  for (let i = 1; i < angles.length; i++) {
    assert.ok(Math.abs(angles[i] - angles[i - 1] - Math.PI / 3) < 1e-9, 'even angle spacing');
  }
});

test('radial symmetry with mirror: mandala orbit has 2n unique points off-axis', () => {
  const spec = { ...DEFAULT_SYMMETRY, mode: 'radial', cx: 0, cy: 0, segments: 4, mirror: true };
  const pts = symmetryPoints(spec, 10 * Math.cos(Math.PI / 6), 10 * Math.sin(Math.PI / 6));
  assert.equal(pts.length, 8);
  const norm = deg => ((deg % 360) + 360) % 360;
  const deg = pts.map(([x, y]) => norm((Math.atan2(y, x) * 180) / Math.PI)).sort((a, b) => a - b);
  const expected = [30, 60, 120, 150, 210, 240, 300, 330];
  assert.equal(deg.length, expected.length);
  deg.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-6, `angle ${i}: ${v} ~ ${expected[i]}`));
  for (const [x, y] of pts) assert.ok(Math.abs(Math.hypot(x, y) - 10) < 1e-9, 'radius kept');
});

test('radial symmetry deduplicates points that land on the same spot', () => {
  const spec = { ...DEFAULT_SYMMETRY, mode: 'radial', cx: 0, cy: 0, segments: 8, mirror: true };
  const center = symmetryPoints(spec, 0, 0);
  assert.equal(center.length, 1, 'center collapses to one stamp');
  const axis = symmetryPoints(spec, 10, 0);
  const seen = new Set(axis.map(([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`));
  assert.equal(seen.size, axis.length, 'no exact duplicates');
});

test('segments are clamped to 2..24', () => {
  assert.equal(clampSegments(0), 2);
  assert.equal(clampSegments(999), 24);
  assert.equal(clampSegments(7.4), 7);
  const spec = { ...DEFAULT_SYMMETRY, mode: 'radial', cx: 0, cy: 0, segments: 1, mirror: false };
  assert.equal(symmetryPoints(spec, 5, 5).length, 2);
});

// ---- pressure curve ----------------------------------------------------------

test('default curve is identity', () => {
  for (const p of [0, 0.2, 0.5, 0.8, 1]) {
    assert.ok(Math.abs(evalPressureCurve(p, DEFAULT_PRESSURE_CURVE) - p) < 1e-9);
  }
});

test('gamma curve maps 0.5 input to 0.5^gamma', () => {
  const g2 = gammaCurve(2);
  assert.ok(Math.abs(evalPressureCurve(0.5, g2) - 0.25) < 1e-9);
  assert.ok(Math.abs(evalPressureCurve(1, g2) - 1) < 1e-9);
  const gHalf = gammaCurve(0.5);
  assert.ok(Math.abs(evalPressureCurve(0.25, gHalf) - 0.5) < 1e-9);
});

test('pressure evaluation clamps input and extrapolates flat outside points', () => {
  const curve = sanitizeCurve([{ in: 0.3, out: 0.1 }, { in: 0.7, out: 0.9 }]);
  assert.equal(evalPressureCurve(-0.5, curve), 0.1, 'below first point → first out');
  assert.equal(evalPressureCurve(1.5, curve), 0.9, 'above last point → last out');
  assert.ok(Math.abs(evalPressureCurve(0.5, curve) - 0.5) < 1e-9, 'midpoint interpolated');
});

test('sanitizeCurve sorts, dedupes and anchors endpoints', () => {
  const c = sanitizeCurve([{ in: 0.8, out: 0.4 }, { in: 0.2, out: 0.6 }, { in: 0.2, out: 0.55 }]);
  assert.deepEqual(c.points.map(p => p.in), [0, 0.2, 0.8, 1]);
  assert.equal(c.points[1].out, 0.55, 'last duplicate wins');
  assert.equal(c.points[0].in, 0);
  assert.equal(c.points[c.points.length - 1].in, 1);
});

test('non-finite values are rejected by sanitizeCurve', () => {
  const c = sanitizeCurve([{ in: 0.4, out: Number.NaN }, { in: 0.5, out: 0.3 }]);
  assert.deepEqual(c.points.map(p => p.in), [0, 0.5, 1]);
});

// ---- brush texture -----------------------------------------------------------

test('texture tiles are deterministic and in range', () => {
  for (const id of TEXTURE_IDS) {
    const a = textureTile(id, 32, 11);
    const b = textureTile(id, 32, 11);
    assert.equal(a.length, 32 * 32);
    assert.deepEqual(Array.from(a), Array.from(b), `${id} deterministic`);
    for (const v of a) assert.ok(v >= 0 && v <= 255, `${id} range`);
  }
});

test('different seeds give different noise tiles', () => {
  const a = textureTile('noise', 32, 1);
  const b = textureTile('noise', 32, 2);
  assert.notDeepEqual(Array.from(a), Array.from(b));
});

test('none texture keeps full ink everywhere', () => {
  const t = textureTile('none', 16, 3);
  assert.deepEqual(Array.from(t), Array(16 * 16).fill(255));
});

test('canvas weave repeats with a 16px period', () => {
  const s = 48;
  const t = textureTile('canvas', s, 5);
  for (let y = 0; y < s; y++) {
    for (let x = 0; x + 16 < s; x++) {
      assert.equal(t[y * s + x], t[y * s + x + 16], `weave period at ${x},${y}`);
    }
  }
});

test('fibers are horizontally correlated (rows differ from columns)', () => {
  const s = 32;
  const t = textureTile('fibers', s, 9);
  // compare variability along x within a row vs along y within a column
  const rowVar = variance(Array.from(t.subarray(0, s)));
  const colVar = variance(Array.from(t).filter((_, i) => i % s === 0));
  assert.ok(rowVar <= colVar + 1e-9, 'row streaks are smoother than column jumps');
});

test('mulberry32 produces a reproducible sequence in [0,1)', () => {
  const r1 = mulberry32(42);
  const seq1 = [r1(), r1(), r1()];
  const r2 = mulberry32(42);
  assert.deepEqual(seq1, [r2(), r2(), r2()]);
  for (const v of seq1) assert.ok(v >= 0 && v < 1);
});

function variance(values) {
  const n = values.length;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  return values.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
}
