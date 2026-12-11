// ComfyUI-style node registry. One source of truth for /object_info, the
// executor and the node-graph editor UI.
export interface InputSpec {
  name: string;
  type: 'INT' | 'FLOAT' | 'STRING' | 'BOOLEAN' | 'IMAGE' | 'MASK' | 'COLOR' | 'COMBO' | 'SEED';
  default?: unknown;
  min?: number; max?: number; step?: number;
  options?: string[];
  description?: string;
  multiline?: boolean;
}

export interface NodeDef {
  class_type: string;
  display: string;
  category: string;
  input: InputSpec[];        // ordered; IMAGE/MASK entries that are not in required are optional
  output: { name: string; type: string }[];
  description: string;
}

const IMG_OUT = { name: 'IMAGE', type: 'IMAGE' };
const TXT_OUT = { name: 'TEXT', type: 'STRING' };

export const NODE_DEFS: NodeDef[] = [
  { class_type: 'NewImage', display: 'New Image', category: 'image', description: 'Create a blank image with a fill color.',
    input: [
      { name: 'width', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
      { name: 'height', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
      { name: 'color', type: 'STRING', default: '#ffffff' },
    ], output: [IMG_OUT] },
  { class_type: 'LoadImage', display: 'Load Image', category: 'image', description: 'Load an uploaded image (from POST /upload/image).',
    input: [{ name: 'image', type: 'COMBO', default: '', options: [], description: 'uploaded filename' }], output: [IMG_OUT] },
  { class_type: 'GradientImage', display: 'Gradient', category: 'image', description: 'Linear or radial gradient image.',
    input: [
      { name: 'width', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
      { name: 'height', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
      { name: 'color_a', type: 'STRING', default: '#000000' },
      { name: 'color_b', type: 'STRING', default: '#ffffff' },
      { name: 'mode', type: 'COMBO', default: 'linear', options: ['linear', 'radial'] },
      { name: 'angle', type: 'FLOAT', default: 90, min: 0, max: 360, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'NoiseImage', display: 'Noise Image', category: 'image', description: 'Seeded monochrome noise texture.',
    input: [
      { name: 'width', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
      { name: 'height', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
      { name: 'seed', type: 'SEED', default: 42, min: 0, max: 4294967295, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'Blur', display: 'Blur', category: 'filter', description: 'Gaussian blur on IMAGE.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'radius', type: 'FLOAT', default: 4, min: 0, max: 100, step: 0.5 },
    ], output: [IMG_OUT] },
  { class_type: 'Sharpen', display: 'Sharpen', category: 'filter', description: 'Unsharp mask.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'amount', type: 'FLOAT', default: 0.5, min: 0, max: 3, step: 0.05 },
    ], output: [IMG_OUT] },
  { class_type: 'Invert', display: 'Invert', category: 'filter', description: 'Invert RGB, keep alpha.',
    input: [{ name: 'image', type: 'IMAGE' }], output: [IMG_OUT] },
  { class_type: 'Grayscale', display: 'Grayscale', category: 'filter', description: 'ITU-R BT.709 luminance.',
    input: [{ name: 'image', type: 'IMAGE' }], output: [IMG_OUT] },
  { class_type: 'Sepia', display: 'Sepia', category: 'filter', description: 'Vintage sepia tone.',
    input: [{ name: 'image', type: 'IMAGE' }], output: [IMG_OUT] },
  { class_type: 'BrightnessContrast', display: 'Brightness / Contrast', category: 'filter', description: 'Adjust brightness (-1..1) and contrast (-1..1).',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'brightness', type: 'FLOAT', default: 0, min: -1, max: 1, step: 0.01 },
      { name: 'contrast', type: 'FLOAT', default: 0, min: -1, max: 1, step: 0.01 },
    ], output: [IMG_OUT] },
  { class_type: 'HueSaturation', display: 'Hue / Saturation', category: 'filter', description: 'Rotate hue (deg), multiply saturation and lightness.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'hue', type: 'FLOAT', default: 0, min: -180, max: 180, step: 1 },
      { name: 'saturation', type: 'FLOAT', default: 1, min: 0, max: 3, step: 0.01 },
      { name: 'lightness', type: 'FLOAT', default: 1, min: 0, max: 3, step: 0.01 },
    ], output: [IMG_OUT] },
  { class_type: 'Posterize', display: 'Posterize', category: 'filter', description: 'Reduce color levels.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'levels', type: 'INT', default: 4, min: 2, max: 32, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'Pixelate', display: 'Pixelate', category: 'filter', description: 'Mosaic block average.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'size', type: 'INT', default: 8, min: 2, max: 128, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'Vignette', display: 'Vignette', category: 'filter', description: 'Darken corners.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'amount', type: 'FLOAT', default: 0.5, min: 0, max: 1, step: 0.01 },
    ], output: [IMG_OUT] },
  { class_type: 'Noise', display: 'Film Grain', category: 'filter', description: 'Add deterministic noise.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'amount', type: 'FLOAT', default: 0.2, min: 0, max: 1, step: 0.01 },
      { name: 'seed', type: 'SEED', default: 42, min: 0, max: 4294967295, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'Threshold', display: 'Threshold', category: 'filter', description: 'Binary black/white cutoff.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'threshold', type: 'INT', default: 128, min: 1, max: 254, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'Blend', display: 'Blend (Layer)', category: 'compose', description: 'Composite base IMAGE with a layer IMAGE using a blend mode.',
    input: [
      { name: 'base', type: 'IMAGE' },
      { name: 'layer', type: 'IMAGE' },
      { name: 'mode', type: 'COMBO', default: 'normal', options: ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity'] },
      { name: 'opacity', type: 'FLOAT', default: 1, min: 0, max: 1, step: 0.01 },
      { name: 'x', type: 'INT', default: 0, min: -8192, max: 8192, step: 1 },
      { name: 'y', type: 'INT', default: 0, min: -8192, max: 8192, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'Resize', display: 'Resize', category: 'compose', description: 'Bilinear resize.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'width', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
      { name: 'height', type: 'INT', default: 512, min: 16, max: 8192, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'Flip', display: 'Flip', category: 'compose', description: 'Mirror horizontally or vertically.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'horizontal', type: 'BOOLEAN', default: true },
    ], output: [IMG_OUT] },
  { class_type: 'Rotate90', display: 'Rotate 90', category: 'compose', description: 'Rotate in 90° steps.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'times', type: 'INT', default: 1, min: 0, max: 3, step: 1 },
    ], output: [IMG_OUT] },
  { class_type: 'LLMText', display: 'LLM Text', category: 'llm', description: 'Generate text with the connected local LLM (Ollama / LM Studio / llama.cpp).',
    input: [
      { name: 'system', type: 'STRING', default: 'You are a helpful art assistant. Reply concisely.', multiline: true },
      { name: 'prompt', type: 'STRING', default: 'Describe a dramatic sky for a fantasy illustration in one sentence.', multiline: true },
      { name: 'model', type: 'STRING', default: '' },
      { name: 'max_tokens', type: 'INT', default: 256, min: 16, max: 4096, step: 16 },
      { name: 'temperature', type: 'FLOAT', default: 0.8, min: 0, max: 2, step: 0.05 },
    ], output: [TXT_OUT] },
  { class_type: 'LLMPalette', display: 'LLM Palette', category: 'llm', description: 'Ask the local LLM for a color palette from a mood/prompt. Falls back to a deterministic palette if no LLM is connected.',
    input: [
      { name: 'mood', type: 'STRING', default: 'sunset over the sea', multiline: true },
      { name: 'count', type: 'INT', default: 5, min: 2, max: 10, step: 1 },
      { name: 'seed', type: 'SEED', default: 7, min: 0, max: 4294967295, step: 1 },
    ], output: [{ name: 'COLORS', type: 'STRING' }] },
  { class_type: 'SaveImage', display: 'Save Image', category: 'io', description: 'Save IMAGE to the output folder and expose it via GET /view.',
    input: [
      { name: 'image', type: 'IMAGE' },
      { name: 'filename_prefix', type: 'STRING', default: 'ComfyPaint' },
      { name: 'format', type: 'COMBO', default: 'png', options: ['png', 'jpg', 'webp'] },
    ], output: [] },
];

export const NODE_MAP: Record<string, NodeDef> = Object.fromEntries(NODE_DEFS.map(d => [d.class_type, d]));

/** ComfyUI-compatible /object_info payload */
export function objectInfo(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of NODE_DEFS) {
    const inputs: Record<string, unknown> = {};
    for (const s of d.input) {
      if (s.type === 'IMAGE' || s.type === 'MASK') { inputs[s.name] = [s.type, {}]; continue; }
      const opts: Record<string, unknown> = {};
      if (s.multiline) opts.multiline = true;
      opts.tooltip = s.description ?? '';
      let spec: unknown;
      if (s.type === 'COMBO') spec = s.options ?? [];
      else if (s.type === 'BOOLEAN') spec = ['False', 'True'];
      else if (['INT', 'FLOAT', 'STRING', 'SEED'].includes(s.type)) spec = [s.default, { min: s.min ?? 0, max: s.max ?? 1e9, step: s.step ?? 1 }];
      else spec = s.default ?? '';
      inputs[s.name] = [spec, opts];
    }
    out[d.class_type] = { input: { required: inputs }, input_order: { required: d.input.map(i => i.name) }, output: d.output.map(o => o.type), output_name: d.output.map(o => o.name), name: d.display, display_name: d.display, description: d.description, category: d.category, output_node: d.output.length === 0 };
  }
  return out;
}
