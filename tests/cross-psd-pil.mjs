// Standalone cross-check: writes a PSD then opens it with Pillow to verify
// real-world readability. Run: node tests/cross-psd-pil.mjs
import { encodePsd } from '../src/shared/psd.ts';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const w = 16, h = 12;
const base = new Uint8Array(w * h * 4);
for (let i = 0; i < base.length; i += 4) { base[i] = 200; base[i + 1] = 30; base[i + 2] = 30; base[i + 3] = 255; }
const top = new Uint8Array(w * h * 4);
for (let i = 0; i < top.length; i += 4) { top[i] = 30; top[i + 1] = 30; top[i + 2] = 220; top[i + 3] = 128; }
const hiddenLayer = new Uint8Array(w * h * 4); // green, hidden

const psd = encodePsd({
  width: w, height: h,
  layers: [
    { name: 'Background', rgba: base, opacity: 1, blend: 'normal', visible: true, clipped: false },
    { name: 'shading', rgba: top, opacity: 0.6, blend: 'multiply', visible: true, clipped: true },
    { name: 'hidden', rgba: hiddenLayer, opacity: 1, blend: 'normal', visible: false, clipped: false },
  ],
});
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psd-cross-'));
const file = path.join(dir, 'cross.psd');
fs.writeFileSync(file, psd);

const script = `
from PIL import Image
im = Image.open(r'''${file.replace(/\\/g, '\\\\')}''')
im.load()
print('mode', im.mode, 'size', im.size)
if im.mode == 'RGBA':
    px = im.getpixel((0, 0))
    print('pixel', px)
lay = im.layers if hasattr(im, 'layers') else []
print('layercount', len(lay))
for name, mode, bbox, _tile in lay:
    print('layer', repr(name), 'mode', mode, 'bbox', bbox)
`;
const out = execFileSync('py', ['-3', '-c', script], { encoding: 'utf8' });
console.log(out);
fs.rmSync(dir, { recursive: true, force: true });
