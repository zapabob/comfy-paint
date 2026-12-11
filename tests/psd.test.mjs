import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePsd, decodePsd, packBits, unpackBits, compositePsdLayers } from '../src/shared/psd.ts';

function rgbaFill(w, h, r, g, b, a) {
  const d = new Uint8Array(w * h * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = a; }
  return d;
}

test('packBits roundtrip incl. runs and literals', () => {
  const row = new Uint8Array(97);
  row.fill(7, 0, 40);
  row.fill(200, 60);
  const enc = packBits(row);
  assert.ok(enc.length < row.length, 'runs should compress');
  const dec = unpackBits(enc, row.length);
  assert.deepEqual(Array.from(dec), Array.from(row));

  const mixed = Uint8Array.from([1, 2, 3, 4, 5, 5, 5, 5, 9, 9, 9, 9, 9, 9, 9, 9, 8]);
  assert.deepEqual(Array.from(unpackBits(packBits(mixed), mixed.length)), Array.from(mixed));

  // long literal > 128 bytes
  const lit = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) % 251);
  assert.deepEqual(Array.from(unpackBits(packBits(lit), lit.length)), Array.from(lit));
});

function reader(psd) {
  // minimal structural reader for assertions
  let p = 0;
  const u16 = () => (psd[p++] << 8) | psd[p++];
  const i32 = () => ((psd[p++] << 24) | (psd[p++] << 16) | (psd[p++] << 8) | psd[p++]) | 0;
  const tag = () => String.fromCharCode(...psd.subarray(p, p += 4));
  assert.equal(tag(), '8BPS');
  assert.equal(u16(), 1);
  p += 6;
  const channels = u16(), height = i32(), width = i32(), depth = u16(), mode = u16();
  const cmdLen = i32(); p += cmdLen;
  const resLen = i32(); p += resLen;
  const lmiLen = i32();
  const lmiStart = p;
  const layerInfoLen = i32();
  const count = u16();
  const layers = [];
  const channelsMeta = [];
  for (let li = 0; li < count; li++) {
    const top = i32(), left = i32(), bottom = i32(), right = i32();
    const nch = u16();
    const chans = [];
    for (let c = 0; c < nch; c++) { const raw = u16(); const id = raw > 32767 ? raw - 65536 : raw; const len = i32(); chans.push({ id, len }); }
    const sig = tag();
    const blend = tag();
    const opacity = psd[p++];
    const clipping = psd[p++];
    const flags = psd[p++];
    p += 1; // filler
    const extraLen = i32();
    const extraStart = p;
    p += 4; // mask length (0)
    p += 4; // blending ranges length (0)
    const nameLen = psd[p++];
    const name = String.fromCharCode(...psd.subarray(p, p += nameLen));
    p = extraStart + extraLen;
    layers.push({ top, left, bottom, right, chans, sig, blend, opacity, clipping, flags, name });
  }
  // channel image data
  for (let li = 0; li < count; li++) {
    const data = [];
    for (let c = 0; c < layers[li].chans.length; c++) {
      const comp = u16();
      assert.equal(comp, 1, 'RLE');
      const h = layers[li].bottom - layers[li].top;
      const table = [];
      for (let y = 0; y < h; y++) table.push(u16());
      const blobs = [];
      for (const len of table) { const blob = psd.subarray(p, p + len); p += len; blobs.push(blob); }
      data.push({ table, blobs });
    }
    channelsMeta.push(data);
  }
  assert.equal(p, lmiStart + lmiLen, 'layer+mask section fully consumed');
  // merged
  const comp = u16();
  assert.equal(comp, 0);
  const planesCount = channels;
  const planeSize = width * height;
  const merged = [];
  for (let c = 0; c < planesCount; c++) merged.push(psd.subarray(p + c * planeSize, p + (c + 1) * planeSize));
  return { channels, height, width, depth, mode, layers, channelsMeta, merged };
}

test('encodePsd: header, layer records, channel data, merged composite', () => {
  const w = 8, h = 6;
  const base = rgbaFill(w, h, 200, 30, 30, 255);          // red opaque
  const top = rgbaFill(w, h, 30, 30, 220, 128);           // blue semi
  const psd = encodePsd({
    width: w, height: h,
    layers: [
      { name: 'Background', rgba: base, opacity: 1, blend: 'normal', visible: true, clipped: false },
      { name: ' shading ', rgba: top, opacity: 0.5, blend: 'multiply', visible: true, clipped: true },
    ],
  });
  const r = reader(psd);
  assert.equal(r.width, w); assert.equal(r.height, h);
  assert.equal(r.depth, 8); assert.equal(r.mode, 3);
  assert.equal(r.channels, 4);
  assert.equal(r.layers.length, 2);
  const [l0, l1] = r.layers;
  assert.equal(l0.name, 'Background');
  assert.equal(l0.blend, 'norm');
  assert.equal(l0.clipping, 0);
  assert.equal(l0.opacity, 255);
  assert.deepEqual(l0.chans.map(c => c.id), [0, 1, 2, -1]);
  assert.equal(l1.name, ' shading ');
  assert.equal(l1.blend, 'mul ');
  assert.equal(l1.clipping, 1, 'clip flag set');
  assert.equal(l1.opacity, 128);
  assert.equal(l1.flags & 0x02, 0, 'visible layer -> hidden bit clear');
  // hidden layer flag
  const hidden = encodePsd({ width: w, height: h, layers: [{ name: 'x', rgba: base, opacity: 1, blend: 'normal', visible: false, clipped: false }] });
  const rh = reader(hidden);
  assert.equal(rh.layers[0].flags & 0x02, 0x02);
  // RLE decode of a base layer channel matches the source plane
  const decR = unpackBits(concat(r.channelsMeta[0][0].blobs), w * h);
  assert.equal(decR[0], 200);
  // merged composite: blue 0.5*0.5 alpha over red
  const merged = compositePsdLayers({ width: w, height: h, layers: [
    { name: 'Background', rgba: base, opacity: 1, blend: 'normal', visible: true, clipped: false },
    { name: ' shading ', rgba: top, opacity: 0.5, blend: 'multiply', visible: true, clipped: true },
  ] });
  // source-over with sa = (128/255)*0.5
  const sa = (128 / 255) * 0.5;
  const expectR = Math.round((30 * sa + 200 * 1 * (1 - sa)) / (sa + 1 * (1 - sa)));
  assert.equal(merged[0], expectR);
  assert.equal(merged[3], Math.round((sa + (1 - sa)) * 255));
});

function concat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------------------------------------------------------------------
// decodePsd (import) tests
// ---------------------------------------------------------------------------
const be16 = v => [(v >> 8) & 255, v & 255];
const be32 = v => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

/** build a minimal PSD by hand (raw channels, tight layer rects, optional luni/group records) */
function buildPsdRaw(w, h, layerSpecs, { depth = 8, mode = 3, headerChannels = 4, merged = null } = {}) {
  const bytes = [];
  bytes.push(...Array.from('8BPS').map(c => c.charCodeAt(0)), ...be16(1), 0, 0, 0, 0, 0, 0);
  bytes.push(...be16(headerChannels), ...be32(h), ...be32(w), ...be16(depth), ...be16(mode));
  bytes.push(...be32(0)); // color mode data
  bytes.push(...be32(0)); // image resources
  // layer info
  const recs = [];
  const chanData = [];
  for (const spec of layerSpecs) {
    const chans = [...spec.chans]; // {id, plane, rectW, rectH}
    const chanInfo = [...be16(chans.length)];
    for (const ch of chans) chanInfo.push(...be16(ch.id & 0xffff), ...be32(2 + ch.rectW * ch.rectH * (depth / 8)));
    const name = spec.pascalName ?? spec.name;
    const nameBytes = [...name].map(c => c.charCodeAt(0));
    const nameField = [nameBytes.length, ...nameBytes];
    while (nameField.length % 4 !== 0) nameField.push(0); // Photoshop pads the pascal name
    const extra = [...be32(0), ...be32(0), ...nameField]; // mask len, ranges len, pascal name
    if (spec.luni) {
      const uni = [...spec.luni].flatMap(c => be16(c.charCodeAt(0)));
      const luni = [...Array.from('8BIM').map(c => c.charCodeAt(0)), ...Array.from('luni').map(c => c.charCodeAt(0)), ...be32(4 + uni.length), ...be32(spec.luni.length), ...uni];
      extra.push(...luni);
    }
    const rec = [...be32(spec.top), ...be32(spec.left), ...be32(spec.bottom), ...be32(spec.right),
      ...chanInfo, ...Array.from('8BIM').map(c => c.charCodeAt(0)),
      ...Array.from(spec.blendKey).map(c => c.charCodeAt(0)),
      spec.opacity ?? 255, spec.clip ? 1 : 0, spec.flags ?? 0, 0,
      ...be32(extra.length), ...extra];
    recs.push(rec);
    const data = [];
    for (const ch of chans) {
      data.push(...be16(0)); // raw
      for (const v of ch.plane) data.push(v);
    }
    chanData.push(data);
  }
  const li = [...be16(layerSpecs.length), ...recs.flat(), ...chanData.flat()];
  bytes.push(...be32(4 + li.length), ...be32(li.length), ...li);
  // merged
  if (merged) {
    bytes.push(...be16(0));
    for (const plane of merged) for (const v of plane) bytes.push(v);
  }
  return Uint8Array.from(bytes);
}

function planeSolid(w, h, v) { return Uint8Array.from({ length: w * h }, () => v); }

test('decodePsd: roundtrip encode→decode preserves layers, props, names, masks', () => {
  const w = 12, h = 9;
  const base = rgbaFill(w, h, 10, 200, 30, 255);
  const top = rgbaFill(w, h, 90, 90, 220, 200);
  const mask = Uint8Array.from({ length: w * h }, (_, i) => (i % 3 === 0 ? 255 : i % 3 === 1 ? 128 : 0));
  const psd = encodePsd({
    width: w, height: h,
    layers: [
      { name: 'Background', rgba: base, opacity: 1, blend: 'normal', visible: true, clipped: false },
      { name: 'shade✓', rgba: top, opacity: 0.5, blend: 'screen', visible: true, clipped: true, mask },
      { name: 'hidden', rgba: base, opacity: 1, blend: 'normal', visible: false, clipped: false },
    ],
  });
  const d = decodePsd(psd);
  assert.equal(d.width, w); assert.equal(d.height, h);
  assert.equal(d.layers.length, 3);
  const [l0, l1, l2] = d.layers;
  assert.deepEqual(Array.from(l0.rgba), Array.from(base));
  assert.equal(l0.blend, 'normal'); assert.equal(l0.opacity, 1); assert.equal(l0.clipped, false);
  assert.deepEqual(Array.from(l1.rgba), Array.from(top));
  assert.equal(l1.blend, 'screen'); assert.equal(Math.abs(l1.opacity - 128 / 255) < 0.01, true);
  assert.equal(l1.clipped, true); assert.equal(l1.visible, true);
  assert.ok(l1.mask, 'mask decoded');
  assert.deepEqual(Array.from(l1.mask), Array.from(mask));
  assert.equal(l2.visible, false, 'hidden flag honored');
  // merged preview from encoder equals decoder's merged composite reading
  assert.deepEqual(Array.from(d.merged.subarray(0, 8)), Array.from(compositePsdLayers({ width: w, height: h, layers: d.layers }).subarray(0, 8)));
});

test('decodePsd: tight layer rects are pasted at their offset', () => {
  const w = 10, h = 10;
  // 4×3 patch placed at (3, 2): R=255 others 0, opaque
  const patch = new Uint8Array(4 * 3);
  patch.fill(255);
  const psd = buildPsdRaw(w, h, [{
    name: 'patch', blendKey: 'norm', top: 2, left: 3, bottom: 5, right: 7,
    chans: [
      { id: 0, plane: patch, rectW: 4, rectH: 3 },
      { id: 1, plane: new Uint8Array(4 * 3), rectW: 4, rectH: 3 },
      { id: 2, plane: new Uint8Array(4 * 3), rectW: 4, rectH: 3 },
      { id: -1, plane: patch, rectW: 4, rectH: 3 },
    ],
    opacity: 255,
  }]);
  const d = decodePsd(psd);
  assert.equal(d.layers.length, 1);
  const rgba = d.layers[0].rgba;
  const at = (x, y) => Array.from(rgba.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));
  assert.deepEqual(at(3, 2), [255, 0, 0, 255]);
  assert.deepEqual(at(6, 4), [255, 0, 0, 255]);
  assert.deepEqual(at(2, 2), [0, 0, 0, 0], 'outside patch stays transparent');
  assert.deepEqual(at(7, 5), [0, 0, 0, 0]);
});

test('decodePsd: luni unicode name wins over pascal name; group markers skipped', () => {
  const w = 4, h = 4;
  const psd = buildPsdRaw(w, h, [
    {
      name: '???', pascalName: '??', luni: 'レイヤー 1', blendKey: 'norm',
      top: 0, left: 0, bottom: 4, right: 4,
      chans: [
        { id: 0, plane: planeSolid(4, 4, 5), rectW: 4, rectH: 4 },
        { id: 1, plane: planeSolid(4, 4, 6), rectW: 4, rectH: 4 },
        { id: 2, plane: planeSolid(4, 4, 7), rectW: 4, rectH: 4 },
        { id: -1, plane: planeSolid(4, 4, 255), rectW: 4, rectH: 4 },
      ],
      opacity: 255,
    },
    { name: '</Group 1', blendKey: 'pass', top: 0, left: 0, bottom: 0, right: 0, chans: [], opacity: 255 },
  ]);
  const d = decodePsd(psd);
  assert.equal(d.layers.length, 1);
  assert.equal(d.layers[0].name, 'レイヤー 1');
  assert.deepEqual(Array.from(d.layers[0].rgba.subarray(0, 4)), [5, 6, 7, 255]);
  assert.ok(d.warnings.some(s => s.includes('group')), 'group marker produces a warning');
});

test('decodePsd: flattened file (no layer info) becomes a single Background layer', () => {
  const w = 3, h = 2;
  const merged = [planeSolid(w, h, 11), planeSolid(w, h, 22), planeSolid(w, h, 33), planeSolid(w, h, 255)];
  const psd = buildPsdRaw(w, h, [], { headerChannels: 4, merged });
  const d = decodePsd(psd);
  assert.equal(d.layers.length, 1);
  assert.equal(d.layers[0].name, 'Background');
  assert.deepEqual(Array.from(d.layers[0].rgba.subarray(0, 8)), [11, 22, 33, 255, 11, 22, 33, 255]);
});

test('decodePsd: grayscale flattened file converts to RGB; 16-bit depth keeps high bytes', () => {
  const w = 2, h = 1;
  const gray = Uint8Array.from([0x12, 0x34]);
  const psd = buildPsdRaw(w, h, [], { headerChannels: 2, mode: 1, merged: [gray, planeSolid(w, h, 255)] });
  const d = decodePsd(psd);
  assert.deepEqual(Array.from(d.layers[0].rgba), [0x12, 0x12, 0x12, 255, 0x34, 0x34, 0x34, 255]);

  const hi = Uint8Array.from([0xAB, 0x00, 0xCD, 0x00]); // 16-bit samples AB.., CD..
  const psd16 = buildPsdRaw(w, h, [], { depth: 16, headerChannels: 3, merged: [hi, planeSolid(w, h, 0), planeSolid(w, h, 0), planeSolid(w, h, 255)] });
  const d16 = decodePsd(psd16);
  assert.deepEqual(Array.from(d16.layers[0].rgba.subarray(0, 8)), [0xAB, 0, 0, 255, 0xCD, 0, 0, 255]);
});

test('decodePsd: rejects garbage and unsupported variants', () => {
  assert.throws(() => decodePsd(Uint8Array.from([1, 2, 3, 4])), /8BPS/);
  // PSB (version 2)
  const psb = Uint8Array.from([...Array.from('8BPS').map(c => c.charCodeAt(0)), ...be16(2), 0, 0, 0, 0, 0, 0, ...be16(3), ...be32(2), ...be32(2), ...be16(8), ...be16(3), ...be32(0), ...be32(0), ...be32(0)]);
  assert.throws(() => decodePsd(psb), /PSB/);
});
