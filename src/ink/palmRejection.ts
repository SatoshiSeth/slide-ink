import { recordStalePencilReleased } from "./counters";

const PALM_REJECT_MS = 500;
const STALE_PENCIL_MS = 1000;

const stylusTouchIds = new Set<number>();
const activeFingers = new Map<number, number>();
const rejectedTouchIds = new Set<number>();
const activePenOwners = new Map<symbol, () => void>();
const activeFingerPickups = new Map<symbol, () => void>();
const fingerHoldCancels = new Map<symbol, () => void>();

let lastPencilUpTime = -Infinity;
let lastPencilActivity = -Infinity;

const touchTypeOf = (t: Touch): string | undefined => (t as Touch & { touchType?: string }).touchType;
const isStylusTouch = (t: Touch): boolean => touchTypeOf(t) === "stylus";

function rejectActiveFingers(): void {
  for (const id of activeFingers.keys()) rejectedTouchIds.add(id);
  cancelActiveFingerPickups();
}

export function isTouchRejected(id: number): boolean {
  return rejectedTouchIds.has(id);
}
export function registerFingerHold(owner: symbol, cancel: () => void): void {
  fingerHoldCancels.set(owner, cancel);
}
export function unregisterFingerHold(owner: symbol): void {
  fingerHoldCancels.delete(owner);
}
export function registerFingerPickup(owner: symbol, cancel: () => void): void {
  activeFingerPickups.set(owner, cancel);
}
export function unregisterFingerPickup(owner: symbol): void {
  activeFingerPickups.delete(owner);
}
export function isFingerPickupActive(): boolean {
  return activeFingerPickups.size > 0;
}
export function notePencilActivity(now: number): void {
  lastPencilActivity = now;
}

export function cancelActiveFingerPickups(): void {
  for (const cancel of [...fingerHoldCancels.values()]) cancel();
  fingerHoldCancels.clear();
  for (const cancel of [...activeFingerPickups.values()]) cancel();
  activeFingerPickups.clear();
}

export function isPencilBusy(now = performance.now()): boolean {
  return stylusTouchIds.size > 0 || activePenOwners.size > 0 || now - lastPencilUpTime < PALM_REJECT_MS;
}

export function notePenPointerDown(
  owner: symbol,
  now: number,
  finish: () => void = () => undefined
): void {
  activePenOwners.set(owner, finish);
  lastPencilActivity = now;
  rejectActiveFingers();
}

export function notePenPointerUp(owner: symbol, now: number): void {
  if (activePenOwners.delete(owner)) lastPencilUpTime = now;
}

export function releaseStalePencil(event: TouchEvent, now = performance.now()): void {
  if (now - lastPencilActivity < STALE_PENCIL_MS) return;
  if (stylusTouchIds.size === 0 && activePenOwners.size === 0) return;
  const touches = event.touches;
  if (touches.length === 0) return;
  for (let i = 0; i < touches.length; i++) {
    const type = touchTypeOf(touches[i]!);
    if (type === undefined || type === "stylus") return;
  }
  stylusTouchIds.clear();
  recordStalePencilReleased();
  for (const finish of [...activePenOwners.values()]) finish();
  activePenOwners.clear();
}

export function handleSharedTouchStart(
  event: TouchEvent,
  now: number
): { hasStylus: boolean; blocked: boolean } {
  releaseStalePencil(event, now);
  let hasStylus = false;
  for (let i = 0; i < event.changedTouches.length; i++) {
    const t = event.changedTouches[i]!;
    if (isStylusTouch(t)) {
      hasStylus = true;
      lastPencilActivity = now;
      stylusTouchIds.add(t.identifier);
    }
  }
  if (hasStylus) {
    rejectActiveFingers();
    return { hasStylus: true, blocked: true };
  }
  let anyStylusActive = false;
  for (let i = 0; i < event.touches.length; i++) {
    if (isStylusTouch(event.touches[i]!)) {
      anyStylusActive = true;
      break;
    }
  }
  if (anyStylusActive || isPencilBusy(now)) {
    for (let i = 0; i < event.changedTouches.length; i++) {
      rejectedTouchIds.add(event.changedTouches[i]!.identifier);
    }
    return { hasStylus: false, blocked: true };
  }
  for (let i = 0; i < event.changedTouches.length; i++) {
    activeFingers.set(event.changedTouches[i]!.identifier, now);
  }
  return { hasStylus: false, blocked: false };
}

function listHasBlockedTouch(list: TouchList): boolean {
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    if (isStylusTouch(t) || stylusTouchIds.has(t.identifier) || rejectedTouchIds.has(t.identifier)) {
      return true;
    }
  }
  return false;
}

export function handleSharedTouchMove(event: TouchEvent, now: number): boolean {
  if (isPencilBusy(now)) {
    for (let i = 0; i < event.changedTouches.length; i++) {
      const t = event.changedTouches[i]!;
      if (!isStylusTouch(t)) rejectedTouchIds.add(t.identifier);
    }
    return true;
  }
  return listHasBlockedTouch(event.changedTouches) || listHasBlockedTouch(event.touches);
}

export function handleSharedTouchEnd(event: TouchEvent, now: number): void {
  let stylusEnded = false;
  for (let i = 0; i < event.changedTouches.length; i++) {
    const t = event.changedTouches[i]!;
    if (stylusTouchIds.delete(t.identifier) || isStylusTouch(t)) stylusEnded = true;
    rejectedTouchIds.delete(t.identifier);
    activeFingers.delete(t.identifier);
  }
  if (stylusEnded) lastPencilUpTime = now;
}

export function resetPalmRejectionForTests(): void {
  stylusTouchIds.clear();
  activeFingers.clear();
  rejectedTouchIds.clear();
  activePenOwners.clear();
  activeFingerPickups.clear();
  fingerHoldCancels.clear();
  lastPencilUpTime = -Infinity;
  lastPencilActivity = -Infinity;
}
