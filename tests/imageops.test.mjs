import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeImg, cloneImg, gaussianBlur, sharpen, invert, grayscale, sepia,
  brightnessContrast, hueSaturation, posterize, pixelate, vignette,
  threshold, noise, flipImg, rotate90,
} from '../src/shared/imageops.ts';

test('invert keeps alpha, flips rgb', () => {
  const img = makeImg(2, 2, [10, 20, 30, 200]);
  const out = invert(img);
  assert.equal(out.data[0], 245);
  assert.equal(out.data[1], 235);
  assert.equal(out.data[2], 225);
  assert.equal(out.data[3], 200);
});

test('grayscale is BT.709 luminance', () => {
  const img = makeImg(1, 1, [255, 0, 0, 255]);
  const out = grayscale(img);
  const expected = Math.round(0.2126 * 255);
  assert.ok(Math.abs(out.data[0] - expected) <= 1, `${out.data[0]} ~ ${expected}`);
  assert.equal(out.data[0], out.data[1]);
  assert.equal(out.data[1], out.data[2]);
  assert.equal(out.data[3], 255);
});

test('sepia has warm cast and keeps alpha', () => {
  const out = sepia(makeImg(1, 1, [100, 100, 100, 128]));
  assert.ok(out.data[0] > out.data[2], 'r > b');
  assert.equal(out.data[3], 128);
});

test('gaussianBlur of a flat image is unchanged, edge blur differs', () => {
  const flat = makeImg(8, 8, [120, 120, 120, 255]);
  const out = gaussianBlur(flat, 4);
  assert.equal(out.data[0], 120);
  // center pixel of an impulse should stay well below 255
  const impulse = makeImg(16, 16, [0, 0, 0, 255]);
  impulse.data[(8 * 16 + 8) * 4] = 255;
  const blurred = gaussianBlur(impulse, 3);
  const center = blurred.data[(8 * 16 + 8) * 4];
  assert.ok(center > 10 && center < 240, `center=${center}`);
});

test('sharpen increases local contrast', () => {
  const img = makeImg(9, 9, [128, 128, 128, 255]);
  img.data[(4 * 9 + 4) * 4] = 255;
  const out = sharpen(img, 1.0);
  assert.ok(out.data[(4 * 9 + 4) * 4] > 235, 'impulse stays bright');
  assert.ok(out.data[(4 * 9 + 5) * 4] < 128, `adjacent pixel pulled down, got ${out.data[(4 * 9 + 5) * 4]}`);
  assert.equal(out.data[0], 128, 'far flat area untouched');
});

test('brightnessContrast clamps and mid-gray responds to contrast', () => {
  const mid = makeImg(1, 1, [128, 128, 128, 255]);
  const up = brightnessContrast(mid, 0.5, 0);
  assert.equal(up.data[0], 255);
  const down = brightnessContrast(mid, -1, 0);
  assert.equal(down.data[0], 0);
  const flat = makeImg(2, 2, [100, 100, 100, 255]);
  const c = brightnessContrast(flat, 0, 0.5);
  assert.ok(c.data[0] < 100, 'contrast pushes flat gray away from mid');
});

test('hueSaturation rotates hue deterministically', () => {
  const red = makeImg(1, 1, [255, 0, 0, 255]);
  const g = hueSaturation(red, 120, 1, 1);
  // standard SVG hueRotate matrix: saturation is not preserved, but hue dominance is
  assert.ok(g.data[1] > 90 && g.data[1] > g.data[0] && g.data[1] >= g.data[2], `green-dominant got ${g.data.join(',')}`);
});

test('posterize reduces levels, pixelate blocks', () => {
  const dark = makeImg(1, 1, [100, 100, 100, 255]);
  const bright = makeImg(1, 1, [200, 200, 200, 255]);
  assert.equal(posterize(dark, 2).data[0], 0, '100 quantizes to 0 with 2 levels');
  assert.equal(posterize(bright, 2).data[0], 255, '200 quantizes to 255 with 2 levels');
  assert.equal(posterize(dark, 3).data[0], 128, 'mid level with 3 levels');
  const big = makeImg(8, 8, [10, 10, 10, 255]);
  big.data[(3 * 8 + 3) * 4] = 200; // single bright red pixel in block (0,0)
  const px = pixelate(big, 4);
  assert.equal(px.data[0], px.data[(3 * 8 + 3) * 4], 'whole block shares the average');
  assert.equal(px.data[0], 22, 'block average of one 200 outlier over fifteen 10s');
  assert.equal(px.data[(7 * 8 + 7) * 4], 10, 'untouched block keeps its value');
});

test('vignette darkens corners only', () => {
  const img = makeImg(9, 9, [200, 200, 200, 255]);
  const out = vignette(img, 0.8);
  assert.ok(out.data[0] < 200, 'corner darkened');
  assert.equal(out.data[(4 * 9 + 4) * 4], 200, 'center untouched');
});

test('threshold is binary', () => {
  const img = makeImg(1, 2, [0, 0, 0, 255]);
  img.data[4] = 200; img.data[5] = 200; img.data[6] = 200; // second pixel gray 200
  const out = threshold(img, 128);
  assert.equal(out.data[0], 0);
  assert.equal(out.data[4], 255);
});

test('noise is seeded and deterministic', () => {
  const a = noise(makeImg(4, 4, [128, 128, 128, 255]), 0.5, 7);
  const b = noise(makeImg(4, 4, [128, 128, 128, 255]), 0.5, 7);
  const c = noise(makeImg(4, 4, [128, 128, 128, 255]), 0.5, 8);
  assert.deepEqual([...a.data], [...b.data]);
  assert.notDeepEqual([...a.data], [...c.data]);
});

test('flip and rotate change geometry', () => {
  const img = makeImg(2, 3, [0, 0, 0, 0]);
  img.data[0] = 255; // (0,0) red
  assert.equal(flipImg(img, true).data[4], 255, 'top-right now red');
  assert.equal(flipImg(img, false).data[16], 255, 'bottom-left now red');
  const r = rotate90(img, 1);
  assert.equal(r.width, 3);
  assert.equal(r.height, 2);
  assert.equal(r.data[8], 255, 'rotated CW maps (0,0) to top-right');
  assert.deepEqual([...rotate90(img, 4).data], [...img.data], 'four rotations = identity');
  assert.deepEqual([...cloneImg(img).data], [...img.data]);
});
