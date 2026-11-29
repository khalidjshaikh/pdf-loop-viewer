# PDF Loop Viewer

An endless, vertically-scrolling viewer for a PDF, built with **TypeScript**
and **Mozilla PDF.js v5** (ESM build).

Pages are rendered into one tall column that drifts upward at a constant,
readable speed. When the end is reached, the scroll position wraps by exactly
one document-length, so the loop is seamless — no duplicate pages, no jump.

```bash
npm install        # pdfjs-dist, the only dependency (there is no bundler)
npm run setup      # copies the pdf.js runtime into ./pdfjs/build/
npm start          # serves the app on http://localhost:5173/
```

After `npm install`, edit a `.ts` file and reload the page — there is no
build step. `npm test` runs the unit test plus a headless-Chrome
end-to-end test (see [Testing](#testing)).

## Usage

### URL parameters

| Parameter   | Default    | Meaning                                   |
|-------------|------------|-------------------------------------------|
| `file`      | `/toc.pdf` | PDF to display                            |
| `speed`     | `30`       | Auto-scroll speed in px/s (5–200)         |
| `pageWidth` | `980`      | Cap on rendered page width in CSS px      |

Examples: `/?speed=60`, `/?file=/my-report.pdf&pageWidth=600`.

To show a different document, drop it in `public/` and pass `?file=/name.pdf`.

### Controls

- **Speed** slider (5–200 px/s)
- **Progress** readout showing how far through the document you are (0–100%
  of one full pass), with a small inline meter
- **Pause / Play** button
- `Space` or `P` play/pause · `↑` / `↓` speed ±5 px/s
- Tab hidden → animation pauses and resumes automatically
- Speed changes from the slider are coalesced to one update per animation frame
- `prefers-reduced-motion` → starts paused

## How it works

```
public/            index.html, styles.css, toc.pdf
src/
  main.ts          wire-up: worker, viewer, scroller, controls
  loop-scroller.ts endless upward scroll (pure math, PDF-agnostic)
  pdf-viewer.ts    loads the PDF, lays out pages, paints what's visible
server.mjs         ~200-line zero-dependency dev server
setup.mjs          copies the pdf.js runtime into ./pdfjs/
smoke.mjs          headless-Chrome end-to-end test
```

### The seamless loop

`LoopScroller` translates the track to `-offset` each frame, where `offset`
wraps modulo `loopDistance`. That distance is the track height **plus one
page-gap**, so at the moment of the wrap page 1 lands precisely where the
cycle began. What would be the gap at the end is the gap at the start.

Scroll distance is derived from elapsed wall-clock time (not per-frame
accumulation), so the average speed stays exact even when frames are dropped.
`translate3d` keeps the animation on the compositor.

### Lazy painting

- Pages are laid out at a fit-to-width size with their real aspect ratios;
  canvases are sized at `devicePixelRatio` for crisp text.
- Only pages within 1200 px of the viewport are rasterised, and far-away
  canvases are released, so long documents loop indefinitely in bounded
  memory. A shimmer placeholder covers the gaps.
- `main.ts` re-checks every 300 ms (rather than every animation frame) —
  at 30 px/s a page takes ~30 s to cross the screen. At speeds of 100 px/s
  and above it re-checks every 150 ms and also paints pages up to one check
  interval ahead of the viewport, so a fast scroll never arrives at a page
  that hasn't been rasterised yet.

At the default speed, a page is almost always well painted before its top
edge enters the viewport, so the seam is invisible.

### Resize

Resizing re-fits every page and releases its canvas; the viewer repaints what
is visible and reports the new track height, which `main.ts` folds into the
loop period (it only ever grows mid-scroll — the extra length is the same
inter-page gap the seam already uses).

### Why no bundler?

`server.mjs` uses Node's built-in TypeScript type-stripping (`node:module`) to
serve `src/*.ts` as JavaScript, and rewrites bare `pdfjs-dist/...` imports to
the vendored copies. Edit a `.ts` file and reload — there is no build step.

`tsconfig.json` has `"noEmit": true`; run `tsc --noEmit` if TypeScript is
installed for a full type-check.

## Testing

- `node src/loop-scroller.test.mjs` — pure-arithmetic tests for the wrap and for
  speed changes (a drop from 200 px/s to 5 px/s must not stall the view).
- `npm test` — also drives headless Chrome over the DevTools protocol
  (no Puppeteer needed) and asserts: pages load and paint, the view advances
  at the requested speed, a resize repaints, the loop wraps onto painted
  content, the viewport is never showing a placeholder at 10 px/s or
  200 px/s, and the console is clean. Uses `CHROME=/path/to/chrome` if Chrome
  isn't at the default macOS location.
- `npm run probe -- <url> <speed> <file> [pageWidth]` — manual diagnostic
  (not a pass/fail test): samples the viewport for shimmering placeholders
  while a large PDF scrolls. `CPU_RATE=N` throttles the browser to emulate a
  slower machine.

## About `public/toc.pdf`

The supplied sample is a 6-page "Contents" spread from *Operating Systems:
Three Easy Pieces*. The full text isn't embedded in this project; PDF.js
reads it at runtime. It contains a "Contents" spread foliated xxii, with parts
I–X and appendices A–C; the last page is what shows just before the loop
wraps back to the top.
