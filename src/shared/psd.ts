// Photoshop-compatible PSD writer (RGB, 8-bit, layered).
// DOM-free: operates on raw RGBA buffers so node:test can drive it directly.
// Supports: layer records (bounds/channels/blend/opacity/clipping/visibility),
// PackBits RLE channel data, and a source-over merged composite preview.
// Limitations: blend modes are stored per layer but the merged preview is
// composited with plain source-over + opacity (no blend math without DOM).

export interface PsdLayer {
  name: string;
  rgba: Uint8Array;        // width*height*4, bottom→top order in the array
  opacity: number;         // 0..1
  blend: string;           // CSS/canvas blend mode name
  visible: boolean;
  clipped: boolean;        // PSD "clipping" byte (clipped to layer below)
  /** optional canvas-sized raster layer mask (0..255 per pixel) */
  mask?: Uint8Array;
}

export interface PsdImage {
  width: number;
  height: number;
  layers: PsdLayer[];      // bottom → top
}

export interface PsdDecodeResult extends PsdImage {
  /** flattened composite stored at the end of the file (never empty) */
  merged: Uint8Array;
  /** non-fatal decode notes (unsupported features were degraded, not dropped) */
  warnings: string[];
}

// canvas blend mode -> PSD blend key
const BLEND_KEY: Record<string, string> = {
  normal: 'norm', multiply: 'mul ', screen: 'scrn', overlay: 'over ',
  darken: 'dark', lighten: 'lite', 'color-dodge': 'divi', 'color-burn': 'idiv',
  'hard-light': 'hLit', 'soft-light': 'sLit', difference: 'diff', exclusion: 'smud',
  hue: 'hue ', saturation: 'sat ', color: 'colr', luminosity: 'lum ',
};
// PSD blend key -> canvas blend mode (for import)
const BLEND_FROM_KEY: Record<string, string> = {
  norm: 'normal', 'mul ': 'multiply', scrn: 'screen', 'over ': 'overlay',
  dark: 'darken', lite: 'lighten', divi: 'color-dodge', idiv: 'color-burn',
  hLit: 'hard-light', sLit: 'soft-light', diff: 'difference', smud: 'exclusion',
  'hue ': 'hue', 'sat ': 'saturation', colr: 'color', 'lum ': 'luminosity',
  pass: 'normal', // pass-through group: flatten to normal
};

/** PackBits (Macintosh RLE) encode of one scanline. */
export function packBits(row: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < row.length) {
    // find a repeat run at i
    let run = 1;
    while (i + run < row.length && run < 128 && row[i + run] === row[i]) run++;
    if (run >= 3) {
      out.push(257 - run, row[i]); // 0x81..0xFF header = -(run-2)
      i += run;
      continue;
    }
    // literal chunk until next run of >=3 or 128 cap
    let lit = 1;
    while (i + lit < row.length && lit < 128) {
      const r = row[i + lit] === row[i + lit - 1] ? 1 : 0;
      // stop if a run of 3 starts here
      if (r && i + lit + 1 < row.length && row[i + lit + 1] === row[i + lit]) break;
      lit++;
    }
    out.push(lit - 1);
    for (let k = 0; k < lit; k++) out.push(row[i + k]);
    i += lit;
  }
  return Uint8Array.from(out);
}

/** PackBits decode (used by tests and by future PSD import). */
export function unpackBits(data: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let ip = 0, op = 0;
  while (ip < data.length && op < expected) {
    const n = data[ip++];
    if (n < 128) {
      const len = n + 1;
      out.set(data.subarray(ip, ip + len), op);
      ip += len; op += len;
    } else if (n > 128) {
      const len = 257 - n;
      out.fill(data[ip++], op, op + len);
      op += len;
    } // n === 128: no-op
  }
  return out;
}

function u16(v: number): number[] { return [v >> 8 & 255, v & 255]; }
function i32(v: number): number[] {
  return [(v >> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function pascalName(name: string): number[] {
  // pascal string padded to a multiple of 4 (Photoshop convention)
  const bytes = Array.from(Buffer.from(name.slice(0, 255), 'utf8'));
  const out = [bytes.length, ...bytes];
  while (out.length % 4 !== 0) out.push(0);
  return out;
}

/** planar channel extraction: returns [R,G,B,A] planes, each width*height */
function planes(rgba: Uint8Array): Uint8Array[] {
  const n = rgba.length / 4;
  const r = new Uint8Array(n), g = new Uint8Array(n), b = new Uint8Array(n), a = new Uint8Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) { r[p] = rgba[i]; g[p] = rgba[i + 1]; b[p] = rgba[i + 2]; a[p] = rgba[i + 3]; }
  return [r, g, b, a];
}

/** source-over composite of all layers (bottom→top) honoring opacity and optional masks; returns RGBA */
export function compositePsdLayers(img: PsdImage): Uint8Array {
  const out = new Uint8Array(img.width * img.height * 4);
  for (const layer of img.layers) {
    if (!layer.visible) continue;
    // bake an attached raster mask into the working alpha before compositing
    let rgba = layer.rgba;
    if (layer.mask && layer.mask.length === out.length) {
      const masked = new Uint8Array(rgba);
      for (let p = 0, i = 0; p < layer.mask.length; p++, i += 4) masked[i + 3] = Math.round(masked[i + 3] * (layer.mask[p] / 255));
      rgba = masked;
    }
    const l = { ...layer, rgba };
    const alphaScale = Math.max(0, Math.min(1, l.opacity));
    for (let i = 0; i < out.length; i += 4) {
      const sa = (l.rgba[i + 3] / 255) * alphaScale;
      if (sa === 0) continue;
      if (sa === 1 && out[i + 3] === 0) {
        out[i] = l.rgba[i]; out[i + 1] = l.rgba[i + 1]; out[i + 2] = l.rgba[i + 2]; out[i + 3] = 255;
      } else {
        const da = out[i + 3] / 255;
        const oa = sa + da * (1 - sa);
        if (oa > 0) {
          for (let c = 0; c < 3; c++) out[i + c] = Math.round((l.rgba[i + c] * sa + out[i + c] * da * (1 - sa)) / oa);
        }
        out[i + 3] = Math.round(oa * 255);
      }
    }
  }
  return out;
}

/** encode a layered RGB PSD file */
export function encodePsd(img: PsdImage): Uint8Array {
  const bytes: number[] = [];
  const { width, height } = img;

  // ---- header
  bytes.push(0x38, 0x42, 0x50, 0x53);           // '8BPS'
  bytes.push(0, 1);                              // version 1
  for (let i = 0; i < 6; i++) bytes.push(0);     // reserved
  bytes.push(...u16(4));                         // channels (RGBA)
  bytes.push(...i32(height), ...i32(width));
  bytes.push(...u16(8));                         // depth
  bytes.push(...u16(3));                         // RGB mode
  // ---- color mode data (empty)
  bytes.push(...i32(0));
  // ---- image resources (empty)
  bytes.push(...i32(0));

  // ---- layer and mask info
  const layers = img.layers;
  const recordChunks: number[][] = [];
  const channelDataChunks: number[][] = [];
  for (const l of layers) {
    const colorPlanes = planes(l.rgba);
    const ids: number[] = [];
    const planeList: Uint8Array[] = [];
    if (l.mask && l.mask.length === width * height) {
      ids.push(-2);                                  // layer mask channel (canvas-sized)
      planeList.push(l.mask);
    }
    ids.push(0, 1, 2, -1);
    planeList.push(...colorPlanes);
    const rows: Uint8Array[][] = [];
    const chanLens: number[] = [];
    for (const plane of planeList) {
      const rles: Uint8Array[] = [];
      const table: number[] = [];
      for (let y = 0; y < height; y++) {
        const rle = packBits(plane.subarray(y * width, (y + 1) * width));
        rles.push(rle);
        table.push(rle.length);
      }
      rows.push(rles);
      // channel data length = compression flag + row table + compressed data
      chanLens.push(2 + height * 2 + rles.reduce((s, r) => s + r.length, 0));
    }
    const bounds: number[] = [...i32(0), ...i32(0), ...i32(height), ...i32(width)];
    const chanInfo: number[] = [...u16(planeList.length)];
    for (let c = 0; c < planeList.length; c++) chanInfo.push(...u16(ids[c] & 0xffff), ...i32(chanLens[c]));
    // extra data = mask length (0) + blending ranges length (0) + pascal name padded to 4
    const extra = [0, 0, 0, 0, 0, 0, 0, 0, ...pascalName(l.name)];
    const rec: number[] = [
      ...bounds,
      ...chanInfo,
      0x38, 0x42, 0x49, 0x4d,                          // '8BIM'
      ...(BLEND_KEY[l.blend] ?? 'norm').split('').map(ch => ch.charCodeAt(0)),
      Math.round(Math.max(0, Math.min(1, l.opacity)) * 255),
      l.clipped ? 1 : 0,
      l.visible ? 0 : 0x02,                            // flags: bit1 hidden
      0,                                               // filler
      ...i32(extra.length),
      ...extra,
    ];
    recordChunks.push(rec);

    const data: number[] = [];
    for (let c = 0; c < planeList.length; c++) {
      data.push(...u16(1));                            // RLE
      for (const rle of rows[c]) data.push(...u16(rle.length)); // row byte-count table
      for (const rle of rows[c]) for (const b of rle) data.push(b);
    }
    channelDataChunks.push(data);
  }

  const recordsLen = recordChunks.reduce((s, r) => s + r.length, 0);
  const chanDataLen = channelDataChunks.reduce((s, r) => s + r.length, 0);
  const layerInfoLen = 2 + recordsLen + chanDataLen;   // layer count + records + channel data
  const lmiLen = 4 + layerInfoLen;                     // layer info length prefix + layer info

  bytes.push(...i32(lmiLen));
  bytes.push(...i32(layerInfoLen));
  bytes.push(...u16(layers.length));                   // positive count: merged channels in id order (R,G,B,A)
  for (const rec of recordChunks) for (const b of rec) bytes.push(b);
  for (const d of channelDataChunks) for (const b of d) bytes.push(b);

  // ---- merged image data (raw planar R,G,B,A)
  const merged = compositePsdLayers(img);
  const mp = planes(merged);
  bytes.push(...u16(0));                               // compression 0
  for (const plane of mp) for (const b of plane) bytes.push(b);

  return Uint8Array.from(bytes);
}

// ---------------------------------------------------------------------------
// PSD reader (import)
// ---------------------------------------------------------------------------

/** big-endian byte cursor with bounds-checked reads */
class Cur {
  p = 0;
  b: Uint8Array;
  constructor(b: Uint8Array) { this.b = b; }
  get left(): number { return this.b.length - this.p; }
  u8(): number { return this.b[this.p++]; }
  u16(): number { const v = (this.b[this.p] << 8) | this.b[this.p + 1]; this.p += 2; return v; }
  i16(): number { const v = this.u16(); return v > 32767 ? v - 65536 : v; }
  i32(): number { const v = (this.b[this.p] << 24) | (this.b[this.p + 1] << 16) | (this.b[this.p + 2] << 8) | this.b[this.p + 3]; this.p += 4; return v | 0; }
  str(n: number): string { let s = ''; for (let i = 0; i < n && this.p < this.b.length; i++) s += String.fromCharCode(this.b[this.p++]); return s; }
  skip(n: number): void { this.p += n; }
  take(n: number): Uint8Array { const s = this.b.subarray(this.p, this.p + n); this.p += n; return s; }
  utf16be(n: number): string { let s = ''; for (let i = 0; i < n && this.p + 1 < this.b.length; i++) { s += String.fromCharCode((this.b[this.p] << 8) | this.b[this.p + 1]); this.p += 2; } return s; }
}

/** decode one scanline that may be 8-bit or 16-bit (big-endian, high byte kept) */
function sampleRow(row: Uint8Array, width: number, depth: number): Uint8Array {
  const out = new Uint8Array(width);
  if (depth === 8) { out.set(row.subarray(0, width)); return out; }
  for (let x = 0; x < width; x++) out[x] = row[x * 2]; // 16-bit: keep high byte
  return out;
}

/** decode a whole planar channel (raw or PackBits RLE) to width*height 8-bit samples */
function decodeChannel(c: Cur, width: number, height: number, depth: number, warnings: string[], where: string): Uint8Array | null {
  const comp = c.u16();
  const out = new Uint8Array(width * height);
  if (comp === 0) {
    const per = depth === 16 ? 2 : 1;
    if (c.left < width * height * per) { warnings.push(`${where}: raw channel truncated`); return null; }
    for (let y = 0; y < height; y++) out.set(sampleRow(c.take(width * per), width, depth), y * width);
    return out;
  }
  if (comp !== 1) { warnings.push(`${where}: unsupported compression ${comp}, channel skipped`); return null; }
  const rowLens: number[] = [];
  for (let y = 0; y < height; y++) rowLens.push(c.u16());
  const per = depth === 16 ? 2 : 1;
  for (let y = 0; y < height; y++) {
    const blob = c.take(rowLens[y]);
    if (c.p > c.b.length) { warnings.push(`${where}: RLE channel truncated at row ${y}`); return null; }
    out.set(sampleRow(unpackBits(blob, width * per), width, depth), y * width);
  }
  return out;
}

/**
 * decode a PSD (RGB or grayscale, 8/16-bit, version 1) into layers bottom→top.
 * Tolerant of real Photoshop files: layer rects may be tight (not canvas-sized),
 * group folders/dividers are flattened, 'luni' unicode names are preferred,
 * and layer-mask channels (-2/-3) are returned on the layer as `mask`.
 */
export function decodePsd(bytes: Uint8Array): PsdDecodeResult {
  const warnings: string[] = [];
  const c = new Cur(bytes);
  if (c.str(4) !== '8BPS') throw new Error('not a PSD file (missing 8BPS signature)');
  const version = c.u16();
  if (version !== 1) throw new Error(`unsupported PSD variant ${version} (PSB/16-bit files not supported)`);
  c.skip(6);
  const headerChannels = c.u16();
  const height = c.i32();
  const width = c.i32();
  const depth = c.u16();
  const mode = c.u16();
  if (width <= 0 || height <= 0) throw new Error('invalid PSD dimensions');
  if (depth === 32) throw new Error('32-bit PSD files are not supported');
  if (depth !== 8 && depth !== 16) throw new Error(`unsupported bit depth ${depth}`);
  const isGray = mode === 1;
  if (!isGray && mode !== 3) throw new Error(`unsupported color mode ${mode} (RGB or grayscale only)`);
  const planeN = width * height;

  c.skip(c.i32());                 // color mode data
  c.skip(c.i32());                 // image resources

  const layers: PsdLayer[] = [];
  const lmiLen = c.i32();
  const lmiEnd = c.p + lmiLen;
  const recordMeta: RecordMeta[] = [];

  if (lmiLen > 0) {
    const liLen = c.i32();
    const liEnd = c.p + liLen;
    let count = c.i16();
    if (count < 0) { warnings.push('negative layer count (transparency in merged alpha) treated as positive'); count = -count; }
    for (let li = 0; li < count; li++) {
      const top = c.i32(), left = c.i32(), bottom = c.i32(), right = c.i32();
      const nch = c.u16();
      const chans: { id: number; len: number }[] = [];
      for (let ch = 0; ch < nch; ch++) chans.push({ id: c.i16(), len: c.i32() });
      const sig = c.str(4);
      if (sig !== '8BIM' && sig !== '8B64') throw new Error(`bad layer record signature '${sig}'`);
      const blendKey = c.str(4);
      const opacity = c.u8();
      const clipped = c.u8() === 1;
      const flags = c.u8();
      c.skip(1);
      const extraLen = c.i32();
      const extraEnd = c.p + extraLen;
      c.skip(c.i32());             // layer mask data (bounds parsed with the mask channel)
      c.skip(c.i32());             // blending ranges
      let name = c.str(c.u8());
      let isGroup = false;
      // additional layer info tagged blocks — scan for '8BIM'/'8B64' signatures so
      // pascal-name padding (0/1/2/3-byte) can never desynchronize the parser
      while (c.p + 8 <= extraEnd) {
        const sig2 = c.str(4);
        if (sig2 !== '8BIM' && sig2 !== '8B64') { c.p -= 3; continue; }
        const key = c.str(4);
        const blen = Math.max(0, c.i32());
        const blockEnd = Math.min(c.p + blen, extraEnd);
        if (key === 'luni') name = c.utf16be(c.i32());
        else if (key === 'lsct') isGroup = [1, 2, 3].includes(c.i32());
        c.p = blockEnd;
      }
      c.p = extraEnd;
      recordMeta.push({ top, left, bottom, right, chans: chans.map(x => ({ ...x })), blendKey, opacity, clipped, flags, name, isGroup });    }
    // channel image data (same order as records)
    for (let li = 0; li < recordMeta.length; li++) {
      const m = recordMeta[li];
      const lw = Math.max(0, m.right - m.left), lh = Math.max(0, m.bottom - m.top);
      for (let ci = 0; ci < m.chans.length; ci++) {
        const ch = m.chans[ci];
        const isMask = ch.id === -2 || ch.id === -3;
        const cw = isMask ? width : lw;
        const chh = isMask ? height : lh;
        const where = `layer '${m.name}' channel ${ch.id}`;
        const plane = (lw === 0 || lh === 0) && !isMask ? (c.p = Math.min(c.p + ch.len, c.b.length), null) : decodeChannel(c, cw, chh, depth, warnings, where);
        ch.data = plane ?? undefined;
      }
    }
    c.p = Math.min(liEnd, c.b.length);
    // global layer mask info (optional) then tagged blocks — scan-based to survive padding
    while (c.p + 8 <= lmiEnd) {
      const sig3 = c.str(4);
      if (sig3 !== '8BIM' && sig3 !== '8B64') { c.p -= 3; continue; }
      c.skip(4);                                    // key
      const blen = Math.max(0, c.i32());
      c.p = Math.min(c.p + blen, lmiEnd);
    }
    c.p = Math.min(lmiEnd, c.b.length);
  }
  c.p = Math.min(Math.max(c.p, lmiEnd), c.b.length);

  // ---- merged image data (always present at end of file)
  const mergedComp = c.u16();
  const mergedPlanes: Uint8Array[] = [];
  const chanCount = Math.max(1, Math.min(headerChannels, 5));
  if (mergedComp === 0) {
    // raw planar channels: no per-plane compression flag
    for (let i = 0; i < chanCount; i++) {
      const plane = new Uint8Array(planeN);
      const per = depth === 16 ? 2 : 1;
      if (c.left < planeN * per) { warnings.push(`merged plane ${i}: truncated`); mergedPlanes.push(plane); continue; }
      for (let y = 0; y < height; y++) plane.set(sampleRow(c.take(width * per), width, depth), y * width);
      mergedPlanes.push(plane);
    }
  } else if (mergedComp === 1) {
    const tables: number[][] = [];
    for (let i = 0; i < chanCount; i++) { const t: number[] = []; for (let y = 0; y < height; y++) t.push(c.u16()); tables.push(t); }
    for (let i = 0; i < chanCount; i++) {
      const plane = new Uint8Array(planeN);
      for (let y = 0; y < height; y++) {
        const blob = c.take(tables[i][y]);
        if (depth === 16) {
          const row16 = unpackBits(blob, width * 2);
          const row8 = sampleRow(row16, width, 16);
          plane.set(row8, y * width);
        } else {
          plane.set(unpackBits(blob, width), y * width);
        }
      }
      mergedPlanes.push(plane);
    }
  } else {
    throw new Error(`unsupported merged compression ${mergedComp}`);
  }

  // assemble merged RGBA
  const merged = new Uint8Array(planeN * 4);
  for (let p = 0, i = 0; p < planeN; p++, i += 4) {
    if (isGray) { merged[i] = merged[i + 1] = merged[i + 2] = mergedPlanes[0]?.[p] ?? 0; }
    else { merged[i] = mergedPlanes[0]?.[p] ?? 0; merged[i + 1] = mergedPlanes[1]?.[p] ?? 0; merged[i + 2] = mergedPlanes[2]?.[p] ?? 0; }
    merged[i + 3] = mergedPlanes[isGray ? 1 : 3]?.[p] ?? 255;
  }

  // ---- assemble layer RGBA
  for (const m of recordMeta) {
    const lw = Math.max(0, m.right - m.left), lh = Math.max(0, m.bottom - m.top);
    if (m.isGroup || m.name.startsWith('</')) {
      warnings.push(`layer '${m.name}' is a group marker — group flattened to its children`);
      continue;                                                 // folder/divider records carry no own art
    }
    if (lw === 0 || lh === 0) continue;                       // empty terminator record
    const planeById = new Map<number, Uint8Array | undefined>();
    for (const ch of m.chans) planeById.set(ch.id, ch.data);
    const rgba = new Uint8Array(planeN * 4);
    for (const [id, idx] of [[0, 0], [1, 1], [2, 2]] as const) {
      const plane = planeById.get(id);
      if (plane) {
        for (let y = 0; y < lh; y++) {
          const dy = m.top + y; if (dy < 0 || dy >= height) continue;
          for (let x = 0; x < lw; x++) {
            const dx = m.left + x; if (dx < 0 || dx >= width) continue;
            rgba[(dy * width + dx) * 4 + idx] = plane[y * lw + x];
          }
        }
      }
    }
    // alpha: -1 channel if present; pixels outside the layer rect stay transparent.
    // A layer record without an alpha channel is fully opaque WITHIN its bounds.
    const alpha = planeById.get(-1);
    if (alpha) {
      for (let y = 0; y < lh; y++) {
        const dy = m.top + y; if (dy < 0 || dy >= height) continue;
        for (let x = 0; x < lw; x++) {
          const dx = m.left + x; if (dx < 0 || dx >= width) continue;
          rgba[(dy * width + dx) * 4 + 3] = alpha[y * lw + x];
        }
      }
    } else {
      for (let y = 0; y < lh; y++) {
        const dy = m.top + y; if (dy < 0 || dy >= height) continue;
        for (let x = 0; x < lw; x++) rgba[((m.top + y) * width + (m.left + x)) * 4 + 3] = 255;
      }
    }
    const maskPlane = planeById.get(-2) ?? planeById.get(-3);
    const layer: PsdLayer = {
      name: m.name || `Layer ${layers.length + 1}`,
      rgba,
      opacity: m.opacity / 255,
      blend: BLEND_FROM_KEY[m.blendKey] ?? (warnings.push(`unknown blend key '${m.blendKey}' on '${m.name}' → normal`), 'normal'),
      visible: (m.flags & 0x02) === 0,
      clipped: m.clipped,
    };
    if (maskPlane) layer.mask = maskPlane;
    layers.push(layer);
  }

  if (layers.length === 0) {
    warnings.push('no layer records — imported as a single flattened background layer');
    layers.push({ name: 'Background', rgba: merged, opacity: 1, blend: 'normal', visible: true, clipped: false });
  }
  return { width, height, layers, merged, warnings };
}

interface RecordMeta {
  top: number; left: number; bottom: number; right: number;
  chans: { id: number; len: number; data?: Uint8Array }[];
  blendKey: string; opacity: number; clipped: boolean; flags: number;
  name: string; isGroup: boolean;
}

