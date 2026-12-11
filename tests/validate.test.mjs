import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePrompt, topoSort } from '../src/shared/validate.ts';
import { NODE_DEFS, NODE_MAP, objectInfo } from '../src/shared/nodes.ts';

test('node registry has unique class_types and balanced io', () => {
  const ids = new Set(NODE_DEFS.map(d => d.class_type));
  assert.equal(ids.size, NODE_DEFS.length);
  for (const d of NODE_DEFS) {
    assert.ok(d.display.length > 0, `${d.class_type} display`);
    assert.ok(d.category.length > 0, `${d.class_type} category`);
  }
  // io nodes must have no outputs, image nodes must output IMAGE
  assert.equal(NODE_MAP['SaveImage'].output.length, 0);
  assert.equal(NODE_MAP['Blur'].output[0].type, 'IMAGE');
  assert.equal(NODE_MAP['LLMPalette'].output[0].type, 'STRING');
});

test('object_info payload is ComfyUI-shaped', () => {
  const info = objectInfo();
  assert.ok(info['NewImage']);
  const ni = info['NewImage'];
  assert.ok(Array.isArray(ni.input.required.width));
  assert.equal(ni.input_order.required.join(','), 'width,height,color');
  assert.equal(ni.output.includes('IMAGE'), true);
  const blur = info['Blur'];
  assert.deepEqual(blur.input.required.image, ['IMAGE', {}]);
  assert.equal(blur.input.required.radius[0][1].min, 0);
});

test('validatePrompt: empty prompt is rejected', () => {
  const r = validatePrompt({}, []);
  assert.ok(r.errors.length >= 1);
  assert.match(r.errors[0].message, /no nodes/i);
});

test('validatePrompt: valid graph passes and defaults are filled', () => {
  const g = {
    '1': { class_type: 'NewImage', inputs: { width: 64, height: 64 } },
    '2': { class_type: 'Invert', inputs: { image: ['1', 0] } },
    '3': { class_type: 'SaveImage', inputs: { image: ['2', 0] } },
  };
  const r = validatePrompt(g, []);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.missingImages, []);
  assert.equal(g['1'].inputs.color, '#ffffff'); // default applied
});

test('validatePrompt: unknown class, missing link, no output node', () => {
  const r1 = validatePrompt({ '1': { class_type: 'Nope', inputs: {} } }, []);
  assert.ok(r1.errors.some(e => /unknown class_type/.test(e.message)));
  const r2 = validatePrompt({ '2': { class_type: 'Invert', inputs: {} } }, []);
  assert.ok(r2.errors.some(e => /Required input is missing: image/.test(e.message)));
  const r3 = validatePrompt({ '1': { class_type: 'NewImage', inputs: { width: 8, height: 8 } } }, []);
  assert.ok(r3.errors.some(e => /no outputs/i.test(e.message)));
});

test('validatePrompt: type mismatch and missing upstream node', () => {
  const r1 = validatePrompt({
    '1': { class_type: 'NewImage', inputs: {} },
    '2': { class_type: 'LLMText', inputs: { prompt: 'x' } },
    '3': { class_type: 'Invert', inputs: { image: ['2', 0] } },
    '4': { class_type: 'SaveImage', inputs: { image: ['3', 0] } },
  }, []);
  assert.ok(r1.errors.some(e => /type mismatch on image/.test(e.message)));
  const r2 = validatePrompt({
    '2': { class_type: 'Invert', inputs: { image: ['99', 0] } },
    '3': { class_type: 'SaveImage', inputs: { image: ['2', 0] } },
  }, []);
  assert.ok(r2.errors.some(e => /missing node 99/.test(e.message)));
});

test('validatePrompt: LoadImage reports missing uploads', () => {
  const r = validatePrompt({
    '1': { class_type: 'LoadImage', inputs: { image: 'gone.png' } },
    '2': { class_type: 'SaveImage', inputs: { image: ['1', 0] } },
  }, ['present.png']);
  assert.deepEqual(r.missingImages, ['gone.png']);
});

test('topoSort orders dependencies first and throws on cycles', () => {
  const g = {
    '3': { class_type: 'SaveImage', inputs: { image: ['2', 0] } },
    '2': { class_type: 'Invert', inputs: { image: ['1', 0] } },
    '1': { class_type: 'NewImage', inputs: {} },
  };
  assert.deepEqual(topoSort(g), ['1', '2', '3']);
  const cyc = {
    '1': { class_type: 'Invert', inputs: { image: ['2', 0] } },
    '2': { class_type: 'Invert', inputs: { image: ['1', 0] } },
  };
  assert.throws(() => topoSort(cyc), /cycle/);
});
