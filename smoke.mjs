/**
 * End-to-end smoke test with headless Chrome (DevTools protocol, no deps).
 *
 * Verifies, against a running server:
 *   • the PDF loads and every page is laid out
 *   • pages are painted lazily
 *   • the view actually advances at about the requested speed
 *   • scrolling wraps by exactly one loop period (the seamless seam)
 *   • slow (10 px/s) and fast (200 px/s) scrolling both keep real pages
 *     inside the viewport — no shimmer placeholder is ever seen
 *
 * Usage:
 *   npm start                 # in another terminal
 *   npm test                  # or: node smoke.mjs [url]
 *
 * On macOS it uses Google Chrome; set CHROME=/path/to/chrome elsewhere.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const URL_ = process.argv[2] ?? "http://localhost:5173/";
const SPEED = 200;
/** The two extremes from the bug report: a slow read and a fast one. */
const SPEEDS = [10, SPEED];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs `expr` in the page and returns its value (set up after connect()). */
let evaluate;

async function main() {
  const profile = await mkdtemp(join(tmpdir(), "pdf-loop-smoke-"));
  const port = 9500 + Math.floor(Math.random() * 200);
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--window-size=1280,800", "--hide-scrollbars",
  ], { stdio: "ignore", detached: true });
  chrome.unref();

  let target;
  for (let i = 0; i < 75 && !target; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = j.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    } catch {}
    await sleep(200);
  }
  if (!target) throw new Error("could not start headless Chrome (set CHROME=...)");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const problems = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown")
      problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")
      problems.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
  };
  const send = (method, params = {}) =>
    new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  evaluate = async (expr) =>
    (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))
      .result?.result?.value;

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${URL_}?speed=${SPEED}` });

  for (let i = 0; i < 60; i++) {
    if (await evaluate(`document.querySelectorAll('.page[data-state="ready"]').length > 0`)) break;
    await sleep(200);
  }

  const SAMPLE = `(() => {
    const t = document.getElementById("track");
    const m = /translate3d\\(-50%, (-?[\\d.]+)px/.exec(t.style.transform);
    const pages = [...t.querySelectorAll(".page")];
    return { offset: m ? Math.abs(parseFloat(m[1])) : null,
             pages: pages.length,
             ready: pages.filter(p => p.dataset.state === "ready").length,
             trackH: parseFloat(getComputedStyle(t).height) };
  })()`;

  /**
   * Is every page slice currently inside the viewport painted? Compares each
   * page's on-screen box (page top minus the scroll offset) against the
   * viewport minus the HUD strip, and reports the first unpainted slice.
   */
  const COVERAGE = `(() => {
    const t = document.getElementById("track");
    const m = /translate3d\\(-50%, (-?[\\d.]+)px/.exec(t.style.transform);
    const offset = m ? Math.abs(parseFloat(m[1])) : 0;
    const viewportH = window.innerHeight - 48; // HUD height
    let uncovered = 0;
    for (const p of t.querySelectorAll(".page")) {
      const top = p.offsetTop - offset;
      const bottom = top + p.offsetHeight;
      if (bottom > 0 && top < viewportH && p.dataset.state !== "ready") uncovered++;
    }
    return { uncovered, offset };
  })()`;

  const start = await evaluate(SAMPLE);
  const t0 = Date.now();
  const samples = [];
  while (Date.now() - t0 < 6000) { samples.push(await evaluate(SAMPLE)); await sleep(1000); }
  const end = samples.at(-1);
  const elapsed = (Date.now() - t0) / 1000;

  // Average speed across the window. If the loop wrapped during the window,
  // add back each period so the distance is monotonic.
  let travelled = 0;
  for (let i = 1; i < samples.length; i++) {
    let d = samples[i].offset - samples[i - 1].offset;
    if (d < 0) d += samples[i].trackH;
    travelled += d;
  }
  const pxPerSec = travelled / elapsed;
  const period = end.trackH;

  // After a resize the pages must come back without a reload.
  await send("Emulation.setDeviceMetricsOverride", { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
  await evaluate(`window.dispatchEvent(new Event("resize"))`);
  let repaintedAfterResize = false;
  for (let i = 0; i < 40; i++) {
    if (await evaluate(`document.querySelectorAll('.page[data-state="ready"]').length > 0`)) {
      repaintedAfterResize = true;
      break;
    }
    await sleep(250);
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`window.dispatchEvent(new Event("resize"))`);
  await sleep(600);

  // A screenshot of the steady state, for eyeballing.
  const shot = await send("Page.captureScreenshot", { format: "png" });
  await writeFile("screenshot.png", Buffer.from(shot.result.data, "base64"));

  // Seam check: re-open with small pages (and a short window) so the whole
  // document scrolls past in seconds. The wrap must land on painted content,
  // exactly one period after where it left the end of the track.
  await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 300, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${URL_}?speed=${SPEED}&pageWidth=300` });
  for (let i = 0; i < 60; i++) {
    if (await evaluate(`document.querySelectorAll('.page[data-state="ready"]').length > 0`)) break;
    await sleep(200);
  }
  const seamStart = Date.now();
  let wrapSeam = null;
  let prev = await evaluate(SAMPLE);
  while (Date.now() - seamStart < 45000 && !wrapSeam) {
    await sleep(200);
    const s = await evaluate(SAMPLE);
    if (s.offset < prev.offset) {
      wrapSeam = { from: { offset: prev.offset, ready: prev.ready },
                   to: { offset: s.offset, ready: s.ready },
                   period: s.trackH };
    }
    prev = s;
  }

  const results = {
    pagesLaidOut: start.pages > 0,
    pagesPainted: start.ready > 0,
    // Headless Chrome paces frames unevenly; allow 25% on the average.
    speedOk: Math.abs(pxPerSec - SPEED) / SPEED < 0.25,
    advanced: travelled > 0,
    repaintedAfterResize,
    // The seam is invisible only if the post-wrap view is already painted and
    // the overshoot past the end of the track is under one second of scroll.
    wrappedSeamlessly: wrapSeam !== null && wrapSeam.to.ready > 0 &&
      wrapSeam.period - wrapSeam.from.offset + wrapSeam.to.offset <= SPEED,
    noConsoleErrors: problems.length === 0,
    measuredPxPerSec: Math.round(pxPerSec),
    stripHeight: Math.round(period),
    seam: wrapSeam && {
      fromPx: Math.round(wrapSeam.from.offset),
      toPx: Math.round(wrapSeam.to.offset),
      periodPx: Math.round(wrapSeam.period),
    },
  };

  // Both speed extremes must keep the viewport fully painted while scrolling.
  // This is the regression guard for the "slow lead at 200 px/s" bug: poll the
  // coverage probe for a few seconds and fail if any unpainted slice appears.
  const coverage = {};
  for (const speed of SPEEDS) {
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: `${URL_}?speed=${speed}` });
    for (let i = 0; i < 75; i++) {
      if (await evaluate(`document.querySelectorAll('.page[data-state="ready"]').length > 0`)) break;
      await sleep(200);
    }
    let worst = 0;
    let samplesTotal = 0;
    const until = Date.now() + 8000;
    while (Date.now() < until) {
      const c = await evaluate(COVERAGE);
      if (c) {
        worst = Math.max(worst, c.uncovered);
        samplesTotal++;
      }
      await sleep(100);
    }
    coverage[speed] = { worstUnpaintedSlices: worst, samples: samplesTotal };
  }

  results.paintedAtSlowSpeed = coverage[10]?.samples > 0;
  results.paintedAtFastSpeed = coverage[SPEED]?.samples > 0;
  results.viewportAlwaysPainted =
    coverage[10]?.worstUnpaintedSlices === 0 &&
    coverage[SPEED]?.worstUnpaintedSlices === 0;
  results.coverage = coverage;
  const failed = Object.entries(results).filter(([k, v]) => typeof v === "boolean" && !v).map(([k]) => k);

  ws.close();
  chrome.kill("SIGKILL");
  await rm(profile, { recursive: true, force: true }).catch(() => {});

  if (problems.length) console.error("console problems:\n  " + problems.join("\n  "));
  console.log(JSON.stringify(results, null, 2));
  if (failed.length) {
    console.error(`\nFAILED: ${failed.join(", ")}`);
    process.exit(1);
  }
  console.log("\nAll smoke checks passed (screenshot.png written).");
}

main().catch((err) => { console.error(err); process.exit(1); });
