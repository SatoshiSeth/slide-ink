# Slide Ink Handwriting Engine

## Architecture overview

The ink engine lives under `src/ink/` and exports `createInkSurface`, `strokeOutline`, `isPencilBusy`, `releaseStalePencil`, and `getSharedInkCanvasPixels` from `src/ink/index.ts`, plus the diagnostics harness `mountPencilTest` from `src/ink/diagnostics.ts`.
It implements `docs/adr/0004-gpu-pen.md` with our own stroke shaping and one shared WebGL2 renderer.

- One 2D canvas per slide surface receives both pointer input and rendered ink inside `host`, above the view's PDF canvas.
- One shared offscreen WebGL2 renderer in `src/ink/gpuRenderer.ts` draws all slides with instanced capsule geometry and 4x multisampling.
- Each slide keeps two GPU vertex buffers, one for highlighters and one for pens, and frees them in `release()` and `destroy()`.
- While writing, only the active wet stroke buffer is uploaded per frame, so dry strokes are never re-uploaded on each frame.
- Each frame renders only the dirty pixel rectangle using `gl.scissor` and copies that rectangle into the slide's 2D canvas with `clearRect` and `drawImage`.
- The shared GL canvas sizes to the largest area currently drawn and trims back down when active slide tiles shrink or release, staying under the 16,777,216 pixel WebKit limit.
- Viewport tiling activates whenever a full slide would exceed 6,000,000 pixels, covering only the visible `SlideRect` plus a 96 CSS pixel margin on each side.
- Viewport changes that arrive mid-stroke are deferred until `pointerup`.
- On `webglcontextlost`, slide 2D canvases keep their last picture, strokes written while lost are still recorded and saved, and `webglcontextrestored` rebuilds GPU state and redraws every visible slide.
- If WebGL2 cannot start, input is still recorded and saved, and the slide displays a clear non-blocking message rather than silent blank ink.
- One `requestAnimationFrame` loop runs only when live ink, erasing, or pending dirty regions need work.

## Input handling, finger scrolling, and palm rejection

- The slide canvas keeps `touch-action: pan-x pan-y pinch-zoom` so one-finger scrolling keeps native iOS momentum and two-finger pinch-to-zoom remains handled by the view.
- `src/ink/palmRejection.ts` shares stylus, active-finger, and rejected-touch state across every surface and exports `isPencilBusy()` so the view can block touches across margins and neighboring slides.
- Capture non-passive `touchstart` and `touchmove` listeners block stylus touches, touches during `isPencilBusy()` (while down and 500 ms after lift), and touches that landed just before the Pencil went down.
- A new Pencil `pointerdown` finishes any stale active stroke first, keeping its ink, before starting the new stroke.
- An orphan contacting Pencil `pointermove` (`(buttons & 1) !== 0 && pressure > 0`) starts a stroke if `pointerdown` was dropped, while hover never draws.
- Coalesced events supply per-sample timestamps relative to `pointerdown`, clamped to be non-decreasing.
- A passive capture `scroll` listener marks `scrollDirty` only when an ancestor scrolls mid-stroke, avoiding layout reads during normal `pointermove`.
- No `gesturestart`, `gesturechange`, or `gestureend` listeners are registered on any element.
- Single-sample taps draw a crisp circular dot even if `pointerup` arrives before the first animation frame.
- `pointercancel` commits the ink drawn or strokes erased so far.
- Incoming samples are rounded at capture (`x` and `y` to 2 decimals, `pressure` to 3 decimals, `time` to whole milliseconds) so live and finished strokes produce identical pixels.
- Predicted points from `getPredictedEvents()` are drawn only as a temporary live tail and are never stored in `Stroke.points`.
- `setStrokes` preserves active wet ink, returns immediately for unchanged lists, and uses a sorted two-pointer diff for up to 32 changes to update `StrokeSpatialIndex` and queue clipped dirty regions.

## Stroke shaping and GPU capsules

`src/ink/strokeShape.ts` converts raw points into smoothed centres and radii `[x, y, r]` shared by both the GPU renderer and PDF export.

- Position smoothing applies a light 1-2-1 filter weighted by turning angle so slow-writing tremor disappears while sharp corners such as M and W zigzags and exact endpoints stay pinned.
- Pressure maps to radius with `width * (0.2 + 0.6 * p)` so medium pressure `0.5` yields `width / 2`, causally smoothed with alpha `0.4`.
- Highlighters and strokes with `pressure: false` use a constant radius of `width / 2`.
- Cubic Hermite tangents with corner clamping and reflected endpoint tangents adaptively subdivide curved segments down to 0.06 PDF points of chord error so long fast curves stay smooth at 4x zoom.
- The WebGL2 vertex shader builds true rounded capsule geometry per segment (handling zero-length dots and one circle containing the other) rather than fragment `discard`, keeping multisampled edges clean.
- `strokeOutline(stroke)` builds one closed polygon from the same shaped centres and radii with consistent orientation and round outer joins so self-crossing strokes fill solid under the PDF nonzero winding rule.

## Highlighter, pen ordering, opacity, and eraser

- Draw order is shared by the screen, PDF export and PowerPoint export through `src/ink/strokeOrder.ts` (`layer`, then `z`, then objects, highlighters, pens and pencils, then `id`).
- Highlighters always draw in the depth band below pens and pencils within the same layer and `z`, so pen and pencil ink keeps its exact colour even when crossed by a highlighter on light or dark slides.
- Every stroke reads `opacity` clamped to `0.05` through `1`, defaulting to `1` for pen and pencil and `0.34` (`HIGHLIGHTER_ALPHA`) for highlighter.
- Every segment of a stroke shares one depth value with `gl.depthFunc(gl.LESS)`, so each MSAA sample is painted at most once per stroke and translucent self-crossings stay uniform in both live and finished ink while later strokes blend cleanly over earlier ink.
- Existing pen and highlighter strokes stay on the single solid shader fast path with no pencil buffer allocated unless a slide contains pencil strokes.
- PDF export draws highlighters before pens and pencils using each stroke's clamped opacity, `Multiply` for highlighters, and a small shared uncolored tiling pattern for pencil texture.
- `StrokeSpatialIndex` indexes drawable stroke bounds in a uniform 2D grid for live stroke erasing inside the rAF loop, emitting one `onChange` at gesture end.

## Graphite pencil grain

Pencil strokes use a dedicated WebGL2 fragment shader that evaluates procedural paper tooth from `highp` slide coordinates `vPos` with a 32-bit integer hash (`uvec2`), so grain stays locked to the slide during drawing and zooming with zero repeating tiles or trigonometric precision drift.
Pressure controls mostly darkness (`0.22 + 0.78 * p^0.65`) with subtle width variation (`0.43 + 0.14 * p`).
For styluses without pressure such as the USB-C Apple Pencil, speed computed from stored `(x, y, t)` samples and gentle tilt modulation captured into the stored point pressure provide smooth organic variation that evaluates identically live and finished.

We rendered three procedural graphite grain variants side by side in headless Chrome on cursive strokes, pressure ramps, broad shading, and 1.8 pt handwriting at 1x and 4x on white and dark slides:

- Variant A (2-octave axis-aligned smooth value noise): soft and uniform, but looks slightly cloudy at 4x zoom and shows faint horizontal and vertical grid alignment in broad shading.
- Variant B (3-octave rotated mineral tooth with `fwidth`-gated micro-grain and subtle legibility floor): chosen because rotating each octave removes grid bias, gating the finest octave by `fwidth(vPos)` prevents 1x shimmer while staying crisp at 4x zoom, and the subtle core floor keeps 1.8 pt handwriting readable on both light and dark slides.
- Variant C (2-octave high-contrast dry stipple): dramatic charcoal texture on wide strokes at 4x, but breaks up too heavily on small 1.8 pt letters and light strokes at 1x.

Per-segment radial edge falloff was removed after inspecting 4x renders showed faint crescent seams where a capsule cap overlapped the next segment under `gl.LESS`; relying purely on slide-space grain and continuous endpoint darkness keeps joints seamless at every zoom level.

## Recovering from a lost Pencil up

WebKit can drop the event that says the Pencil left the screen.
When a finger touches the screen, no Pencil touch is listed, and the Pencil has been silent for one second, the open stroke is finished and scrolling works again.
A Pencil on the screen reports constantly, so the one second rule stops a palm from cutting a live stroke.

## Selecting, moving and grouping ink

Pure selection logic lives in `src/ink/selection.ts` over a small `{ id, bounds, group }` item shape so future images and text boxes can reuse the same clustering, loop selection, move clamping and group helpers without DOM dependencies.

- **Hold to pick up**: holding a finger (10 CSS px radius) or the Pencil (6 CSS px radius) still on ink for 500 ms through `HoldDetector` picks up the ink and drags it immediately. If the hit stroke belongs to a `group`, the whole group is picked up; otherwise `clusterNearbyItems` gathers strokes written close together (such as one word and its dots/accents) without grabbing neighboring words, other lines or oversized enclosing borders.
- **Pencil vs draw**: once a Pencil press moves past the 6 px hold radius, pickup cancels and only the existing hold-to-shape detector applies. If a Pencil hold fires on ink before moving, the tiny wet mark drawn so far is discarded and never saved. Quick dots and fast strokes over ink never pick up anything.
- **Finger scrolling and palm rejection**: single-finger touches do not call `preventDefault()` on `touchstart`, so flick scrolling stays native. Once a finger hold picks up ink, `surface.ts` locks scrolling for that touch only and registers with `src/ink/palmRejection.ts`. A second finger cancels the pick-up without committing a move and hands straight back to `PinchPanGesture`. Resting palms while the Pencil is active or within the 500 ms post-Pencil window never trigger a pick-up.
- **Select tool**: `ActiveTool` `"select"` (toolbar lasso button, shortcut `S`) draws a lasso loop that selects items mostly inside the loop (using stroke points when available and expanding any hit group), taps ink to select it with its group (Shift-click adds or removes on Mac), taps empty space to clear, drags inside the selection box to move, and keeps finger scrolling active.
- **Fast 1,000-stroke dragging**: when a drag begins, unselected dry strokes are rendered once into an offscreen `baseCanvas` and selected strokes are rendered once into a `dragCanvas` (releasing temporary GPU buffers right away). Each drag frame only blits the dirty pixel union from `baseCanvas`, draws `dragCanvas` at the clamped offset, and strokes the selection outline, keeping WebGL uploads at zero during the drag and keeping pencil grain stable until it settles on drop.
- **Immutability and stacking order**: move, duplicate, group, ungroup, recolour and delete produce immutable `{ added, removed }` changes via `moveStrokes`, `duplicateStrokes`, `groupStrokes`, `ungroupStrokes`, `recolorStrokes` and `deleteStrokes`, preserving all unknown fields and assigning sorted new IDs in draw order so copies keep their exact stacking order. Duplicates receive fresh group IDs. Moves are clamped so at least part of the selection remains on the slide.
- **Action bar and shortcuts**: `src/view/SelectionBar.ts` and `src/view/SelectionController.ts` keep a single-slide selection, float a 44 px touch-target action bar (Group/Ungroup, Duplicate, Colour, Delete) inside the viewport at any zoom and at 376 px phone width, and scope Mac keyboard shortcuts (`Delete`/`Backspace`, `Escape`, arrow nudging by 1 pt or 10 pt with Shift, `Cmd+D`, `Cmd+G`, `Cmd+Shift+G`) to when a selection exists and the deck has focus.

## Images, text boxes and layers

- Images and text boxes live in the optional `objects` list of a slide ink file and follow the same immutable change model as strokes.
  Every change removes the old object and adds a new one, and deleted ids go into the shared `deleted` list.
  A changed object keeps `origin`, the id of its first version, so moves and edits do not change its place in the draw order.
- Pictures are decoded once per deck by `src/ink/imageLoader.ts` and copied into `Slide Ink/<deck id>/images/` by their SHA-256 name.
  A missing or still-loading picture draws a quiet placeholder, and the surface redraws when the file arrives.
  Bitmaps are closed when the deck view resets or closes.
- Text is laid out by `src/ink/textLayout.ts` at canvas pixel scale and uploaded as a texture in `src/ink/objectTextures.ts`.
  Textures are cached per surface and per scale bucket, so drawing and dragging never rebuild text or upload image pixels per pointer event.
  Sans, serif and mono map to Helvetica, Times and Courier so screen, PDF and export wrap text the same way.
- The in-place editor is a DOM textarea positioned over the slide plus a floating format bar.
  It follows scroll, zoom and the on-screen keyboard through `visualViewport`, and finishing the edit writes one object change.
  Pressing Enter on a selected text box or tapping it twice reopens the editor.
- Object hit testing, resize and rotate handles live in `src/ink/objectHandles.ts`, and mixed object and stroke selection stays in `src/ink/selection.ts`.
  Dragging and transforming render from cached scratch canvases so a drag performs no WebGL upload per frame.
- Layers live in `src/deck/layers.ts` and merge by `updatedAt` in `layers.json`.
  Items without a `layer` belong to the first live layer.
  Hidden layers are excluded from surfaces, presenting, thumbnails and exports.
  Locked layers reject drawing, text placement, selection, moves and transforms.
- Deleting a layer tombstones its items and hides the layer, and Undo restores both.
  Restored strokes and objects get fresh ids that keep `origin`, so a reopened deck never resurrects an id that another device may have tombstoned.

## Diagnostics, pixel proof, and benchmarks

- `src/ink/diagnostics.ts` exports `mountPencilTest` for both `tests/harness/` and the plugin's "Run Pencil test" command, supporting both `raf` (Mode A) and `direct` (Mode B) draw modes and JSON report export.
- `src/ink/counters.ts` records Pencil recovery events, slow frames, WebGL context losses, and WebGL startup failures for the once-a-minute summary in `src/report/activityLog.ts`.
- `scripts/verify-ink-pixels.mjs` proves rendered pixels in headless Chrome for self-crossing highlighter alpha uniformity, pen colour under highlighter, bit-for-bit live versus finished equality, dots, pressure taper, sharp MW corners, and `WEBGL_lose_context` loss and restore.
- `scripts/bench-ink.mjs` benchmarks headless Chrome with 1,000 dry strokes, live writing, rapid strokes, erasing, undo, zoomed canvas pixel budgets, and a 1,000-stroke by 60-point full redraw flushed with `getImageData`.
- `scripts/bench-ink-webkit.mjs` runs the 1,000-stroke by 60-point redraw and live-writing benchmark in macOS `WKWebView`.

| Benchmark (2732 x 1537, 1,000 strokes x 60 pts) | Before (Canvas 2D) | After (Shared WebGL2) |
| --- | --- | --- |
| Headless Chrome full redraw, median / max | 1029.20 / 1040.20 ms | 15.30 / 24.10 ms |
| Headless Chrome pointer handler p95 | 0.200 ms | 0.300 ms |
| Headless Chrome wet frame p95 / max | 0.200 / 2.500 ms | 0.300 / 0.600 ms |
| Headless Chrome finish stroke p95 | 0.200 ms | 0.400 ms |
| Headless Chrome ink pixels at 1x / 2x / 4x | 12.6M / 22.7M / 22.7M | 8.4M / 15.2M / 15.2M |
| macOS WKWebView full redraw, median | 288 ms | 4 ms |
| macOS WKWebView live writing on 1,000x60 (wet p95 / finish max) | not measured | 1 ms / 2 ms |

Headless Chrome and macOS `WKWebView` verify desktop Chromium and WebKit behavior, not real iPad hardware.
Real Apple Pencil feel, edge quality, and iPadOS WebKit behavior remain to be verified on an iPad.
