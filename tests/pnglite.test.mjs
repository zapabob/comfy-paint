import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePng, decodePng } from '../src/main/pnglite.ts';
import { crc32 } from '../src/main/crc32.ts';
import { makeImg } from '../src/shared/imageops.ts';

test('crc32 matches known vectors', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test('png encode/decode round-trips RGBA', () => {
  const img = makeImg(5, 4, [0, 0, 0, 0]);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = (i * 7) & 255;
    img.data[i + 1] = (i * 13) & 255;
    img.data[i + 2] = (i * 29) & 255;
    img.data[i + 3] = 255;
  }
  img.data[0] = 12; img.data[1] = 34; img.data[2] = 56;
  const png = encodePng(img);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const back = decodePng(png);
  assert.equal(back.width, 5);
  assert.equal(back.height, 4);
  assert.deepEqual([...back.data], [...img.data]);
});

test('decodePng rejects non-PNG buffers', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all')), /not a PNG/);
});
