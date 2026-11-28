/**
 * LoopScroller — animates a "track" element upward at a constant speed.
 *
 * The track holds a single, contiguous copy of the document's pages (plus a
 * gap). Once the track has scrolled past its own wrapping point, we jump the
 * offset back by exactly `loopDistance`, which — because the layout repeats —
 * is invisible to the viewer. Net effect: endless upward scrolling.
 *
 * The class knows nothing about PDFs, so the arithmetic can be exercised in
 * isolation.
 */

export interface LoopScrollerOptions {
  /** Element that gets transformed. */
  readonly track: HTMLElement;
  /** Pixels per second (positive = upward). */
  readonly speedPxPerSec: number;
  /** Height of one full loop cycle: one copy of the content + one gap. */
  readonly loopDistancePx: number;
  /** Called after `offset` changes (useful for progress readouts). */
  readonly onTick?: (offsetPx: number) => void;
}

export class LoopScroller {
  #track: HTMLElement;
  #speed: number;
  #loopDistance: number;
  #onTick?: (offsetPx: number) => void;

  /** Current scroll distance, kept in [0, loopDistance). */
  #offset = 0;
  /** Fractional pixels carried between frames (rates aren't integers). */
  #carry = 0;
  /** Wall-clock ms at which the current segment began (drift-free timing). */
  #startTime: number | null = null;
  #rafId: number | null = null;
  #running = false;

  constructor(options: LoopScrollerOptions) {
    this.#track = options.track;
    this.#speed = Math.max(0, options.speedPxPerSec);
    this.#loopDistance = Math.max(1, options.loopDistancePx);
    this.#onTick = options.onTick;
  }

  get running(): boolean {
    return this.#running;
  }

  get speed(): number {
    return this.#speed;
  }

  get offset(): number {
    return this.#offset;
  }

  get loopDistance(): number {
    return this.#loopDistance;
  }

  /** Update the speed without disturbing the animation clock. */
  setSpeed(pxPerSec: number): void {
    this.#speed = Math.max(0, pxPerSec);
  }

  /**
   * Grow the loop period to at least `minDistance`.
   *
   * A resize usually makes the track taller (taller cells at the fixed page
   * width), and a taller track is harmless: the extra length is the same
   * inter-page gap the seam already relies on. Shrinking it mid-scroll would
   * be riskier, so this only ever grows — use commitLoopDistance() when the
   * exact extent is known.
   */
  setLoopDistance(minDistance: number): void {
    this.#loopDistance = Math.max(this.#loopDistance, Math.max(1, minDistance));
    this.#offset = wrap(this.#offset, this.#loopDistance);
    this.#apply();
  }

  /**
   * Make the *measured* content length the loop period. Used after a paint
   * after a layout change, when the new period is known exactly. The offset is
   * folded into the new period so the view doesn't jump.
   */
  commitLoopDistance(px: number): void {
    this.#loopDistance = Math.max(1, px);
    this.#offset = wrap(this.#offset, this.#loopDistance);
    this.#apply();
  }

  /**
   * Nudge the scroll position (positive scrolls content up).
   */
  scrollBy(px: number): void {
    this.#offset = wrap(this.#offset + px, this.#loopDistance);
    this.#apply();
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#startTime = null;
    this.#rafId = requestAnimationFrame(this.#frame);
  }

  stop(): void {
    this.#running = false;
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
    this.#startTime = null;
  }

  #frame = (time: number): void => {
    if (!this.#running) return;

    // Distance is derived from elapsed wall-clock time since the segment
    // began, not accumulated per frame, so the average speed is exact even
    // when frames are late or dropped.
    if (this.#startTime === null) this.#startTime = time;
    const target = (this.#speed * (time - this.#startTime)) / 1000;

    const whole = Math.floor(target - this.#carry);
    if (whole > 0) {
      this.#offset = wrap(this.#offset + whole, this.#loopDistance);
      this.#carry += whole;
      this.#apply();
      this.#onTick?.(this.#offset);
    }

    this.#rafId = requestAnimationFrame(this.#frame);
  };

  #apply(): void {
    // translateX(-50%) is part of the base CSS centring, so keep it here too.
    this.#track.style.transform = `translate3d(-50%, ${-this.#offset}px, 0)`;
  }
}

/** Positive modulo. */
export function wrap(value: number, modulus: number): number {
  const m = ((value % modulus) + modulus) % modulus;
  return m;
}
