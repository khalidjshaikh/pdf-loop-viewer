/**
 * Entry point: boots the PDF viewer and the endless auto-scroll loop.
 *
 * URL parameters (all optional):
 *   file   PDF to display          (default: /toc.pdf)
 *   speed  scroll speed in px/s    (default: 30)
 */

import * as pdfjs from "pdfjs-dist/build/pdf.mjs";
import { PdfLoopViewer } from "./pdf-viewer.ts";
import { LoopScroller } from "./loop-scroller.ts";

const DEFAULT_SPEED = 30;
const MIN_SPEED = 5;
const MAX_SPEED = 200;
/** Repaint check interval; pages take seconds to cross the viewport. */
const PAINT_CHECK_MS = 300;
/** Faster check interval used at high scroll speeds (see paintCheckMs()). */
const PAINT_CHECK_FAST_MS = 150;
/** Speed at (and above) which the fast interval and full paint lead apply. */
const PAINT_FAST_SPEED = 100;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function intParam(name: string, fallback: number): number {
  const raw = new URLSearchParams(location.search).get(name);
  const parsed = raw === null ? NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/**
 * Human-readable duration for one full pass through the document, always
 * including the hours and minutes (e.g. "1 h 07 min", "0 h 39 min").
 */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours} h ${String(minutes).padStart(2, "0")} min`;
}

// pdf.js needs its worker to parse the file off the main thread.
pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/build/pdf.worker.mjs";

const track = el<HTMLElement>("track");
const status = el<HTMLDivElement>("status");
const speedInput = el<HTMLInputElement>("speed");
const speedOut = el<HTMLOutputElement>("speed-out");
const durationOut = el<HTMLOutputElement>("duration-out");
const progressOut = el<HTMLOutputElement>("progress-out");
const progressFill = el<HTMLElement>("progress-fill");
const toggle = el<HTMLButtonElement>("toggle");
const title = el<HTMLElement>("title");

const params = new URLSearchParams(location.search);
const fileUrl = params.get("file") ?? "/toc.pdf";
const initialSpeed = clamp(intParam("speed", DEFAULT_SPEED), MIN_SPEED, MAX_SPEED);
const maxPageWidth = intParam("pageWidth", NaN);

function setStatus(message: string, kind: "info" | "error" = "info"): void {
  status.textContent = message;
  status.dataset.kind = kind;
}

const viewer = new PdfLoopViewer({
  fileUrl,
  track,
  maxPageWidth: Number.isFinite(maxPageWidth) ? maxPageWidth : undefined,
  onStatus: setStatus,
  onRelayout: () => {
    // Pages changed size and were released, so the loop period is stale; grow
    // it (never shrink mid-scroll) and repaint what is now visible.
    scroller.setLoopDistance(viewer.loopDistance);
    viewer.update(scroller.offset, paintLeadPx());
    updateDuration();
    updateProgress();
    ensurePainting();
  },
});

const scroller = new LoopScroller({
  track,
  speedPxPerSec: initialSpeed,
  loopDistancePx: 1,
  onTick: updateProgress,
});

speedInput.value = String(initialSpeed);
speedOut.value = `${initialSpeed} px/s`;
durationOut.textContent = "—";
toggleLoop(false); // reflect the paused default until the PDF is ready

// ── controls ───────────────────────────────────────────────────────────────

/** Play/pause + button label, in one place. */
function toggleLoop(run: boolean): void {
  if (run) scroller.start();
  else scroller.stop();
  toggle.textContent = run ? "Pause" : "Play";
  toggle.setAttribute("aria-pressed", String(!run)); // pressed = paused
  updateProgress(); // catch up on any offset change made while paused
}

function setSpeed(pxPerSec: number): void {
  requestedSpeed = pxPerSec;
  const speed = clamp(pxPerSec, MIN_SPEED, MAX_SPEED);
  scroller.setSpeed(speed);
  speedInput.value = String(speed);
  speedOut.value = `${speed} px/s`;
  updateDuration();
  queuePaints();
}

/**
 * Coalesce slider input to at most one update per animation frame. A fast
 * drag fires `input` many times per frame; applying each one would write the
 * same styles repeatedly for no visible benefit.
 */
let requestedSpeed: number | null = null;
let speedFrame: number | null = null;

function queueSpeed(): void {
  if (speedFrame !== null) return;
  speedFrame = requestAnimationFrame(() => {
    speedFrame = null;
    if (requestedSpeed !== null) setSpeed(requestedSpeed);
  });
}

/**
 * Show how long one full pass through the document takes at the current
 * speed. The loop period is the track height plus the seam gap, which is
 * exactly the distance the scroller travels per cycle.
 */
function updateDuration(): void {
  const distance = scroller.loopDistance;
  const speed = scroller.speed;
  if (distance <= 1 || speed <= 0) {
    durationOut.textContent = "—";
    return;
  }
  durationOut.textContent = formatDuration((distance / speed) * 1000);
}

/**
 * Show how far through the document we are, as a percentage of one full pass
 * (the loop period — track height plus the seam gap).
 */
function updateProgress(): void {
  const distance = scroller.loopDistance;
  if (distance <= 1) {
    progressOut.value = "—";
    progressFill.style.width = "0%";
    return;
  }
  const percent = clamp((scroller.offset / distance) * 100, 0, 100);
  progressOut.value = `${Math.floor(percent)}%`;
  progressFill.style.width = `${percent}%`;
}

speedInput.addEventListener("input", () => {
  requestedSpeed = Number(speedInput.value);
  queueSpeed();
});

toggle.addEventListener("click", () => toggleLoop(!scroller.running));

window.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  if (event.code === "Space" || event.key === "p") {
    event.preventDefault();
    toggleLoop(!scroller.running);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    setSpeed(scroller.speed + 5);
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    setSpeed(scroller.speed - 5);
  }
});

// ── lazy painting ──────────────────────────────────────────────────────────

/**
 * Rasterising is expensive, so it is driven by a timer rather than the
 * animation frame: at 30 px/s a page stays near the viewport for many
 * seconds, and scanning all pages every frame is wasted work.
 *
 * The timer adapts to speed. A page must be painted before its top edge
 * reaches the viewport, so the check interval shrinks (and pages are painted
 * further ahead) as the scroll gets faster — otherwise a quick jump leaves
 * shimmer placeholders until the next tick and a render completes.
 */
let paintTimer: number | null = null;
/** `setInterval` delay a future timer would use (Infinity = no timer yet). */
let paintTimerDelay = Number.POSITIVE_INFINITY;

function paintCheckMs(): number {
  return scroller.speed >= PAINT_FAST_SPEED ? PAINT_CHECK_FAST_MS : PAINT_CHECK_MS;
}

/** Lead paint by roughly one check interval of travel at the current speed. */
function paintLeadPx(): number {
  return (scroller.speed * paintCheckMs()) / 1000;
}

function paintVisible(): void {
  if (viewer.isDestroyed) {
    stopPainting();
    return;
  }
  viewer.update(scroller.offset, paintLeadPx());
}

/**
 * Re-target the paint timer after a speed change: repaint immediately (with
 * the new lead) and switch to the interval that speed calls for.
 */
function queuePaints(): void {
  if (paintTimer === null) return;
  const delay = paintCheckMs();
  if (delay !== paintTimerDelay) {
    window.clearInterval(paintTimer);
    paintTimer = window.setInterval(paintTick, delay);
    paintTimerDelay = delay;
  }
  if (scroller.running) paintVisible();
}

function paintTick(): void {
  if (scroller.running) paintVisible();
}

function ensurePainting(): void {
  if (paintTimer !== null) return;
  paintTimerDelay = paintCheckMs();
  paintTimer = window.setInterval(paintTick, paintTimerDelay);
  paintVisible();
}

function stopPainting(): void {
  if (paintTimer !== null) {
    window.clearInterval(paintTimer);
    paintTimer = null;
    paintTimerDelay = Number.POSITIVE_INFINITY;
  }
}

// ── boot ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  try {
    await viewer.load();
  } catch (err) {
    console.error(err);
    setStatus(
      `Could not load ${fileUrl}\n${String((err as Error)?.message ?? err)}`,
      "error",
    );
    return;
  }

  title.textContent = `PDF Loop Viewer — ${viewer.pageCount} page(s)`;
  scroller.commitLoopDistance(viewer.loopDistance);
  updateDuration();
  updateProgress();
  viewer.update(0);

  if (prefersReducedMotion()) {
    setStatus("Auto-scroll paused (prefers-reduced-motion). Press Play to start.");
    return; // remains paused, with the first pages painted at offset 0
  }
  toggleLoop(true);
  ensurePainting();
}

/** Don't burn CPU (or fuel the timer) while the tab is hidden. */
function suspendWhenHidden(): void {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      scroller.stop();
      stopPainting();
    } else if (toggle.getAttribute("aria-pressed") === "false") {
      toggleLoop(true);
      ensurePainting();
    }
  });
}

window.addEventListener(
  "pagehide",
  () => {
    stopPainting();
    viewer.destroy();
  },
  { once: true },
);

suspendWhenHidden();
void main();
