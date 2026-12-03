import type { IslandGlassQuality } from "./types";

/** What the browser and device say about themselves. */
export interface IslandGlassCapabilities {
  /** Only Chromium runs SVG filters on a backdrop. */
  chromium: boolean;
  /** In-app webviews drop frames on SVG backdrops. */
  webview?: boolean;
  memory?: number;
  cores?: number;
  saveData?: boolean;
}

/** Pick the heaviest glass this device can morph smoothly. */
export function resolveGlassQuality(
  wanted: IslandGlassQuality,
  { chromium, webview, memory, cores, saveData }: IslandGlassCapabilities,
): Exclude<IslandGlassQuality, "auto"> {
  if (wanted === "solid" || wanted === "blur") return wanted;
  if (!chromium) return "blur";
  if (wanted === "lens") return "lens";
  if ((memory !== undefined && memory <= 2) || (cores !== undefined && cores <= 2)) return "solid";
  const weak = (memory !== undefined && memory < 4) || (cores !== undefined && cores < 6) || saveData || webview;
  return weak ? "blur" : "lens";
}

/**
 * Displacement map for the glass rim. `alpha` is the shape's coverage (0..255,
 * one byte per pixel). Each output pixel says how far to bend the backdrop:
 * red = sideways, green = up/down, 128 = not at all. The bend is strongest at
 * the rim and gone `depth` px inside, so text in the middle stays sharp.
 */
export function buildLensMap(alpha: Uint8ClampedArray, width: number, height: number, depth: number): Uint8ClampedArray<ArrayBuffer> {
  const field = new Float32Array(width * height);
  for (let i = 0; i < field.length; i++) field[i] = (alpha[i] ?? 0) / 255;
  // Two box blurs turn the hard edge into a smooth bevel about `depth` px wide.
  const radius = Math.max(1, Math.round(depth / 2));
  const scratch = new Float32Array(field.length);
  for (let pass = 0; pass < 2; pass++) {
    blurLines(field, scratch, width, height, radius, true);
    blurLines(scratch, field, width, height, radius, false);
  }
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : (field[y * width + x] ?? 0));
  const data = new Uint8ClampedArray(width * height * 4);
  // Steepest slope of the bevel, so the rim uses the full range.
  const gain = (radius * 2 + 1) * 1.05;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const inside = (alpha[y * width + x] ?? 0) > 0;
      const gx = inside ? ((at(x + 1, y) - at(x - 1, y)) / 2) * gain : 0;
      const gy = inside ? ((at(x, y + 1) - at(x, y - 1)) / 2) * gain : 0;
      const length = Math.hypot(gx, gy);
      const limit = length > 1 ? 1 / length : 1;
      // Gradients point inward; a convex lens pulls the backdrop from further in.
      data[i] = Math.round(128 + gx * limit * 127);
      data[i + 1] = Math.round(128 + gy * limit * 127);
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
  return data;
}

function blurLines(from: Float32Array, to: Float32Array, width: number, height: number, radius: number, horizontal: boolean) {
  const lines = horizontal ? height : width;
  const length = horizontal ? width : height;
  const step = horizontal ? 1 : width;
  const size = radius * 2 + 1;
  for (let line = 0; line < lines; line++) {
    const start = horizontal ? line * width : line;
    let sum = 0;
    for (let k = 0; k <= radius && k < length; k++) sum += from[start + k * step] ?? 0;
    for (let k = 0; k < length; k++) {
      to[start + k * step] = sum / size;
      const enter = k + radius + 1;
      const exit = k - radius;
      if (enter < length) sum += from[start + enter * step] ?? 0;
      if (exit >= 0) sum -= from[start + exit * step] ?? 0;
    }
  }
}
