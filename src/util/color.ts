export function parseColorToRgb(color: string): { r: number; g: number; b: number } {
  const s = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s)?.[1];
  if (hex) {
    const n = Number.parseInt(hex.length === 3 ? hex.replace(/./g, "$&$&") : hex, 16);
    return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
  if (rgbMatch) {
    return {
      r: Math.min(255, Number(rgbMatch[1])) / 255,
      g: Math.min(255, Number(rgbMatch[2])) / 255,
      b: Math.min(255, Number(rgbMatch[3])) / 255,
    };
  }
  return { r: 0, g: 0, b: 0 };
}
