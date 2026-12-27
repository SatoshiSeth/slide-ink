import { decodePixels, type Pixels } from "./images";
import { clamp01, luminance, parsePercent } from "./theme";
import type { ConvertHost, Rgba, ThemeScope, XmlNode } from "./types";
import { child } from "./xml";

export interface Recolor {
  readonly dark: Rgba;
  readonly light: Rgba;
  readonly gray: boolean;
}

const level = (value: number): Rgba => ({ r: value, g: value, b: value, a: 1 });

export function readRecolor(blip: XmlNode | undefined, theme: ThemeScope, placeholder?: Rgba): Recolor | null {
  const [dark, light] = (child(blip, "duotone")?.children ?? []).map((color) => theme.color(color, placeholder));
  if (dark && light) return { dark, light, gray: true };
  if (child(blip, "grayscl")) return { dark: level(0), light: level(1), gray: true };
  const lum = child(blip, "lum")?.attrs;
  const bright = parsePercent(lum?.bright);
  const contrast = parsePercent(lum?.contrast);
  if (!bright && !contrast) return null;
  const slope = contrast > 0 ? 1 / Math.max(0.01, 1 - contrast) : 1 + contrast;
  const start = 0.5 - slope / 2 + bright;
  return { dark: level(start), light: level(start + slope), gray: false };
}

const USUAL_BRIGHTNESS = 0.7;

export function flatRecolor({ dark, light }: Recolor): Rgba | null {
  const spread = Math.max(0, (light.r - dark.r + light.g - dark.g + light.b - dark.b) / 3);
  const a = 1 - spread;
  if (a <= 0) return null;
  const mix = (from: number, to: number): number =>
    Math.min(1, Math.max(0, (from + (to - from - spread) * USUAL_BRIGHTNESS) / a));
  return { r: mix(dark.r, light.r), g: mix(dark.g, light.g), b: mix(dark.b, light.b), a };
}

export function pictureDpi(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dpi = 0;
  if (view.getUint32(0) === 0xffd8ffe0) {
    dpi = view.getUint16(14) * [0, 1, 2.54][bytes[13]!]!;
  } else if (bytes[0] === 0x89) {
    for (let at = 8; at + 17 < bytes.length; at += view.getUint32(at) + 12) {
      if (view.getUint32(at + 4) === 0x70485973 && bytes[at + 16] === 1) dpi = view.getUint32(at + 8) * 0.0254;
    }
  }
  return dpi > 1 ? dpi : 96;
}

export const recolorColor =
  ({ dark, light, gray }: Recolor) =>
  (color: Rgba): Rgba => {
    const shade = luminance(color.r, color.g, color.b);
    const mix = (key: "r" | "g" | "b"): number => clamp01(dark[key] + (light[key] - dark[key]) * (gray ? shade : color[key]));
    return { r: mix("r"), g: mix("g"), b: mix("b"), a: color.a };
  };

export async function recolorPixels(
  bytes: Uint8Array,
  mime: string,
  host: ConvertHost,
  { dark, light, gray }: Recolor,
): Promise<Pixels<Uint8ClampedArray> | null> {
  const pixels = decodePixels(bytes) ?? (await host.decodeImage?.(bytes, mime));
  if (!pixels) return null;
  const { rgba } = pixels;
  const from = [dark.r, dark.g, dark.b];
  const spread = [light.r - dark.r, light.g - dark.g, light.b - dark.b];
  for (let i = 0; i < rgba.length; i += 4) {
    const shade = luminance(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!);
    for (let k = 0; k < 3; k++) rgba[i + k] = from[k]! * 255 + spread[k]! * (gray ? shade : rgba[i + k]!);
  }
  return pixels;
}
