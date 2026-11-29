/**
 * Renders every page of a PDF into a single vertical column and keeps the
 * loop offset in sync with the rendered layout.
 *
 * Rendering strategy
 * ------------------
 *  • Pages are laid out at a CSS width that fits the viewport ("fit width",
 *    capped), with their aspect ratio preserved. The canvas backing store is
 *    sized at `devicePixelRatio` so text stays crisp.
 *  • Every page gets a correctly-sized placeholder immediately, so the loop
 *    geometry is known before a single pixel is painted.
 *  • Canvases are only painted when they are within a margin of the visible
 *    band (measured from the live scroll offset), and are dropped again once
 *    they are far away. That keeps memory bounded on long documents while
 *    still allowing seamless looping.
 */

import * as pdfjs from "pdfjs-dist/build/pdf.mjs";

/** How far outside the viewport (in CSS px) we keep pages painted. */
const RENDER_MARGIN_PX = 1200;
/**
 * How far *above* the viewport a painted page is kept. Small on purpose: a
 * page that has scrolled off the top will not be needed again until the loop
 * wraps, so its canvas can be freed almost immediately.
 */
const KEEP_BEHIND_PX = 200;
const PAGE_GAP_PX = 24;
const TRACK_VPAD_PX = 40;
/** Widest the page column gets, so it stays pleasant on huge screens. */
const MAX_PAGE_WIDTH_PX = 980;
/** Guard against absurd zoom on tiny viewports. */
const MIN_PAGE_WIDTH_PX = 240;

type PageRecord = {
  readonly index: number;
  readonly el: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  /** Aspect ratio (height / width) of the unscaled page. */
  readonly aspect: number;
  cssWidth: number;
  cssHeight: number;
  /** Layout position of the page top inside the track, in CSS px. */
  top: number;
  /** True when the canvas has meaningful pixels for the current layout. */
  painted: boolean;
  /** Guards against out-of-order async paint results. */
  paintToken: number;
  painting: boolean;
  /** Settles once the in-flight paint has fully torn down (see #awaitIdle). */
  pending: Promise<void> | null;
};

export interface ViewerOptions {
  readonly fileUrl: string;
  readonly track: HTMLElement;
  readonly onStatus: (message: string, kind?: "info" | "error") => void;
  /**
   * Fired after a page finishes painting, with how long that took. The caller
   * uses it to paint far enough ahead that a page is always ready before it
   * reaches the viewport.
   */
  readonly onPaintTiming?: (ms: number) => void;
  /** Cap on the rendered page width in CSS px (default MAX_PAGE_WIDTH_PX). */
  readonly maxPageWidth?: number;
}

/** Fastest "paint required by" pitch we plan for (the maximum scroll speed). */
const MIN_PITCH_MS = 1000 / 200;

export class PdfLoopViewer {
  #doc: pdfjs.PDFDocumentProxy | null = null;
  #pages: PageRecord[] = [];
  #fileUrl: string;
  #track: HTMLElement;
  #onStatus: ViewerOptions["onStatus"];
  #onPaintTiming: ViewerOptions["onPaintTiming"];
  #maxPageWidth: number;
  #resizeObserver: ResizeObserver | null = null;
  #onWindowResize: (() => void) | null = null;
  #relayoutQueued = false;
  /** Exponentially smoothed cost of painting one page, in ms. */
  #paintCostMs = 80;
  /** Scroll distance between successive pages reaching the viewport, in px. */
  #pagePitchPx = 0;

  constructor(options: ViewerOptions) {
    this.#fileUrl = options.fileUrl;
    this.#track = options.track;
    this.#onStatus = options.onStatus;
    this.#onPaintTiming = options.onPaintTiming;
    this.#maxPageWidth = Math.max(
      MIN_PAGE_WIDTH_PX,
      options.maxPageWidth ?? MAX_PAGE_WIDTH_PX,
    );
  }

  get pageCount(): number {
    return this.#pages.length;
  }

  get isDestroyed(): boolean {
    return this.#doc === null;
  }

  /** Total track height including the inter-copy gap; the loop period. */
  get loopDistance(): number {
    if (this.#pages.length === 0) return 1;
    const last = this.#pages[this.#pages.length - 1]!;
    const loop =
      last.top + last.cssHeight + TRACK_VPAD_PX + PAGE_GAP_PX;
    // Must never exceed the element's laid-out height, or the wrap would
    // skip a slice of the last page and leave a gap at the seam.
    return Math.max(1, Math.min(loop, this.#track.offsetHeight || loop));
  }

  /** Resolves once every in-flight page paint has finished (or been cancelled). */
  async awaitIdle(): Promise<void> {
    await Promise.all(this.#pages.map((page) => page.pending));
  }

  /** Distance from one page's top to the next page's top, in CSS px. */
  #pitch(): number {
    if (this.#pagePitchPx > 0) return this.#pagePitchPx;
    const first = this.#pages[0];
    const second = this.#pages[1];
    if (first && second) return second.top - first.top;
    return first ? first.cssHeight + PAGE_GAP_PX : 0;
  }

  /** Load the document and build the initial layout. */
  async load(): Promise<void> {
    this.#onStatus("Loading PDF…");

    const task = pdfjs.getDocument({
      url: this.#fileUrl,
      // Enable text-layer-independent rendering niceties.
      disableAutoFetch: false,
      disableStream: false,
    });

    task.onProgress = ({ loaded, total }: { loaded: number; total: number }) => {
      if (total > 0) {
        this.#onStatus(`Loading PDF… ${Math.round((loaded / total) * 100)}%`);
      }
    };

    this.#doc = await task.promise;
    this.#onStatus(`Rendering ${this.#doc.numPages} page(s)…`);

    const width = this.#fitWidth();
    this.#track.replaceChildren();

    for (let i = 1; i <= this.#doc.numPages; i++) {
      const page = await this.#doc.getPage(i);
      const unscaled = page.getViewport({ scale: 1 });
      const aspect = unscaled.height / unscaled.width;

      const el = document.createElement("div");
      el.className = "page";
      el.dataset.state = "loading";
      el.dataset.pageNumber = String(i);

      const canvas = document.createElement("canvas");
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `Page ${i} of ${this.#doc.numPages}`);
      el.append(canvas);

      const record: PageRecord = {
        index: i,
        el,
        canvas,
        aspect,
        cssWidth: width,
        cssHeight: 0,
        top: 0,
        painted: false,
        paintToken: 0,
        painting: false,
        pending: null,
      };

      this.#applySize(record, width);
      this.#pages.push(record);
      this.#track.append(el);
    }

    this.#layout();
    this.#onStatus("");

    // Repaint as the window resizes (pages are re-fitted to the new width).
    this.#resizeObserver = new ResizeObserver(() => this.#queueRelayout());
    this.#resizeObserver.observe(document.documentElement);
    this.#onWindowResize = () => this.#queueRelayout();
    window.addEventListener("resize", this.#onWindowResize);
  }

  /**
   * Paint every page whose box intersects the visible band.
   *
   * @param offsetPx current loop offset (how far the track has scrolled up)
   * @param leadPx   extra distance to paint ahead of the viewport, so that
   *                 content is ready by the time a fast scroll reaches it
   *
   * The margin is deliberately asymmetric: a painted page is kept for
   * RENDER_MARGIN_PX (plus the lead) *below* the viewport so it never
   * flickers back in, but only a short tail above it — a page above the
   * viewport can never be seen again until the next loop, so there is no
   * point holding its canvas.
   */
  update(offsetPx: number, leadPx = 0): void {
    if (!this.#doc) return;

    const ahead = RENDER_MARGIN_PX + Math.max(0, leadPx);
    const viewportH = window.innerHeight;
    const bandTop = offsetPx - TRACK_VPAD_PX - (ahead + KEEP_BEHIND_PX);
    const bandBottom = offsetPx - TRACK_VPAD_PX + viewportH + ahead;

    for (const page of this.#pages) {
      const visible =
        page.top + page.cssHeight > bandTop && page.top < bandBottom;

      if (visible) {
        if (!page.painted && !page.painting) void this.#paint(page);
      } else if (page.painted) {
        this.#release(page);
      }
    }
  }

  destroy(): void {
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    if (this.#onWindowResize) window.removeEventListener("resize", this.#onWindowResize);
    this.#onWindowResize = null;
    for (const page of this.#pages) this.#release(page);
    void this.#doc?.destroy();
    this.#doc = null;
    this.#pages = [];
  }

  #fitWidth(): number {
    const available = this.#track.parentElement?.clientWidth ?? window.innerWidth;
    return clamp(
      Math.min(available - 32, this.#maxPageWidth),
      MIN_PAGE_WIDTH_PX,
      this.#maxPageWidth,
    );
  }

  #applySize(page: PageRecord, width: number): void {
    page.cssWidth = width;
    page.cssHeight = width * page.aspect;
    page.el.style.width = `${page.cssWidth}px`;
    page.el.style.height = `${page.cssHeight}px`;
  }

  /** Recompute vertical positions of all pages and re-fit to window width. */
  #layout(): void {
    const width = this.#fitWidth();
    let y = TRACK_VPAD_PX;
    for (const page of this.#pages) {
      if (page.cssWidth !== width) {
        this.#applySize(page, width);
        this.#release(page); // aspect changes → repaint at new resolution
      }
      page.top = y;
      y += page.cssHeight + PAGE_GAP_PX;
    }
    this.#pagePitchPx = this.#pages.length > 1
      ? this.#pages[1]!.top - this.#pages[0]!.top
      : 0;
    this.#track.style.height = `${y + TRACK_VPAD_PX}px`;
  }

  #queueRelayout(): void {
    if (this.#relayoutQueued) return;
    this.#relayoutQueued = true;
    requestAnimationFrame(async () => {
      this.#relayoutQueued = false;
      this.#layout();
      // Layout may have re-fitted pages while their canvases were mid-render;
      // wait for those paints to discard before repainting at the new size.
      await this.awaitIdle();
    });
  }

  /**
   * What the next page actually costs us: at the maximum scroll speed the
   * pages arrive no faster than one per MIN_PITCH_MS, so painting can, at
   * best, run at one page per frame (~16 ms). Beyond that, painting further
   * ahead buys nothing — the lead has to cover the whole pipeline instead.
   */
  #effectivePaintCostMs(): number {
    return Math.max(this.#paintCostMs, MIN_PITCH_MS);
  }

  /**
   * Pages currently being painted, and the smoothed time each takes. The
   * caller divides by this to know how long a page will wait its turn.
   */
  get paintQueue(): { readonly inFlight: number; readonly costMs: number } {
    let inFlight = 0;
    for (const page of this.#pages) if (page.painting) inFlight++;
    return { inFlight, costMs: this.#effectivePaintCostMs() };
  }

  async #paint(page: PageRecord): Promise<void> {
    const started = performance.now();
    const token = ++page.paintToken;
    page.painting = true;

    const done = this.#paintPage(page, token);
    page.pending = done;
    try {
      await done;
    } finally {
      page.painting = false;
      page.pending = null;
      // Ignore paints whose result was discarded by a release.
      if (token === page.paintToken) {
        const ms = performance.now() - started;
        this.#paintCostMs = this.#paintCostMs * 0.7 + ms * 0.3;
        this.#onPaintTiming?.(ms);
      }
    }
  }

  async #paintPage(page: PageRecord, token: number): Promise<void> {
    const doc = this.#doc;
    if (!doc) return;

    try {
      const pdfPage = await doc.getPage(page.index);
      if (token !== page.paintToken) return;

      const scale = page.cssWidth / pdfPage.getViewport({ scale: 1 }).width;
      const viewport = pdfPage.getViewport({ scale });
      const dpr = Math.min(window.devicePixelRatio || 1, 3);

      page.canvas.width = Math.max(1, Math.round(viewport.width * dpr));
      page.canvas.height = Math.max(1, Math.round(viewport.height * dpr));
      page.canvas.style.width = `${page.cssWidth}px`;
      page.canvas.style.height = `${page.cssHeight}px`;

      const ctx = page.canvas.getContext("2d", { alpha: false });
      if (!ctx) throw new Error("Canvas 2D context unavailable");

      // White background: PDFs are transparent by default.
      ctx.save();
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, page.canvas.width, page.canvas.height);
      ctx.restore();

      await pdfPage.render({
        canvasContext: ctx,
        viewport,
        transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
      }).promise;

      if (token !== page.paintToken) return;

      page.painted = true;
      page.canvas.style.visibility = "visible";
      page.el.dataset.state = "ready";
    } catch (err) {
      if (token !== page.paintToken) return;
      // pdf.js raises RenderingCancelledException when a render is torn down;
      // that's expected when we release a page, not a real failure.
      if (isCancellation(err)) {
        page.el.dataset.state = "loading";
        return;
      }
      console.error(`Failed to render page ${page.index}`, err);
      page.el.dataset.state = "error";
      this.#onStatus(`Could not render page ${page.index}.`, "error");
    }
  }

  /** Free canvas memory but keep the (CSS-sized) placeholder in the flow. */
  #release(page: PageRecord): void {
    // Bumping the token makes any in-flight paint discard its result, and
    // settles awaitIdle() so callers can repaint once the canvas is free.
    page.paintToken++;
    page.painted = false;
    if (page.canvas.width > 0) {
      page.canvas.width = 0;
      page.canvas.height = 0;
    }
    // Hide the empty canvas so the placeholder's shimmer shows through.
    page.canvas.style.visibility = "hidden";
    page.el.dataset.state = "loading";
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function isCancellation(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === "RenderingCancelledException" || name === "AbortException";
}
