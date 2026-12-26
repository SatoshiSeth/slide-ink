# 0004 Draw ink on the GPU with our own code

## Status

Accepted on 2026-12-25.

## Context

The stroke shaping in `src/ink/geometry.ts` was adapted from Freedraw PDF under the MIT license.
Obsidian's fork rules ask a new project not to inherit code without explicit permission, so we chose to write our own.
We also want much less code and much faster drawing.

We timed a redraw of 1,000 strokes with 60 points each on a 2732 x 1537 canvas in macOS WebKit.

| Approach | Full redraw, median |
| --- | --- |
| Current TypeScript and Canvas 2D | 288 ms |
| Current math only, without drawing | 69 ms |
| Short TypeScript and Canvas 2D | 35 ms |
| GLSL on one shared WebGL2 canvas, copied to a 2D canvas | 2.3 ms |

Redrawing and copying one 300 x 300 pixel area of that slide took 1.8 ms with the GPU version.

WebAssembly was not built.
It could only speed up the math, and a simpler version of the math already takes about 1 ms.
These numbers come from a Mac, not an iPad.

## Decision

- One shared WebGL2 renderer draws every slide's ink, and each slide keeps one ordinary 2D canvas that receives the result.
- A stroke is a list of segments, and each segment is one GPU instance: two centres, two radii, a colour and a depth.
- The vertex shader builds a true rounded capsule outline, and 4x multisampling smooths its edges.
- Every segment of a stroke has the same depth, and the depth test lets each sample be painted once per stroke, so highlighters do not darken where they cross themselves.
- Highlighters are always drawn below pen ink, so ink keeps its colour.
- Live ink and finished ink use the same path, so nothing shifts when the Pencil lifts.
- PDF export uses the same smoothed centres and radii.

## Consequences

- The separate live, finished and cached canvas layers go away, along with their memory.
- If the GPU context is lost, the 2D canvases keep their last picture, and the renderer rebuilds when the context returns.
- The iPad test must confirm speed, delay and edge quality before release.
- The public repository starts with fresh history, because the current history contains the adapted code.
