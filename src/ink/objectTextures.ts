import type { ImageAssetProvider, SlideObject } from "../contracts";
import { clamp, finiteOr } from "../util/numbers";
import { renderTextBoxToCanvas } from "./textLayout";

interface CachedTexEntry {
  texture: WebGLTexture;
  key: string;
}

const SCALE_BUCKETS = [1, 1.5, 2, 3, 4];

function quantizeScale(scale: number): number {
  const clamped = clamp(finiteOr(scale, 1), 1, 4);
  return SCALE_BUCKETS.find((b) => clamped <= b) ?? 4;
}

function buildPlaceholderCanvas(status: "loading" | "missing"): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const w = 240, h = 160;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    return null;
  }

  ctx.fillStyle = "rgba(148, 163, 184, 0.14)";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(100, 116, 139, 0.45)";
  ctx.lineWidth = 3;
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([10, 8]);
  ctx.strokeRect(4, 4, w - 8, h - 8);
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);

  const cx = w * 0.5, cy = h * 0.44;
  ctx.strokeStyle = "rgba(100, 116, 139, 0.6)";
  ctx.strokeRect(cx - 26, cy - 18, 52, 36);
  ctx.beginPath();
  ctx.arc(cx - 10, cy - 6, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(100, 116, 139, 0.6)";
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx - 22, cy + 14);
  ctx.lineTo(cx - 6, cy - 2);
  ctx.lineTo(cx + 5, cy + 8);
  ctx.lineTo(cx + 14, cy + 1);
  ctx.lineTo(cx + 22, cy + 14);
  ctx.stroke();

  ctx.fillStyle = "rgba(71, 85, 105, 0.72)";
  ctx.font = "500 13px Helvetica, Arial, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(status === "loading" ? "Loading image..." : "Image syncing...", cx, h * 0.77);
  return canvas;
}

function uploadTexture(gl: WebGL2RenderingContext, source: TexImageSource): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return tex;
}

export class SlideObjectTextureCache {
  private readonly textures = new Map<string, CachedTexEntry>();
  private readonly placeholders: Record<"loading" | "missing", WebGLTexture | null> = {
    loading: null,
    missing: null,
  };

  getTexture(
    gl: WebGL2RenderingContext,
    obj: SlideObject,
    pixelScale: number,
    imageProvider?: ImageAssetProvider
  ): WebGLTexture | null {
    if (obj.type === "image") {
      const key = `img:${obj.file}`;
      const existing = this.textures.get(key);
      if (existing) return existing.texture;
      const record = imageProvider?.get(obj.file);
      if (!record || record.status === "missing") return this.getPlaceholderTexture(gl, "missing");
      if (record.status === "loading" || !record.source) return this.getPlaceholderTexture(gl, "loading");
      const tex = uploadTexture(gl, record.source as TexImageSource);
      if (!tex) return this.getPlaceholderTexture(gl, "missing");
      this.textures.set(key, { texture: tex, key });
      return tex;
    }

    const bucket = quantizeScale(pixelScale);
    const key = `text:${obj.id}:${bucket}:${obj.width}:${obj.height}`;
    const existing = this.textures.get(obj.id);
    if (existing && existing.key === key) return existing.texture;
    if (existing) {
      gl.deleteTexture(existing.texture);
      this.textures.delete(obj.id);
    }
    const canvas = renderTextBoxToCanvas(obj, bucket);
    if (!canvas) return null;
    try {
      const tex = uploadTexture(gl, canvas);
      if (!tex) return null;
      this.textures.set(obj.id, { texture: tex, key });
      return tex;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  prune(gl: WebGL2RenderingContext | null, activeObjects: readonly SlideObject[]): void {
    const keepKeys = new Set(activeObjects.map((o) => (o.type === "image" ? `img:${o.file}` : o.id)));
    for (const [k, entry] of Array.from(this.textures.entries())) {
      if (!keepKeys.has(k)) {
        if (gl) gl.deleteTexture(entry.texture);
        this.textures.delete(k);
      }
    }
  }

  clear(gl: WebGL2RenderingContext | null): void {
    for (const entry of this.textures.values()) {
      if (gl) gl.deleteTexture(entry.texture);
    }
    this.textures.clear();
    for (const key of ["loading", "missing"] as const) {
      if (gl && this.placeholders[key]) gl.deleteTexture(this.placeholders[key]);
      this.placeholders[key] = null;
    }
  }

  private getPlaceholderTexture(
    gl: WebGL2RenderingContext,
    status: "loading" | "missing"
  ): WebGLTexture | null {
    if (this.placeholders[status]) return this.placeholders[status];
    const canvas = buildPlaceholderCanvas(status);
    if (!canvas) return null;
    try {
      const tex = uploadTexture(gl, canvas);
      this.placeholders[status] = tex;
      return tex;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
