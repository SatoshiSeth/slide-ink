import type { DeckLayer, ImageAssetProvider, InkTool, SlideObject, Stroke } from "../contracts";
import { clamp, isFiniteNumber } from "../util/numbers";
import { recordWebGlContextLost, recordWebGlUnavailable } from "./counters";
import { SlideObjectTextureCache } from "./objectTextures";
import {
  buildLayerOrderInfo,
  compareSlideItemDrawOrder,
  orderSlideItemsForDraw,
  type DrawableSlideItem,
  type LayerOrderInfo,
} from "./strokeOrder";
import {
  getCachedStrokeShape,
  isDrawableInkTool,
  resolveStrokeOpacity,
  resolveStyleOpacity,
} from "./strokeShape";
import { parseColorToRgb } from "../util/color";

export const MAX_GL_CANVAS_PIXELS = 16_777_216;

const FLOATS_PER_SEG = 11;
const BYTES_PER_SEG = FLOATS_PER_SEG * 4;
const FLOATS_PER_PENCIL_SEG = 13;
const BYTES_PER_PENCIL_SEG = FLOATS_PER_PENCIL_SEG * 4;
const CAP_HALF_STEPS = 12;
const VERTS_PER_INSTANCE = (CAP_HALF_STEPS + 1) * 4;
const Z_TOP = 0.96;
const Z_SPAN = 1.84;

const SOLID_ATTRIBS: readonly [number, number, number][] = [
  [0, 3, 0], [1, 3, 12], [2, 4, 24], [3, 1, 40],
];
const PENCIL_ATTRIBS: readonly [number, number, number][] = [
  [0, 4, 0], [1, 4, 16], [2, 4, 32], [3, 1, 48],
];

function buildCapsuleVertexShader(pencil: boolean): string {
  const vecType = pencil ? "vec4" : "vec3";
  const xyz = pencil ? ".xyz" : "";
  const outs = pencil
    ? "flat out vec4 vA;\nflat out vec4 vB;\nflat out vec4 vC;"
    : "flat out vec4 C;";
  const assign = pencil ? "vA=a;\n  vB=b;\n  vC=c;" : "C=c;";
  return `#version 300 es
precision highp float;
layout(location=0) in ${vecType} a;
layout(location=1) in ${vecType} b;
layout(location=2) in vec4 c;
layout(location=3) in float z;
uniform vec4 view;
${outs}
void main(){
  vec2 d=b.xy-a.xy;
  float l=length(d),diff=a.z-b.z,idx=float(gl_VertexID>>1),s=(gl_VertexID&1)==0?1.0:-1.0;
  vec3 q;vec2 u,n;float t;
  if(l<=abs(diff)+1e-4){
    q=a.z>=b.z?a${xyz}:b${xyz};u=vec2(1.0,0.0);n=vec2(0.0,1.0);
    t=3.14159265*idx/${CAP_HALF_STEPS * 2 + 1}.0;
  }else{
    u=d/l;n=vec2(-u.y,u.x);
    float t0=acos(clamp(diff/l,-1.0,1.0));
    if(idx<${CAP_HALF_STEPS}.5){q=b${xyz};t=t0*idx/${CAP_HALF_STEPS}.0;}
    else{q=a${xyz};t=t0+(3.14159265-t0)*(idx-${CAP_HALF_STEPS + 1}.0)/${CAP_HALF_STEPS}.0;}
  }
  vec2 p=q.xy+q.z*(u*cos(t)+n*s*sin(t));
  gl_Position=vec4((p-view.xy)/view.zw*vec2(2.0,-2.0)+vec2(-1.0,1.0),z,1.0);
  ${assign}
}`;
}

const VERTEX_SHADER = buildCapsuleVertexShader(false);
const PENCIL_VERTEX_SHADER = buildCapsuleVertexShader(true);

const FRAGMENT_SHADER = `#version 300 es
precision mediump float;
flat in vec4 C;
out vec4 o;
void main(){o=vec4(C.rgb*C.a,C.a);}`;

const PENCIL_FRAGMENT_SHADER = `#version 300 es
precision highp float;
flat in vec4 vA;
flat in vec4 vB;
flat in vec4 vC;
uniform vec4 uSlideMap;
uniform vec2 uPxOff;
out vec4 o;
float hash21(ivec2 p){
  uvec2 q=uvec2(p+ivec2(32768,32768))*uvec2(1597334673u,3812015801u);
  uint n=(q.x^q.y)*1597334673u;
  n^=n>>15u;
  return float(n)*(1.0/4294967295.0);
}
float vnoise(vec2 p){
  vec2 i=floor(p),f=fract(p),u=f*f*(3.0-2.0*f);
  ivec2 ip=ivec2(i);
  float a=hash21(ip),b=hash21(ip+ivec2(1,0)),c=hash21(ip+ivec2(0,1)),d=hash21(ip+ivec2(1,1));
  return mix(mix(a,b,u.x),mix(c,d,u.x),u.y);
}
vec2 rot2(vec2 p,float cs,float sn){return vec2(p.x*cs-p.y*sn,p.x*sn+p.y*cs);}
void main(){
  float px=floor(gl_FragCoord.x)+uPxOff.x+0.5;
  float py=uPxOff.y-floor(gl_FragCoord.y)-0.5;
  vec2 pos=uSlideMap.xy+vec2(px,py)*uSlideMap.zw;
  vec2 ab=vB.xy-vA.xy;
  float abLenSq=dot(ab,ab);
  float tSeg=abLenSq>1e-6?clamp(dot(pos-vA.xy,ab)/abLenSq,0.0,1.0):0.0;
  float dark=mix(vA.w,vB.w,tSeg);
  float n1=vnoise(rot2(pos,0.809,0.588)*1.18);
  float n2=vnoise(rot2(pos,0.259,0.966)*2.60+vec2(31.7,14.2));
  float n3=vnoise(rot2(pos,-0.643,0.766)*5.10+vec2(7.4,53.9));
  float microW=smoothstep(0.42,0.10,max(uSlideMap.z,uSlideMap.w))*0.26;
  float tooth=n1*0.40+n2*(0.60-microW)+n3*microW;
  float ridge=1.0-abs(n1*2.0-1.0);
  float grain=tooth*0.74+min(ridge,n2*1.12)*0.26;
  float thresh=0.86-dark*0.74;
  float cov=smoothstep(thresh-0.16,thresh+0.15,grain);
  float a=vC.a*clamp(max(dark*dark*0.24,cov*(0.34+0.66*dark)),0.0,1.0);
  o=vec4(vC.rgb*a,a);
}`;

const QUAD_VERTEX_SHADER = `#version 300 es
precision highp float;
uniform vec4 view;
uniform vec4 uRect;
uniform vec2 uRot;
uniform float uZ;
out vec2 vUv;
void main(){
  int id=gl_VertexID;
  vec2 corner=vec2((id==1||id==2||id==5)?1.0:-1.0,(id==2||id==4||id==5)?1.0:-1.0);
  vec2 local=corner*uRect.zw;
  vec2 p=uRect.xy+vec2(local.x*uRot.x-local.y*uRot.y,local.x*uRot.y+local.y*uRot.x);
  gl_Position=vec4((p-view.xy)/view.zw*vec2(2.0,-2.0)+vec2(-1.0,1.0),uZ,1.0);
  vUv=corner*0.5+0.5;
}`;

const QUAD_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
uniform float uOpacity;
out vec4 o;
void main(){o=texture(uTex,vUv)*uOpacity;}`;

const shapedSegCount = (shaped: Float32Array, stride = 3): number => {
  const pts = Math.floor(shaped.length / stride);
  return pts <= 0 ? 0 : Math.max(1, pts - 1);
};

function packSolidShaped(
  shaped: Float32Array, color: string, a: number, z: number,
  out: Float32Array, floatOffset: number
): number {
  const pts = Math.floor(shaped.length / 3);
  if (pts <= 0) return 0;
  const { r, g, b } = parseColorToRgb(color);
  const segs = Math.max(1, pts - 1);
  for (let i = 0, o = floatOffset; i < segs; i++, o += FLOATS_PER_SEG) {
    const i0 = i * 3, i1 = Math.min(pts - 1, i + 1) * 3;
    out[o] = shaped[i0]!;
    out[o + 1] = shaped[i0 + 1]!;
    out[o + 2] = shaped[i0 + 2]!;
    out[o + 3] = shaped[i1]!;
    out[o + 4] = shaped[i1 + 1]!;
    out[o + 5] = shaped[i1 + 2]!;
    out[o + 6] = r;
    out[o + 7] = g;
    out[o + 8] = b;
    out[o + 9] = a;
    out[o + 10] = z;
  }
  return segs;
}

function packPencilShaped(
  shaped: Float32Array, color: string, a: number, z: number,
  out: Float32Array, floatOffset: number
): number {
  const pts = Math.floor(shaped.length / 4);
  if (pts <= 0) return 0;
  const { r, g, b } = parseColorToRgb(color);
  const segs = Math.max(1, pts - 1);
  for (let i = 0, o = floatOffset; i < segs; i++, o += FLOATS_PER_PENCIL_SEG) {
    const i0 = i * 4, i1 = Math.min(pts - 1, i + 1) * 4;
    out[o] = shaped[i0]!;
    out[o + 1] = shaped[i0 + 1]!;
    out[o + 2] = shaped[i0 + 2]!;
    out[o + 3] = shaped[i0 + 3]!;
    out[o + 4] = shaped[i1]!;
    out[o + 5] = shaped[i1 + 1]!;
    out[o + 6] = shaped[i1 + 2]!;
    out[o + 7] = shaped[i1 + 3]!;
    out[o + 8] = r;
    out[o + 9] = g;
    out[o + 10] = b;
    out[o + 11] = a;
    out[o + 12] = z;
  }
  return segs;
}

interface BufferSlot {
  buffer: WebGLBuffer | null;
  capacitySegs: number;
  segCount: number;
}

const emptySlot = (buffer: WebGLBuffer | null = null): BufferSlot => ({
  buffer,
  capacitySegs: 0,
  segCount: 0,
});

function growFloat32(arr: Float32Array<ArrayBuffer>, needed: number): Float32Array<ArrayBuffer> {
  if (needed <= arr.length) return arr;
  let next = arr.length;
  while (next < needed) next *= 2;
  return new Float32Array(next);
}

type DrawCommand =
  | {
      kind: "stroke-run";
      pencil: boolean;
      bucketKey: string;
      startSeg: number;
      segCount: number;
      endItemIndex: number;
    }
  | { kind: "object"; object: SlideObject; z: number; endItemIndex: number };

function uploadSlot(
  gl: WebGL2RenderingContext, slot: BufferSlot, data: Float32Array, segs: number, bytesPerSeg: number
): void {
  if (!slot.buffer) slot.buffer = gl.createBuffer();
  if (!slot.buffer) return;
  gl.bindBuffer(gl.ARRAY_BUFFER, slot.buffer);
  if (segs > slot.capacitySegs) {
    slot.capacitySegs = Math.max(segs + 64, Math.ceil(segs * 1.5));
    gl.bufferData(gl.ARRAY_BUFFER, slot.capacitySegs * bytesPerSeg, gl.DYNAMIC_DRAW);
  }
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
  slot.segCount = segs;
}

function sameDrawableItem(a: DrawableSlideItem, b: DrawableSlideItem): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "stroke"
    ? a.stroke === (b as { kind: "stroke"; stroke: Stroke }).stroke
    : a.object === (b as { kind: "object"; object: SlideObject }).object;
}

function sameItemPrefix(
  a: readonly DrawableSlideItem[], b: readonly DrawableSlideItem[], len: number
): boolean {
  for (let i = 0; i < len; i++) {
    if (!sameDrawableItem(a[i]!, b[i]!)) return false;
  }
  return true;
}

function strokeBucketKey(stroke: Stroke, layerInfo?: LayerOrderInfo): string {
  const layer =
    stroke.layer && stroke.layer.length > 0 ? stroke.layer : (layerInfo?.defaultLayerId ?? "");
  const kind = stroke.tool === "highlighter" ? 1 : 2;
  return `${layer}|${stroke.z ?? 0}|${kind}|${stroke.tool === "pencil" ? 1 : 0}`;
}

export class SlideGpuLayer {
  readonly solid = emptySlot();
  readonly pencil = emptySlot();
  readonly texCache = new SlideObjectTextureCache();
  items: DrawableSlideItem[] = [];
  itemSegs: Array<{ pencil: boolean; segCount: number }> = [];
  commands: DrawCommand[] = [];
  layerInfo: LayerOrderInfo | undefined;
  zStepUsed = 1e-5;
  dirty = true;
  width = 0;
  height = 0;

  constructor(readonly onContextRestored: () => void) {}

  private pushStrokeRun(
    stroke: Stroke, isPencil: boolean, startSeg: number, segCount: number, endItemIndex: number
  ): void {
    const bucketKey = strokeBucketKey(stroke, this.layerInfo);
    const lastCmd = this.commands[this.commands.length - 1];
    if (
      lastCmd &&
      lastCmd.kind === "stroke-run" &&
      lastCmd.pencil === isPencil &&
      lastCmd.bucketKey === bucketKey &&
      lastCmd.startSeg + lastCmd.segCount === startSeg
    ) {
      lastCmd.segCount += segCount;
      lastCmd.endItemIndex = endItemIndex;
    } else {
      this.commands.push({
        kind: "stroke-run", pencil: isPencil, bucketKey, startSeg, segCount, endItemIndex,
      });
    }
  }

  syncItems(
    nextItems: DrawableSlideItem[],
    layerInfo: LayerOrderInfo | undefined,
    gl: WebGL2RenderingContext | null,
    zStep: number,
    maxItems: number
  ): void {
    this.layerInfo = layerInfo;
    const prev = this.items;
    if (nextItems.length === prev.length && sameItemPrefix(nextItems, prev, prev.length)) return;
    if (
      !this.dirty &&
      prev.length > 0 &&
      nextItems.length === prev.length - 1 &&
      sameItemPrefix(nextItems, prev, nextItems.length)
    ) {
      const removedItem = this.items.pop()!;
      const removedMeta = this.itemSegs.pop();
      const lastCmd = this.commands[this.commands.length - 1];
      if (removedItem.kind === "object") {
        if (lastCmd && lastCmd.kind === "object" && lastCmd.object === removedItem.object) {
          this.commands.pop();
        } else {
          this.dirty = true;
        }
        return;
      }
      if (removedMeta && removedMeta.segCount > 0) {
        const slot = removedMeta.pencil ? this.pencil : this.solid;
        slot.segCount = Math.max(0, slot.segCount - removedMeta.segCount);
        if (lastCmd && lastCmd.kind === "stroke-run" && lastCmd.pencil === removedMeta.pencil) {
          lastCmd.segCount -= removedMeta.segCount;
          lastCmd.endItemIndex = this.items.length;
          if (lastCmd.segCount <= 0) this.commands.pop();
        } else {
          this.dirty = true;
        }
      }
      return;
    }
    if (
      !this.dirty &&
      nextItems.length === prev.length + 1 &&
      nextItems.length <= maxItems &&
      sameItemPrefix(nextItems, prev, prev.length)
    ) {
      const added = nextItems[nextItems.length - 1]!;
      if (added.kind === "stroke") {
        this.appendStrokeItem(added.stroke, gl, zStep, maxItems);
        return;
      }
    }
    this.items = nextItems;
    this.itemSegs = [];
    this.commands = [];
    this.solid.segCount = 0;
    this.pencil.segCount = 0;
    this.dirty = true;
    const activeObjects: SlideObject[] = [];
    for (let i = 0; i < nextItems.length; i++) {
      const it = nextItems[i]!;
      if (it.kind === "object") activeObjects.push(it.object);
    }
    this.texCache.prune(gl, activeObjects);
  }

  appendStrokeItem(
    stroke: Stroke, gl: WebGL2RenderingContext | null, _zStep: number, maxItems: number
  ): void {
    const newItem: DrawableSlideItem = { kind: "stroke", stroke };
    const prevLast = this.items.length > 0 ? this.items[this.items.length - 1]! : null;
    if (prevLast && compareSlideItemDrawOrder(prevLast, newItem, this.layerInfo) > 0) {
      this.items.push(newItem);
      this.items.sort((a, b) => compareSlideItemDrawOrder(a, b, this.layerInfo));
      this.dirty = true;
      return;
    }
    this.items.push(newItem);
    const isPencil = stroke.tool === "pencil";
    const slot = isPencil ? this.pencil : this.solid;
    if (this.dirty || !gl || !slot.buffer || this.items.length > maxItems) {
      this.dirty = true;
      return;
    }
    const cached = getCachedStrokeShape(stroke);
    const addSegs = isPencil
      ? shapedSegCount(cached.pencilShaped ?? cached.shaped, cached.pencilShaped ? 4 : 3)
      : shapedSegCount(cached.shaped, 3);
    this.itemSegs.push({ pencil: isPencil, segCount: addSegs });
    if (addSegs === 0) return;
    if (slot.segCount + addSegs > slot.capacitySegs) {
      this.dirty = true;
      return;
    }
    const itemIndex = this.items.length;
    const z = Z_TOP - itemIndex * this.zStepUsed;
    const opacity = resolveStrokeOpacity(stroke);
    const startSeg = slot.segCount;
    const scratch = new Float32Array(addSegs * (isPencil ? FLOATS_PER_PENCIL_SEG : FLOATS_PER_SEG));
    if (isPencil) packPencilShaped(cached.pencilShaped!, stroke.color, opacity, z, scratch, 0);
    else packSolidShaped(cached.shaped, stroke.color, opacity, z, scratch, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, slot.buffer);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      startSeg * (isPencil ? BYTES_PER_PENCIL_SEG : BYTES_PER_SEG),
      scratch
    );
    slot.segCount += addSegs;
    this.pushStrokeRun(stroke, isPencil, startSeg, addSegs, itemIndex);
  }

  ensureUploaded(gl: WebGL2RenderingContext, zStep: number): void {
    if (!this.dirty) return;
    this.dirty = false;
    const n = this.items.length;
    this.commands = [];
    this.itemSegs = new Array<{ pencil: boolean; segCount: number }>(n);
    this.zStepUsed = n > 0 ? Math.min(zStep, Z_SPAN / (n + 4)) : zStep;

    let totalSolid = 0, totalPencil = 0;
    const segCounts = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const item = this.items[i]!;
      if (item.kind !== "stroke") {
        this.itemSegs[i] = { pencil: false, segCount: 0 };
        continue;
      }
      const s = item.stroke;
      const isPencil = s.tool === "pencil";
      const cached = getCachedStrokeShape(s);
      const segs = isPencil ? shapedSegCount(cached.pencilShaped!, 4) : shapedSegCount(cached.shaped, 3);
      segCounts[i] = segs;
      this.itemSegs[i] = { pencil: isPencil, segCount: segs };
      if (isPencil) totalPencil += segs;
      else totalSolid += segs;
    }

    const packedSolid = totalSolid > 0 ? new Float32Array(totalSolid * FLOATS_PER_SEG) : null;
    const packedPencil = totalPencil > 0 ? new Float32Array(totalPencil * FLOATS_PER_PENCIL_SEG) : null;
    let solidSegOff = 0, pencilSegOff = 0;

    for (let i = 0; i < n; i++) {
      const item = this.items[i]!;
      const itemIndex = i + 1;
      const z = Z_TOP - itemIndex * this.zStepUsed;
      if (item.kind === "object") {
        this.commands.push({ kind: "object", object: item.object, z, endItemIndex: itemIndex });
        continue;
      }
      const segs = segCounts[i]!;
      if (segs <= 0) continue;
      const s = item.stroke;
      const isPencil = s.tool === "pencil";
      const opacity = resolveStrokeOpacity(s);
      const cached = getCachedStrokeShape(s);
      let startSeg: number;
      if (isPencil) {
        startSeg = pencilSegOff;
        pencilSegOff += packPencilShaped(
          cached.pencilShaped!, s.color, opacity, z, packedPencil!, pencilSegOff * FLOATS_PER_PENCIL_SEG
        );
      } else {
        startSeg = solidSegOff;
        solidSegOff += packSolidShaped(
          cached.shaped, s.color, opacity, z, packedSolid!, solidSegOff * FLOATS_PER_SEG
        );
      }
      this.pushStrokeRun(s, isPencil, startSeg, segs, itemIndex);
    }

    if (packedSolid && totalSolid > 0) uploadSlot(gl, this.solid, packedSolid, totalSolid, BYTES_PER_SEG);
    else this.solid.segCount = 0;
    if (packedPencil && totalPencil > 0) {
      uploadSlot(gl, this.pencil, packedPencil, totalPencil, BYTES_PER_PENCIL_SEG);
    } else {
      this.pencil.segCount = 0;
    }
  }

  computeWetSlot(wetTool: InkTool, activeLayerId?: string): { insertIndex: number; z: number } {
    const n = this.items.length;
    if (n === 0) return { insertIndex: 0, z: Z_TOP - 0.5 * this.zStepUsed };
    const synthetic: DrawableSlideItem = {
      kind: "stroke",
      stroke: {
        id: "\uffff", tool: wetTool, color: "#000000", width: 1,
        pressure: false, layer: activeLayerId, z: 0, points: [],
      },
    };
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareSlideItemDrawOrder(this.items[mid]!, synthetic, this.layerInfo) <= 0) lo = mid + 1;
      else hi = mid;
    }
    return { insertIndex: lo, z: Z_TOP - (lo + 0.5) * this.zStepUsed };
  }

  reset(gl: WebGL2RenderingContext | null): void {
    if (gl && this.solid.buffer) gl.deleteBuffer(this.solid.buffer);
    if (gl && this.pencil.buffer) gl.deleteBuffer(this.pencil.buffer);
    Object.assign(this.solid, emptySlot());
    Object.assign(this.pencil, emptySlot());
    this.itemSegs = [];
    this.commands = [];
    this.texCache.clear(gl);
    this.dirty = true;
  }
}

type ActiveProgram = "none" | "solid" | "pencil" | "quad";

interface SolidProg { prog: WebGLProgram; view: WebGLUniformLocation | null; }
interface PencilProg extends SolidProg {
  slideMap: WebGLUniformLocation | null;
  pxOff: WebGLUniformLocation | null;
}
interface QuadProg extends SolidProg {
  rect: WebGLUniformLocation | null;
  rot: WebGLUniformLocation | null;
  z: WebGLUniformLocation | null;
  tex: WebGLUniformLocation | null;
  opacity: WebGLUniformLocation | null;
}

class SharedGpuRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private solid: SolidProg | null = null;
  private pencil: PencilProg | null = null;
  private quad: QuadProg | null = null;
  private wetSolid = emptySlot();
  private wetPencil = emptySlot();
  private wetSolidScratch = new Float32Array(256 * FLOATS_PER_SEG);
  private wetPencilScratch = new Float32Array(256 * FLOATS_PER_PENCIL_SEG);
  private readonly view = {
    originX: 0, originY: 0, spanW: 1, spanH: 1,
    coverX: 0, coverY: 0, invScaleX: 1, invScaleY: 1, pxOffX: 0, pxOffY: 0, pixelScale: 1,
  };
  private zStep = 1e-5;
  private maxLayerItems = 80_000;
  private initialized = false;
  private unavailable = false;
  private contextLost = false;
  private readonly layers = new Set<SlideGpuLayer>();

  private clearPrograms(): void {
    this.solid = null;
    this.pencil = null;
    this.quad = null;
    this.wetSolid = emptySlot();
    this.wetPencil = emptySlot();
  }

  private compileProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
    const program = gl.createProgram();
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!program || !vs || !fs) return null;
    gl.shaderSource(vs, vsSrc);
    gl.compileShader(vs);
    gl.shaderSource(fs, fsSrc);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS) || !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : null;
  }

  private initProgram(gl: WebGL2RenderingContext): boolean {
    const solidProg = this.compileProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER);
    const pencilProg = this.compileProgram(gl, PENCIL_VERTEX_SHADER, PENCIL_FRAGMENT_SHADER);
    const quadProg = this.compileProgram(gl, QUAD_VERTEX_SHADER, QUAD_FRAGMENT_SHADER);
    if (!solidProg || !pencilProg || !quadProg) return false;

    const u = (p: WebGLProgram, name: string) => gl.getUniformLocation(p, name);
    this.solid = { prog: solidProg, view: u(solidProg, "view") };
    this.pencil = {
      prog: pencilProg, view: u(pencilProg, "view"),
      slideMap: u(pencilProg, "uSlideMap"), pxOff: u(pencilProg, "uPxOff"),
    };
    this.quad = {
      prog: quadProg, view: u(quadProg, "view"), rect: u(quadProg, "uRect"),
      rot: u(quadProg, "uRot"), z: u(quadProg, "uZ"), tex: u(quadProg, "uTex"),
      opacity: u(quadProg, "uOpacity"),
    };

    this.wetSolid = emptySlot(gl.createBuffer());
    this.wetPencil = emptySlot();
    const depthBits = Number(gl.getParameter(gl.DEPTH_BITS)) || 24;
    this.zStep = depthBits < 24 ? 1e-4 : 1e-5;
    this.maxLayerItems = depthBits < 24 ? 8_000 : 80_000;
    gl.useProgram(solidProg);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    return true;
  }

  ensureInit(): boolean {
    if (this.initialized) return !this.unavailable;
    this.initialized = true;
    const canvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    const gl =
      canvas?.getContext("webgl2", { antialias: true, alpha: true, depth: true, premultipliedAlpha: true }) ??
      null;
    if (!canvas || !gl || !this.initProgram(gl)) {
      this.unavailable = true;
      recordWebGlUnavailable();
      return false;
    }
    this.canvas = canvas;
    this.gl = gl;
    canvas.addEventListener("webglcontextlost", (event: Event) => {
      event.preventDefault();
      this.contextLost = true;
      recordWebGlContextLost();
      this.clearPrograms();
      for (const layer of this.layers) layer.reset(null);
    });
    canvas.addEventListener("webglcontextrestored", () => {
      if (!this.gl || !this.initProgram(this.gl)) {
        this.unavailable = true;
        recordWebGlUnavailable();
        return;
      }
      this.contextLost = false;
      for (const layer of this.layers) layer.onContextRestored();
    });
    return true;
  }

  isUnavailable(): boolean {
    this.ensureInit();
    return this.unavailable;
  }
  isContextLost(): boolean {
    return this.contextLost;
  }
  getCanvasSize(): { width: number; height: number } {
    return { width: this.canvas?.width ?? 0, height: this.canvas?.height ?? 0 };
  }
  getCanvasForTests(): HTMLCanvasElement | null {
    return this.canvas;
  }
  registerLayer(layer: SlideGpuLayer): void {
    this.layers.add(layer);
  }

  private trimCanvas(): void {
    if (!this.canvas) return;
    let maxW = 0, maxH = 0;
    for (const l of this.layers) {
      if (l.width > maxW) maxW = l.width;
      if (l.height > maxH) maxH = l.height;
    }
    const nextW = Math.min(this.canvas.width, maxW);
    const nextH = Math.min(this.canvas.height, maxH);
    if (nextW !== this.canvas.width || nextH !== this.canvas.height) {
      this.canvas.width = nextW;
      this.canvas.height = nextH;
    }
  }

  setLayerSize(layer: SlideGpuLayer, w: number, h: number): void {
    layer.width = w;
    layer.height = h;
    this.trimCanvas();
  }

  releaseLayer(layer: SlideGpuLayer, unregister = false): void {
    if (unregister) this.layers.delete(layer);
    layer.width = 0;
    layer.height = 0;
    layer.reset(this.contextLost ? null : this.gl);
    this.trimCanvas();
  }

  syncLayerItems(
    layer: SlideGpuLayer,
    strokes: readonly Stroke[],
    objects?: readonly SlideObject[],
    deckLayers?: readonly DeckLayer[],
    editingObjectId: string | null = null
  ): void {
    const filteredObjects =
      editingObjectId && objects ? objects.filter((o) => o.id !== editingObjectId) : objects;
    const layerInfo = deckLayers && deckLayers.length > 0 ? buildLayerOrderInfo(deckLayers) : undefined;
    const ordered = orderSlideItemsForDraw(strokes, filteredObjects, deckLayers, true);
    layer.syncItems(ordered, layerInfo, this.contextLost ? null : this.gl, this.zStep, this.maxLayerItems);
  }

  appendLayerStroke(layer: SlideGpuLayer, stroke: Stroke): void {
    if (isDrawableInkTool(stroke.tool)) {
      layer.appendStrokeItem(stroke, this.contextLost ? null : this.gl, this.zStep, this.maxLayerItems);
    }
  }

  uploadWetStroke(
    shaped: Float32Array | null, tool: InkTool, color: string, opacity?: number, wetZ?: number
  ): void {
    const isPencil = tool === "pencil";
    const stride = isPencil ? 4 : 3;
    const segs =
      shaped && shaped.length >= stride && !this.unavailable && !this.contextLost && this.gl
        ? shapedSegCount(shaped, stride)
        : 0;
    if (segs <= 0 || !this.gl || !shaped) {
      this.wetSolid.segCount = 0;
      this.wetPencil.segCount = 0;
      return;
    }
    const alpha = resolveStyleOpacity(tool, opacity);
    const zVal = wetZ ?? (tool === "highlighter" ? 0.05 : -0.95);
    if (isPencil) {
      this.wetSolid.segCount = 0;
      const needed = segs * FLOATS_PER_PENCIL_SEG;
      this.wetPencilScratch = growFloat32(this.wetPencilScratch, needed);
      packPencilShaped(shaped, color, alpha, zVal, this.wetPencilScratch, 0);
      const view = this.wetPencilScratch.subarray(0, needed);
      uploadSlot(this.gl, this.wetPencil, view, segs, BYTES_PER_PENCIL_SEG);
    } else {
      this.wetPencil.segCount = 0;
      const needed = segs * FLOATS_PER_SEG;
      this.wetSolidScratch = growFloat32(this.wetSolidScratch, needed);
      packSolidShaped(shaped, color, alpha, zVal, this.wetSolidScratch, 0);
      uploadSlot(this.gl, this.wetSolid, this.wetSolidScratch.subarray(0, needed), segs, BYTES_PER_SEG);
    }
  }

  private drawRange(
    gl: WebGL2RenderingContext, slot: BufferSlot, pencil: boolean,
    startSeg: number, segCount: number, activeProgram: ActiveProgram
  ): ActiveProgram {
    if (!slot.buffer || segCount <= 0) return activeProgram;
    const desired: ActiveProgram = pencil ? "pencil" : "solid";
    const v = this.view;
    if (activeProgram !== desired) {
      if (pencil) {
        const p = this.pencil!;
        gl.useProgram(p.prog);
        gl.uniform4f(p.view, v.originX, v.originY, v.spanW, v.spanH);
        gl.uniform4f(p.slideMap, v.coverX, v.coverY, v.invScaleX, v.invScaleY);
        gl.uniform2f(p.pxOff, v.pxOffX, v.pxOffY);
      } else {
        const s = this.solid!;
        gl.useProgram(s.prog);
        gl.uniform4f(s.view, v.originX, v.originY, v.spanW, v.spanH);
      }
    }
    const bytesPerSeg = pencil ? BYTES_PER_PENCIL_SEG : BYTES_PER_SEG;
    const attribs = pencil ? PENCIL_ATTRIBS : SOLID_ATTRIBS;
    const baseByteOffset = startSeg * bytesPerSeg;
    gl.bindBuffer(gl.ARRAY_BUFFER, slot.buffer);
    for (let i = 0; i < attribs.length; i++) {
      const a = attribs[i]!;
      gl.enableVertexAttribArray(a[0]);
      gl.vertexAttribPointer(a[0], a[1], gl.FLOAT, false, bytesPerSeg, baseByteOffset + a[2]);
      gl.vertexAttribDivisor(a[0], 1);
    }
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, VERTS_PER_INSTANCE, segCount);
    return desired;
  }

  private drawObjectQuad(
    gl: WebGL2RenderingContext, layer: SlideGpuLayer, obj: SlideObject, z: number,
    imageProvider: ImageAssetProvider | undefined, activeProgram: ActiveProgram
  ): ActiveProgram {
    const tex = layer.texCache.getTexture(gl, obj, this.view.pixelScale, imageProvider);
    if (!tex) return activeProgram;
    const q = this.quad!;
    const v = this.view;
    if (activeProgram !== "quad") {
      for (let loc = 0; loc < 4; loc++) gl.disableVertexAttribArray(loc);
      gl.useProgram(q.prog);
      gl.uniform4f(q.view, v.originX, v.originY, v.spanW, v.spanH);
      gl.uniform1i(q.tex, 0);
    }

    const rad = ((obj.rotation ?? 0) * Math.PI) / 180;
    const opacity = isFiniteNumber(obj.opacity) ? clamp(obj.opacity, 0.05, 1) : 1;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const hw = obj.width * 0.5, hh = obj.height * 0.5;
    gl.uniform4f(q.rect, obj.x + hw, obj.y + hh, hw, hh);
    gl.uniform2f(q.rot, Math.cos(rad), Math.sin(rad));
    gl.uniform1f(q.z, z);
    gl.uniform1f(q.opacity, opacity);
    gl.depthMask(false);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.depthMask(true);
    return "quad";
  }

  renderRect(
    targetCtx: CanvasRenderingContext2D, layer: SlideGpuLayer, wetTool: InkTool | null,
    rx: number, ry: number, rw: number, rh: number,
    originX: number, originY: number, spanW: number, spanH: number,
    coverX = originX, coverY = originY,
    scaleX = rw / Math.max(1e-6, spanW), scaleY = rh / Math.max(1e-6, spanH),
    activeLayerId?: string, imageProvider?: ImageAssetProvider
  ): boolean {
    if (
      !this.ensureInit() || this.contextLost || !this.gl || !this.canvas ||
      !this.solid || !this.pencil || !this.quad
    ) {
      return false;
    }
    if (rw <= 0 || rh <= 0) return true;
    const tw = Math.min(MAX_GL_CANVAS_PIXELS, Math.max(1, rw));
    const th = Math.min(MAX_GL_CANVAS_PIXELS, Math.max(1, rh));
    if (this.canvas.width < tw || this.canvas.height < th) {
      let nw = Math.max(this.canvas.width, tw), nh = Math.max(this.canvas.height, th);
      if (nw * nh > MAX_GL_CANVAS_PIXELS) {
        nw = tw;
        nh = th;
        if (nw * nh > MAX_GL_CANVAS_PIXELS) {
          const sc = Math.sqrt(MAX_GL_CANVAS_PIXELS / (nw * nh));
          nw = Math.max(1, Math.floor(nw * sc));
          nh = Math.max(1, Math.floor(nh * sc));
        }
      }
      this.canvas.width = nw;
      this.canvas.height = nh;
    }

    const gl = this.gl;
    const glY = this.canvas.height - rh;
    const v = this.view;
    v.originX = originX;
    v.originY = originY;
    v.spanW = spanW;
    v.spanH = spanH;
    v.coverX = coverX;
    v.coverY = coverY;
    v.invScaleX = 1 / Math.max(1e-6, scaleX);
    v.invScaleY = 1 / Math.max(1e-6, scaleY);
    v.pxOffX = rx;
    v.pxOffY = ry + this.canvas.height;
    v.pixelScale = Math.max(scaleX, scaleY);
    layer.ensureUploaded(gl, this.zStep);

    gl.viewport(0, glY, rw, rh);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, glY, rw, rh);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    let activeProgram: ActiveProgram = "none";
    const wetInsertIndex = wetTool ? layer.computeWetSlot(wetTool, activeLayerId).insertIndex : -1;
    let wetDrawn = wetTool === null;
    const wetIsPencil = wetTool === "pencil";
    const wetSlot = wetIsPencil ? this.wetPencil : this.wetSolid;

    for (let i = 0; i < layer.commands.length; i++) {
      const cmd = layer.commands[i]!;
      if (!wetDrawn && cmd.endItemIndex > wetInsertIndex) {
        wetDrawn = true;
        activeProgram = this.drawRange(gl, wetSlot, wetIsPencil, 0, wetSlot.segCount, activeProgram);
      }
      if (cmd.kind === "stroke-run") {
        activeProgram = this.drawRange(
          gl, cmd.pencil ? layer.pencil : layer.solid, cmd.pencil, cmd.startSeg, cmd.segCount, activeProgram
        );
      } else {
        activeProgram = this.drawObjectQuad(gl, layer, cmd.object, cmd.z, imageProvider, activeProgram);
      }
    }
    if (!wetDrawn) this.drawRange(gl, wetSlot, wetIsPencil, 0, wetSlot.segCount, activeProgram);

    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.clearRect(rx, ry, rw, rh);
    targetCtx.drawImage(this.canvas, 0, 0, rw, rh, rx, ry, rw, rh);
    return true;
  }

  resetForTests(): void {
    for (const layer of this.layers) layer.reset(null);
    this.layers.clear();
    this.canvas = null;
    this.gl = null;
    this.clearPrograms();
    this.initialized = false;
    this.unavailable = false;
    this.contextLost = false;
  }
}

export const sharedGpuRenderer = new SharedGpuRenderer();

export function getSharedInkCanvasPixels(): number {
  const { width, height } = sharedGpuRenderer.getCanvasSize();
  return width * height;
}
