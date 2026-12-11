// Procedural brush texture tiles (DOM-free, unit-testable).
// A tile is size*size alpha multipliers in 0..255 (255 = keep full ink).
// The renderer punches the tile through each stamp (destination-out), so the
// brush tip takes on the texture pattern — noise, fibers, chalk, canvas weave.

export type TextureId = 'none' | 'noise' | 'fibers' | 'chalk' | 'canvas';

export const TEXTURE_IDS: TextureId[] = ['none', 'noise', 'fibers', 'chalk', 'canvas'];

export const TEXTURE_TILE_SIZE = 64;

/** deterministic PRNG (mulberry32) */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function textureTile(id: TextureId, size: number = TEXTURE_TILE_SIZE, seed: number = 7): Uint8Array {
  const s = Math.max(2, Math.floor(size));
  const tile = new Uint8Array(s * s).fill(255);
  if (id === 'none') return tile;
  const rng = mulberry32(seed >>> 0);
  if (id === 'noise') {
    for (let i = 0; i < tile.length; i++) {
      if (rng() < 0.34) tile[i] = 255 - Math.floor(rng() * 225);
    }
    return tile;
  }
  if (id === 'fibers') {
    for (let y = 0; y < s; y++) {
      // per-row streak brightness (horizontally dragged bristles)
      const rr = mulberry32(((seed >>> 0) ^ Math.imul(y + 1, 0x9e3779b1)) >>> 0);
      const row = rr();
      for (let x = 0; x < s; x++) {
        const fine = rng();
        const v = 255 - Math.round((row * 0.55 + fine * 0.45) * 190 * (0.35 + 0.65 * rr()));
        tile[y * s + x] = Math.max(0, Math.min(255, v));
      }
    }
    return tile;
  }
  if (id === 'chalk') {
    const block = 8;
    for (let by = 0; by < s; by += block) {
      for (let bx = 0; bx < s; bx += block) {
        const density = rng();
        for (let y = by; y < Math.min(by + block, s); y++) {
          for (let x = bx; x < Math.min(bx + block, s); x++) {
            const fine = rng();
            const v = 255 - Math.round(density * 120 + fine * 95);
            tile[y * s + x] = Math.max(0, Math.min(255, v));
          }
        }
      }
    }
    return tile;
  }
  // canvas weave: 16px-period warp/weft grid (exact period via lookup table)
  const period = 16;
  const warp = new Float64Array(period);
  const weft = new Float64Array(period);
  for (let i = 0; i < period; i++) {
    warp[i] = 0.5 + 0.5 * Math.sin((i * 2 * Math.PI) / period);
    weft[i] = 0.5 + 0.5 * Math.cos((i * 2 * Math.PI) / period);
  }
  const depth = 150;
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const v = 255 - Math.round(depth * warp[x % period] * weft[y % period]);
      tile[y * s + x] = Math.max(0, Math.min(255, v));
    }
  }
  return tile;
}
