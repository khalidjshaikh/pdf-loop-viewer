// Unit test for the loop arithmetic. Run: node src/loop-scroller.test.mjs
// (The .mjs imports the .ts file directly via Node's type stripping.)
import assert from "node:assert/strict";
import { wrap } from "./loop-scroller.ts";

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

console.log("loop-scroller: all assertions passed");
