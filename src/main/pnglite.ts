// Minimal PNG encoder/decoder using node:zlib. RGBA 8-bit, non-interlaced.
import { deflateSync, inflateSync } from 'node:zlib';
import { crc32 } from './crc32.js';
import type { Img } from '../shared/imageops.js';

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function encodePng(img: Img): Buffer {
  const { width: w, height: h, data } = img;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  // filter 0 per row
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  return Buffer.concat([
    SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function decodePng(buf: Buffer): Img {
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idats: Buffer[] = [];
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idats.push(data);
    else if (type === 'PLTE') plte = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    off += 12 + len;
    if (type === 'IEND') break;
  }
  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 3 ? 1 : colorType === 4 ? 2 : 0;
  if (!channels) throw new Error(`unsupported color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idats));
  const stride = w * channels;
  const out = new Uint8ClampedArray(w * h * 4);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  // unfilter with filter-per-scanline
  const lines: Buffer[] = [];
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++];
    const line = Buffer.from(raw.subarray(pos, pos + stride));
    pos += stride;
    const prev = lines.length ? lines[lines.length - 1] : null;
    if (filter === 1) for (let x = channels; x < stride; x++) line[x] = (line[x] + line[x - channels]) & 255;
    else if (filter === 2 && prev) for (let x = 0; x < stride; x++) line[x] = (line[x] + prev[x]) & 255;
    else if (filter === 3 && prev) {
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? line[x - channels] : 0;
        line[x] = (line[x] + ((a + prev[x]) >> 1)) & 255;
      }
    } else if (filter === 4 && prev) {
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? line[x - channels] : 0;
        const b = prev[x];
        const c = x >= channels ? prev[x - channels] : 0;
        line[x] = (line[x] + paeth(a, b, c)) & 255;
      }
    }
    lines.push(line);
  }
  for (let y = 0; y < h; y++) {
    const line = lines[y];
    for (let x = 0; x < w; x++) {
      const oi = (y * w + x) * 4;
      const li = x * channels;
      if (colorType === 6) { out[oi] = line[li]; out[oi + 1] = line[li + 1]; out[oi + 2] = line[li + 2]; out[oi + 3] = line[li + 3]; }
      else if (colorType === 2) { out[oi] = line[li]; out[oi + 1] = line[li + 1]; out[oi + 2] = line[li + 2]; out[oi + 3] = 255; }
      else if (colorType === 0) { out[oi] = out[oi + 1] = out[oi + 2] = line[li]; out[oi + 3] = 255; }
      else if (colorType === 4) { const g = line[li]; out[oi] = out[oi + 1] = out[oi + 2] = g; out[oi + 3] = line[li + 1]; }
      else if (colorType === 3 && plte) {
        const idx = line[li] * 3;
        out[oi] = plte[idx]; out[oi + 1] = plte[idx + 1]; out[oi + 2] = plte[idx + 2];
        out[oi + 3] = trns && line[li] < trns.length ? trns[line[li]] : 255;
      }
    }
  }
  return { data: out, width: w, height: h };
}
