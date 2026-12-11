// Executor page script: runs a validated workflow graph inside the hidden
// Electron window (Canvas2D available). Pure-pixel filters come from the
// shared imageops module so behavior matches the studio filters exactly.
import { NODE_MAP } from '../shared/nodes.js';
import {
  Img, gaussianBlur, sharpen, invert, grayscale, sepia, brightnessContrast,
  hueSaturation, posterize, pixelate as pixelateOp, vignette, threshold as thresholdOp, noise as noiseOp,
} from '../shared/imageops.js';

interface ExecutorBridge {
  onExecuteJob(cb: (job: ExecutorJob) => void): void;
  onInterrupt(cb: () => void): void;
  emitEvent(e: unknown): void;
  saveImage(bytes: ArrayBuffer, meta: Record<string, unknown>): Promise<string>;
  llmRequest(payload: unknown): Promise<string>;
}
declare const comfyExecutor: ExecutorBridge;

interface ExecutorJob {
  prompt_id: string;
  graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  order: string[];
  uploadsDir: string;
}

type Outputs = Record<string, unknown[]>;
let interrupted = false;
comfyExecutor.onInterrupt(() => { interrupted = true; });

function canvasOf(img: Img): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  c.getContext('2d')!.putImageData(new ImageData(img.data.slice(), img.width, img.height), 0, 0);
  return c;
}
function imgOf(c: HTMLCanvasElement): Img {
  const ctx = c.getContext('2d')!;
  const d = ctx.getImageData(0, 0, c.width, c.height);
  return { data: d.data, width: d.width, height: d.height };
}
function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function parseColor(color: string): [number, number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(color ?? '').trim());
  if (!m) return [0, 0, 0, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
}

function loadUpload(dir: string, name: string): Promise<Img> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = 'file:///' + (dir.replace(/\\/g, '/').replace(/^\/+/, '')).replace(/#/g, '%23') + '/' + encodeURIComponent(name);
    img.onload = () => {
      const c = newCanvas(img.naturalWidth, img.naturalHeight);
      c.getContext('2d')!.drawImage(img, 0, 0);
      resolve(imgOf(c));
    };
    img.onerror = () => reject(new Error(`cannot load upload image: ${name}`));
    img.src = url;
  });
}

function seededNoise(w: number, h: number, seed: number): Img {
  let s = seed >>> 0 || 1;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    const v = Math.round(rand() * 255);
    data[i] = data[i + 1] = data[i + 2] = v;
    data[i + 3] = 255;
  }
  return { data, width: w, height: h };
}

type NodeImpl = (inputs: Record<string, unknown>, job: ExecutorJob) => Promise<unknown[]> | unknown[];

const IMPLS: Record<string, NodeImpl> = {
  NewImage: inputs => {
    const w = Math.round(Number(inputs.width) || 512), h = Math.round(Number(inputs.height) || 512);
    const c = newCanvas(w, h);
    const [r, g, b] = parseColor(String(inputs.color));
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(0, 0, w, h);
    return [imgOf(c)];
  },
  LoadImage: async (inputs, job) => [await loadUpload(job.uploadsDir, String(inputs.image))],
  GradientImage: inputs => {
    const w = Math.round(Number(inputs.width) || 512), h = Math.round(Number(inputs.height) || 512);
    const c = newCanvas(w, h);
    const ctx = c.getContext('2d')!;
    const a = String(inputs.color_a ?? '#000000'), b = String(inputs.color_b ?? '#ffffff');
    const angle = Number(inputs.angle ?? 90) * Math.PI / 180;
    const cx = w / 2, cy = h / 2, len = Math.abs(w * Math.cos(angle)) + Math.abs(h * Math.sin(angle));
    const grad = inputs.mode === 'radial'
      ? ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(cx, cy))
      : ctx.createLinearGradient(cx - Math.cos(angle) * len / 2, cy - Math.sin(angle) * len / 2, cx + Math.cos(angle) * len / 2, cy + Math.sin(angle) * len / 2);
    grad.addColorStop(0, a); grad.addColorStop(1, b);
    ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);
    return [imgOf(c)];
  },
  NoiseImage: inputs => [seededNoise(Math.round(Number(inputs.width) || 512), Math.round(Number(inputs.height) || 512), Number(inputs.seed) || 42)],
  Blur: inputs => [gaussianBlur(inputs.image as Img, Number(inputs.radius) || 4)],
  Sharpen: inputs => [sharpen(inputs.image as Img, Number(inputs.amount ?? 0.5))],
  Invert: inputs => [invert(inputs.image as Img)],
  Grayscale: inputs => [grayscale(inputs.image as Img)],
  Sepia: inputs => [sepia(inputs.image as Img)],
  BrightnessContrast: inputs => [brightnessContrast(inputs.image as Img, Number(inputs.brightness ?? 0), Number(inputs.contrast ?? 0))],
  HueSaturation: inputs => [hueSaturation(inputs.image as Img, Number(inputs.hue ?? 0), Number(inputs.saturation ?? 1), Number(inputs.lightness ?? 1))],
  Posterize: inputs => [posterize(inputs.image as Img, Math.round(Number(inputs.levels) || 4))],
  Pixelate: inputs => [pixelateOp(inputs.image as Img, Math.round(Number(inputs.size) || 8))],
  Vignette: inputs => [vignette(inputs.image as Img, Number(inputs.amount ?? 0.5))],
  Noise: inputs => [noiseOp(inputs.image as Img, Number(inputs.amount ?? 0.2), Number(inputs.seed) || 42)],
  Threshold: inputs => [thresholdOp(inputs.image as Img, Number(inputs.threshold) || 128)],
  Blend: inputs => {
    const base = inputs.base as Img, layer = inputs.layer as Img;
    const c = newCanvas(Math.max(base.width, layer.width), Math.max(base.height, layer.height));
    const ctx = c.getContext('2d')!;
    ctx.drawImage(canvasOf(base), 0, 0);
    ctx.globalCompositeOperation = String(inputs.mode ?? 'normal') as GlobalCompositeOperation;
    ctx.globalAlpha = Math.max(0, Math.min(1, Number(inputs.opacity ?? 1)));
    ctx.drawImage(canvasOf(layer), Math.round(Number(inputs.x ?? 0)), Math.round(Number(inputs.y ?? 0)));
    return [imgOf(c)];
  },
  Resize: inputs => {
    const src = inputs.image as Img;
    const w = Math.round(Number(inputs.width) || src.width), h = Math.round(Number(inputs.height) || src.height);
    const c = newCanvas(w, h);
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvasOf(src), 0, 0, w, h);
    return [imgOf(c)];
  },
  Flip: inputs => {
    const src = inputs.image as Img;
    const c = newCanvas(src.width, src.height);
    const ctx = c.getContext('2d')!;
    if (inputs.horizontal !== false) { ctx.translate(src.width, 0); ctx.scale(-1, 1); }
    else { ctx.translate(0, src.height); ctx.scale(1, -1); }
    ctx.drawImage(canvasOf(src), 0, 0);
    return [imgOf(c)];
  },
  Rotate90: inputs => {
    const src = inputs.image as Img;
    const times = ((Number(inputs.times) || 0) % 4 + 4) % 4;
    let cur = src;
    for (let t = 0; t < times; t++) {
      const c = newCanvas(cur.height, cur.width);
      const ctx = c.getContext('2d')!;
      ctx.translate(c.width, 0); ctx.rotate(Math.PI / 2);
      ctx.drawImage(canvasOf(cur), 0, 0);
      cur = imgOf(c);
    }
    return [cur];
  },
  LLMText: async inputs => {
    const text = await comfyExecutor.llmRequest({
      system: String(inputs.system ?? ''),
      prompt: String(inputs.prompt ?? ''),
      model: inputs.model ? String(inputs.model) : undefined,
      max_tokens: Number(inputs.max_tokens) || 256,
      temperature: Number(inputs.temperature ?? 0.8),
    });
    return [text];
  },
  LLMPalette: async inputs => {
    const count = Math.max(2, Math.min(10, Math.round(Number(inputs.count) || 5)));
    let colors: string[] = [];
    try {
      const text = await comfyExecutor.llmRequest({
        system: 'You output only hex colors, one per line, nothing else.',
        prompt: `Give ${count} hex colors (#rrggbb) for a palette about: ${String(inputs.mood ?? '')}`,
        max_tokens: 200, temperature: 0.9,
      });
      colors = (text.match(/#[0-9a-fA-F]{6}/g) ?? []).slice(0, count);
    } catch { /* fall through to deterministic palette */ }
    if (colors.length < 2) {
      let s = (Number(inputs.seed) || 7) >>> 0 || 1;
      const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
      const baseHue = rand() * 360;
      colors = Array.from({ length: count }, (_, i) => {
        const hue = (baseHue + i * (360 / count)) % 360;
        const sat = 0.5 + rand() * 0.4, lig = 0.3 + rand() * 0.5;
        const f = (n: number) => {
          const k = (n + hue / 30) % 12;
          const a = sat * Math.min(lig, 1 - lig);
          const v = lig - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
          return Math.round(255 * v).toString(16).padStart(2, '0');
        };
        return `#${f(0)}${f(8)}${f(4)}`;
      });
    }
    return [JSON.stringify(colors)];
  },
  SaveImage: async (inputs, job) => {
    const img = inputs.image as Img;
    const canvas = canvasOf(img);
    const format = String(inputs.format ?? 'png');
    const mime = format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
    const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, mime, 0.92));
    if (!blob) throw new Error('canvas toBlob failed');
    const filename = await comfyExecutor.saveImage(await blob.arrayBuffer(), {
      prompt_id: job.prompt_id, prefix: String(inputs.filename_prefix ?? 'ComfyPaint'), format,
    });
    return [{ images: [{ filename, subfolder: '', type: 'output' }] }];
  },
};

async function runJob(job: ExecutorJob) {
  interrupted = false;
  const store: Outputs = {};
  const nodeOutputs: Record<string, Record<string, unknown>> = {};
  try {
    for (const id of job.order) {
      if (interrupted) throw Object.assign(new Error('interrupted by user'), { interrupted: true });
      const node = job.graph[id];
      const def = NODE_MAP[node.class_type];
      if (!def) throw new Error(`unknown node ${node.class_type}`);
      comfyExecutor.emitEvent({ type: 'executing', node: id });
      comfyExecutor.emitEvent({ type: 'progress', node: id, value: 0, max: 1 });
      // resolve links [refId, slot] to stored outputs
      const resolved: Record<string, unknown> = { ...node.inputs };
      for (const spec of def.input) {
        const v = resolved[spec.name];
        if (Array.isArray(v) && typeof v[0] === 'string' && store[v[0] as string]) {
          const arr = store[v[0] as string];
          const slot = Math.min(arr.length - 1, Math.max(0, Number(v[1]) || 0));
          resolved[spec.name] = arr[slot];
        }
      }
      const impl = IMPLS[node.class_type];
      if (!impl) throw new Error(`no implementation for ${node.class_type}`);
      const out = await impl(resolved, job);
      store[id] = out;
      const serialized: Record<string, unknown> = {};
      def.output.forEach((o, i) => { if (out[i] && typeof out[i] === 'object' && 'images' in (out[i] as object)) serialized[o.name] = out[i]; });
      if (Object.keys(serialized).length) nodeOutputs[id] = serialized;
      comfyExecutor.emitEvent({ type: 'progress', node: id, value: 1, max: 1 });
      comfyExecutor.emitEvent({ type: 'executed', node: id, outputs: nodeOutputs[id] ?? {} });
    }
    comfyExecutor.emitEvent({ type: 'done', success: true, outputs: nodeOutputs });
  } catch (err) {
    const e = err as Error & { interrupted?: boolean };
    comfyExecutor.emitEvent({ type: 'exec_error', node: null, error: e.message });
    comfyExecutor.emitEvent({ type: 'done', success: !!e.interrupted, outputs: nodeOutputs, error: e.interrupted ? 'interrupted' : e.message });
  }
}

comfyExecutor.onExecuteJob(job => { void runJob(job); });
