import type { InkSurface, InkSurfaceOptions } from "../contracts";
import { getSharedInkCanvasPixels } from "./gpuRenderer";
import { HoldDetector, type HoldDetectorOptions } from "./holdDetector";
import {
  cancelActiveFingerPickups,
  isFingerPickupActive,
  isPencilBusy,
  releaseStalePencil,
} from "./palmRejection";
import { strokeOutline } from "./strokeShape";
import { createInkSurfaceInternal } from "./surface";

export function createInkSurface(options: InkSurfaceOptions): InkSurface {
  return createInkSurfaceInternal(options);
}

export {
  HoldDetector,
  cancelActiveFingerPickups,
  getSharedInkCanvasPixels,
  isFingerPickupActive,
  isPencilBusy,
  releaseStalePencil,
  strokeOutline,
  type HoldDetectorOptions,
};
