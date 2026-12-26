import type { InkModule } from "../contracts";
import { createInkSurface, strokeOutline } from "../ink/index";

export {
  cancelActiveFingerPickups,
  getSharedInkCanvasPixels,
  isFingerPickupActive,
  isPencilBusy,
  releaseStalePencil,
} from "../ink/index";
export { mountPencilTest } from "../ink/diagnostics";

export const inkModule: InkModule = { createInkSurface, strokeOutline };
