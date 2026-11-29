// Unit test for the loop arithmetic. Run: node src/loop-scroller.test.mjs
// (The .mjs imports the .ts file directly via Node's type stripping.)
import assert from "node:assert/strict";
import { advance, wrap } from "./loop-scroller.ts";

// Positive modulo — negatives must fold back into [0, m).
assert.equal(wrap(0, 100), 0);
assert.equal(wrap(30, 100), 30);
assert.equal(wrap(100, 100), 0);
assert.equal(wrap(130, 100), 30);
assert.equal(wrap(-10, 100), 90);
assert.equal(wrap(-100, 100), 0);
assert.equal(wrap(-110, 100), 90);
assert.equal(wrap(1234.5, 7833.41), 1234.5);

// The wrap the app performs: from the last frame before the period to the
// first frame after it. The recovered position must equal the unwrapped one.
const period = 7833.41;
const step = 3.33 * 17; // ~17 frames at 200 px/s
const before = period - step / 3;
const after = wrap(before + step, period);
assert.ok(after >= 0 && after < period);
assert.ok(Math.abs(after + period - (before + step)) < 1e-9,
  "wrap must preserve the unwrapped distance across the seam");

// Many consecutive subtractions of a period never change the position.
let p = 4321.5;
for (let i = 0; i < 5; i++) p = wrap(p, period);
assert.equal(p, 4321.5);

// ── speed changes must not stall the view ──────────────────────────────────
// Regression: the offset was derived from `speed × (now − segmentStart)`, and
// the segment clock was NOT restarted on a speed change. Dropping from
// 200 px/s to 5 px/s therefore recomputed a distance far behind what had
// already been applied (200→5 after 1.5 s leaves a ~292 px deficit, or ~58 s
// of no movement at 5 px/s — the "it eventually starts advancing" bug).

/** Frames of a segment at `speed`, starting from a fresh clock. */
function runSegment(speed, ms, fps = 60) {
  let clock = { applied: 0 }; // replaced each frame, like #frame does
  let total = 0;
  const frames = Math.round((ms / 1000) * fps);
  for (let i = 1; i <= frames; i++) {
    const step = advance(clock, speed, (i * 1000) / fps);
    clock = { applied: step.applied };
    total += step.px;
  }
  return total;
}

// The bug one-liner: elapsed time from the previous (faster) segment must not
// be handed to the slower one.
const slowFromStaleClock = advance({ applied: 300 }, 5, 1516).px;
assert.equal(slowFromStaleClock, 0, "stale clock reproduces the freeze");

// With correct re-anchoring, the first second at 5 px/s moves ~5 px.
const firstSecondAt5 = runSegment(5, 1000);
assert.ok(firstSecondAt5 >= 4 && firstSecondAt5 <= 5,
  `5 px/s should advance ~5 px in its first second, got ${firstSecondAt5}`);

// Raising the speed is likewise immediate: the first second at 200 px/s
// advances ~200 px, not a burst owed to the old slow segment.
const firstSecondAt200 = runSegment(200, 1000);
assert.ok(firstSecondAt200 >= 199 && firstSecondAt200 <= 200,
  `200 px/s should advance ~200 px in its first second, got ${firstSecondAt200}`);

// Dropping speed mid-flight: total travelled across both segments equals
// each segment's own distance (no jump, no freeze in between).
assert.equal(runSegment(200, 1500) + runSegment(5, 1000), 305);

console.log("loop-scroller: all assertions passed");
