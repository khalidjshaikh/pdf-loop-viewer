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

// pdf.js needs its worker to parse the file off the main thread.
pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/build/pdf.worker.mjs";

const track = el<HTMLElement>("track");
const status = el<HTMLDivElement>("status");
const speedInput = el<HTMLInputElement>("speed");
const speedOut = el<HTMLOutputElement>("speed-out");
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
    viewer.update(scroller.offset);
    ensurePainting();
  },
});

const scroller = new LoopScroller({
  track,
  speedPxPerSec: initialSpeed,
  loopDistancePx: 1,
});

speedInput.value = String(initialSpeed);
speedOut.value = `${initialSpeed} px/s`;
toggleLoop(false); // reflect the paused default until the PDF is ready

// ── controls ───────────────────────────────────────────────────────────────

/** Play/pause + button label, in one place. */
function toggleLoop(run: boolean): void {
  if (run) scroller.start();
  else scroller.stop();
  toggle.textContent = run ? "Pause" : "Play";
  toggle.setAttribute("aria-pressed", String(!run)); // pressed = paused
}

function setSpeed(pxPerSec: number): void {
  const speed = clamp(pxPerSec, MIN_SPEED, MAX_SPEED);
  scroller.setSpeed(speed);
  speedInput.value = String(speed);
  speedOut.value = `${speed} px/s`;
}

speedInput.addEventListener("input", () => setSpeed(Number(speedInput.value)));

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
 */
let paintTimer: number | null = null;

function ensurePainting(): void {
  if (paintTimer !== null) return;
  const tick = () => {
    if (viewer.isDestroyed) {
      stopPainting();
      return;
    }
    if (scroller.running) viewer.update(scroller.offset);
  };
  paintTimer = window.setInterval(tick, PAINT_CHECK_MS);
  tick();
}

function stopPainting(): void {
  if (paintTimer !== null) {
    window.clearInterval(paintTimer);
    paintTimer = null;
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
