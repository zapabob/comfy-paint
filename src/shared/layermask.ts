// Raster layer mask math (DOM-free so node:test can drive it directly).
// A layer mask is a canvas-sized alpha surface stored on the layer:
//   mask canvas alpha channel == visibility multiplier (0 = hidden, 255 = shown),
//   mask canvas RGB == white so the mask reads as grayscale in thumbnails.
// Painting on the mask follows Photoshop conventions: light paint reveals,
// dark paint hides, black/eraser erases visibility.

/** Rec.709 luminance of a paint color normalized to 0..1. */
export function paintLuminance(color: [number, number, number]): number {
  const v = 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
  return Math.max(0, Math.min(1, v / 255));
}

/**
 * How one mask stroke pass transfers onto the mask, Photoshop-style:
 * the paint color's luminance splits the stroke alpha into a reveal
 * (source-over) weight and a hide (destination-out) weight.
 * Erasing is pure hide (reveal = 0).
 */
export function maskStrokeWeights(
  color: [number, number, number] | null,
  strokeAlpha: number,
): { reveal: number; hide: number } {
  const a = Math.max(0, Math.min(1, strokeAlpha));
  if (!color) return { reveal: 0, hide: a }; // eraser
  const v = paintLuminance(color);
  return { reveal: a * v, hide: a * (1 - v) };
}

/**
 * Resulting mask value (0..255) after applying reveal/hide weights to an
 * existing mask value — mirrors the canvas two-pass compositing used by the
 * studio (source-over reveal, then destination-out hide).
 */
export function maskValueAfter(existing: number, reveal: number, hide: number): number {
  const m = Math.max(0, Math.min(255, existing)) / 255;
  const r = Math.max(0, Math.min(1, reveal));
  const h = Math.max(0, Math.min(1, hide));
  const after = (m + r * (1 - m)) * (1 - h);
  return Math.round(after * 255);
}

/** A fully-revealing fresh mask (alpha 255 everywhere, white RGB). */
export function freshMaskRgba(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255; rgba[i + 3] = 255;
  }
  return rgba;
}

/** Extract the mask plane (visibility per pixel) from a mask canvas RGBA buffer. */
export function maskPlaneFromRgba(rgba: Uint8Array): Uint8Array {
  const n = rgba.length / 4;
  const plane = new Uint8Array(n);
  for (let p = 0, i = 3; p < n; p++, i += 4) plane[p] = rgba[i];
  return plane;
}

/** Build mask-canvas RGBA (white RGB + alpha = plane) from a PSD mask plane. */
export function rgbaFromMaskPlane(plane: Uint8Array): Uint8Array {
  const rgba = new Uint8Array(plane.length * 4);
  for (let p = 0, i = 0; p < plane.length; p++, i += 4) {
    rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255; rgba[i + 3] = plane[p];
  }
  return rgba;
}

/**
 * Bake a mask plane into a layer's alpha (used where masks must be flattened,
 * e.g. merge operations without a live mask surface).
 */
export function bakeMaskIntoRgba(rgba: Uint8Array, plane: Uint8Array): Uint8Array {
  const out = new Uint8Array(rgba);
  for (let p = 0, i = 3; p < plane.length; p++, i += 4) out[i] = Math.round((out[i] / 255) * (plane[p] / 255) * 255);
  return out;
}
