// Pure pixel operations. Framework-free so node:test can verify them without a GUI.
export interface Img {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export function makeImg(width: number, height: number, rgba = [0, 0, 0, 0]): Img {
  const data = new Uint8ClampedArray(width * height * 4);
  if (rgba[3] !== 0 || rgba[0] !== 0 || rgba[1] !== 0 || rgba[2] !== 0) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = rgba[0]; data[i + 1] = rgba[1]; data[i + 2] = rgba[2]; data[i + 3] = rgba[3];
    }
  }
  return { data, width, height };
}

export function cloneImg(img: Img): Img {
  return { data: new Uint8ClampedArray(img.data), width: img.width, height: img.height };
}

function clamp255(v: number): number { return v < 0 ? 0 : v > 255 ? 255 : v; }

/** Sliding-window box blur, separable. premultiplied alpha to avoid dark halos. */
export function boxBlur(src: Img, radius: number, passes = 3): Img {
  const { width: w, height: h } = src;
  if (radius < 1) return cloneImg(src);
  // premultiply
  const pm = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = src.data[i * 4 + 3] / 255;
    pm[i * 4] = src.data[i * 4] * a;
    pm[i * 4 + 1] = src.data[i * 4 + 1] * a;
    pm[i * 4 + 2] = src.data[i * 4 + 2] * a;
    pm[i * 4 + 3] = src.data[i * 4 + 3];
  }
  let buf = pm;
  let tmp = new Float32Array(pm.length);
  for (let p = 0; p < passes; p++) {
    // horizontal
    for (let y = 0; y < h; y++) {
      const row = y * w * 4;
      let r = 0, g = 0, b = 0, a = 0, cnt = 0;
      for (let x = -radius; x <= radius; x++) {
        const xi = Math.min(w - 1, Math.max(0, x)) * 4 + row;
        r += buf[xi]; g += buf[xi + 1]; b += buf[xi + 2]; a += buf[xi + 3]; cnt++;
      }
      for (let x = 0; x < w; x++) {
        const oi = row + x * 4;
        tmp[oi] = r / cnt; tmp[oi + 1] = g / cnt; tmp[oi + 2] = b / cnt; tmp[oi + 3] = a / cnt;
        const addX = Math.min(w - 1, x + radius + 1) * 4 + row;
        const subX = Math.max(0, x - radius) * 4 + row;
        r += buf[addX] - buf[subX];
        g += buf[addX + 1] - buf[subX + 1];
        b += buf[addX + 2] - buf[subX + 2];
        a += buf[addX + 3] - buf[subX + 3];
      }
    }
    // vertical
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0, cnt = 0;
      for (let y = -radius; y <= radius; y++) {
        const yi = Math.min(h - 1, Math.max(0, y)) * w * 4 + x * 4;
        r += tmp[yi]; g += tmp[yi + 1]; b += tmp[yi + 2]; a += tmp[yi + 3]; cnt++;
      }
      for (let y = 0; y < h; y++) {
        const oi = y * w * 4 + x * 4;
        buf[oi] = r / cnt; buf[oi + 1] = g / cnt; buf[oi + 2] = b / cnt; buf[oi + 3] = a / cnt;
        const addY = Math.min(h - 1, y + radius + 1) * w * 4 + x * 4;
        const subY = Math.max(0, y - radius) * w * 4 + x * 4;
        r += tmp[addY] - tmp[subY];
        g += tmp[addY + 1] - tmp[subY + 1];
        b += tmp[addY + 2] - tmp[subY + 2];
        a += tmp[addY + 3] - tmp[subY + 3];
      }
    }
    const swap = buf; buf = tmp; tmp = swap;
  }
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = buf[i * 4 + 3] / 255;
    const ia = a === 0 ? 0 : 1 / a;
    out[i * 4] = clamp255(buf[i * 4] * ia);
    out[i * 4 + 1] = clamp255(buf[i * 4 + 1] * ia);
    out[i * 4 + 2] = clamp255(buf[i * 4 + 2] * ia);
    out[i * 4 + 3] = clamp255(buf[i * 4 + 3]);
  }
  return { data: out, width: w, height: h };
}

export function gaussianBlur(src: Img, radius: number): Img {
  return boxBlur(src, Math.max(1, Math.round(radius / 2)), 3);
}

export function unsharpMask(src: Img, amount = 0.8, radius = 2): Img {
  const blurred = gaussianBlur(src, radius);
  const out = cloneImg(src);
  for (let i = 0; i < out.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const s = src.data[i + c];
      out.data[i + c] = clamp255(s + amount * (s - blurred.data[i + c]));
    }
  }
  return out;
}

export function sharpen(src: Img, amount = 0.5): Img { return unsharpMask(src, amount, 1); }

export function invert(src: Img): Img {
  const out = cloneImg(src);
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 255 - out.data[i];
    out.data[i + 1] = 255 - out.data[i + 1];
    out.data[i + 2] = 255 - out.data[i + 2];
  }
  return out;
}

export function grayscale(src: Img): Img {
  const out = cloneImg(src);
  for (let i = 0; i < out.data.length; i += 4) {
    const l = 0.2126 * out.data[i] + 0.7152 * out.data[i + 1] + 0.0722 * out.data[i + 2];
    out.data[i] = out.data[i + 1] = out.data[i + 2] = l;
  }
  return out;
}

export function sepia(src: Img): Img {
  const out = cloneImg(src);
  for (let i = 0; i < out.data.length; i += 4) {
    const r = out.data[i], g = out.data[i + 1], b = out.data[i + 2];
    out.data[i] = clamp255(0.393 * r + 0.769 * g + 0.189 * b);
    out.data[i + 1] = clamp255(0.349 * r + 0.686 * g + 0.168 * b);
    out.data[i + 2] = clamp255(0.272 * r + 0.534 * g + 0.131 * b);
  }
  return out;
}

export function brightnessContrast(src: Img, brightness = 0, contrast = 0): Img {
  const out = cloneImg(src);
  const c = Math.tan(((contrast + 1) * Math.PI) / 4); // -1..1 -> 0..inf-ish
  for (let i = 0; i < out.data.length; i += 4) {
    for (let k = 0; k < 3; k++) {
      let v = out.data[i + k] + brightness * 255;
      v = (v - 128) * c + 128;
      out.data[i + k] = clamp255(v);
    }
  }
  return out;
}

export function hueSaturation(src: Img, hueDeg = 0, satMul = 1, lightMul = 1): Img {
  const out = cloneImg(src);
  const cos = Math.cos((hueDeg * Math.PI) / 180);
  const sin = Math.sin((hueDeg * Math.PI) / 180);
  // hue rotation matrix + saturation
  const m = [
    0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928,
    0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.140, 0.072 - cos * 0.072 - sin * 0.283,
    0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072,
  ];
  for (let i = 0; i < out.data.length; i += 4) {
    const r = out.data[i], g = out.data[i + 1], b = out.data[i + 2];
    let nr = m[0] * r + m[1] * g + m[2] * b;
    let ng = m[3] * r + m[4] * g + m[5] * b;
    let nb = m[6] * r + m[7] * g + m[8] * b;
    nr = (nr - 128) * satMul + 128; ng = (ng - 128) * satMul + 128; nb = (nb - 128) * satMul + 128;
    out.data[i] = clamp255((nr - 128) * lightMul + 128);
    out.data[i + 1] = clamp255((ng - 128) * lightMul + 128);
    out.data[i + 2] = clamp255((nb - 128) * lightMul + 128);
  }
  return out;
}

export function posterize(src: Img, levels = 4): Img {
  const out = cloneImg(src);
  const step = 255 / Math.max(1, levels - 1);
  for (let i = 0; i < out.data.length; i += 4) {
    for (let k = 0; k < 3; k++) out.data[i + k] = Math.round(Math.round(out.data[i + k] / step) * step);
  }
  return out;
}

export function pixelate(src: Img, size = 8): Img {
  const out = cloneImg(src);
  const { width: w, height: h } = src;
  for (let by = 0; by < h; by += size) {
    for (let bx = 0; bx < w; bx += size) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = by; y < Math.min(by + size, h); y++) {
        for (let x = bx; x < Math.min(bx + size, w); x++) {
          const i = (y * w + x) * 4;
          r += src.data[i]; g += src.data[i + 1]; b += src.data[i + 2]; a += src.data[i + 3]; n++;
        }
      }
      r /= n; g /= n; b /= n; a /= n;
      for (let y = by; y < Math.min(by + size, h); y++) {
        for (let x = bx; x < Math.min(bx + size, w); x++) {
          const i = (y * w + x) * 4;
          out.data[i] = r; out.data[i + 1] = g; out.data[i + 2] = b; out.data[i + 3] = a;
        }
      }
    }
  }
  return out;
}

/** deterministic rng (LCG) so tests are reproducible */
function lcg(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

export function noise(src: Img, amount = 0.2, seed = 42): Img {
  const out = cloneImg(src);
  const rng = lcg(seed);
  for (let i = 0; i < out.data.length; i += 4) {
    const n = (rng() * 2 - 1) * amount * 255;
    for (let k = 0; k < 3; k++) out.data[i + k] = clamp255(out.data[i + k] + n);
  }
  return out;
}

export function vignette(src: Img, amount = 0.5): Img {
  const out = cloneImg(src);
  const { width: w, height: h } = src;
  const cx = w / 2, cy = h / 2;
  const maxD = Math.hypot(cx, cy);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const d = Math.hypot(x - cx, y - cy) / maxD;
      const f = 1 - amount * Math.pow(Math.max(0, d - 0.4) / 0.6, 2);
      for (let k = 0; k < 3; k++) out.data[i + k] = clamp255(out.data[i + k] * f);
    }
  }
  return out;
}

export function threshold(src: Img, t = 128): Img {
  const out = grayscale(src);
  for (let i = 0; i < out.data.length; i += 4) {
    const v = out.data[i] >= t ? 255 : 0;
    out.data[i] = out.data[i + 1] = out.data[i + 2] = v;
    out.data[i + 3] = out.data[i + 3] === 0 ? 0 : 255;
  }
  return out;
}

/** Flood fill with tolerance; contiguous region only. Returns replaced pixel count. Mutates `out`. */
export function floodFill(img: Img, sx: number, sy: number, fill: [number, number, number, number], tolerance = 32): number {
  const { width: w, height: h, data } = img;
  sx = Math.floor(sx); sy = Math.floor(sy);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return 0;
  const si = (sy * w + sx) * 4;
  const tr = data[si], tg = data[si + 1], tb = data[si + 2], ta = data[si + 3];
  const match = (i: number) =>
    Math.abs(data[i] - tr) <= tolerance && Math.abs(data[i + 1] - tg) <= tolerance &&
    Math.abs(data[i + 2] - tb) <= tolerance && Math.abs(data[i + 3] - ta) <= tolerance;
  const visited = new Uint8Array(w * h);
  const stack: number[] = [sx, sy];
  let count = 0;
  while (stack.length) {
    const y = stack.pop()!, x = stack.pop()!;
    const pi = y * w + x;
    if (visited[pi]) continue;
    visited[pi] = 1;
    const i = pi * 4;
    if (!match(i)) continue;
    data[i] = fill[0]; data[i + 1] = fill[1]; data[i + 2] = fill[2]; data[i + 3] = fill[3];
    count++;
    if (x > 0) stack.push(x - 1, y);
    if (x < w - 1) stack.push(x + 1, y);
    if (y > 0) stack.push(x, y - 1);
    if (y < h - 1) stack.push(x, y + 1);
  }
  return count;
}

/** Resize with bilinear sampling (canvas-free, deterministic). */
export function resizeBilinear(src: Img, nw: number, nh: number): Img {
  const out = new Uint8ClampedArray(nw * nh * 4);
  const { width: w, height: h, data } = src;
  for (let y = 0; y < nh; y++) {
    const gy = ((y + 0.5) * h) / nh - 0.5;
    const y0 = Math.max(0, Math.floor(gy)), y1 = Math.min(h - 1, y0 + 1), fy = gy - y0;
    for (let x = 0; x < nw; x++) {
      const gx = ((x + 0.5) * w) / nw - 0.5;
      const x0 = Math.max(0, Math.floor(gx)), x1 = Math.min(w - 1, x0 + 1), fx = gx - x0;
      const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4, i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
      const oi = (y * nw + x) * 4;
      for (let k = 0; k < 4; k++) {
        const top = data[i00 + k] * (1 - fx) + data[i10 + k] * fx;
        const bot = data[i01 + k] * (1 - fx) + data[i11 + k] * fx;
        out[oi + k] = top * (1 - fy) + bot * fy;
      }
    }
  }
  return { data: out, width: nw, height: nh };
}

export function flipImg(src: Img, horizontal: boolean): Img {
  const out = makeImg(src.width, src.height);
  const { width: w, height: h, data } = src;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = horizontal ? (y * w + (w - 1 - x)) * 4 : ((h - 1 - y) * w + x) * 4;
      const di = (y * w + x) * 4;
      out.data[di] = data[si]; out.data[di + 1] = data[si + 1]; out.data[di + 2] = data[si + 2]; out.data[di + 3] = data[si + 3];
    }
  }
  return out;
}

export function rotate90(src: Img, times = 1): Img {
  let cur = src;
  for (let t = 0; t < ((times % 4) + 4) % 4; t++) {
    const { width: w, height: h, data } = cur;
    const nw = h, nh = w;
    const out = new Uint8ClampedArray(nw * nh * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const si = (y * w + x) * 4;
        const dx = h - 1 - y, dy = x; // 90 CW
        const di = (dy * nw + dx) * 4;
        out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = data[si + 3];
      }
    }
    cur = { data: out, width: nw, height: nh };
  }
  return cur;
}
