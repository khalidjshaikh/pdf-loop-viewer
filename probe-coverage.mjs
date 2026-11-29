/**
 * Ad-hoc probe (not part of `npm test`): how often does the viewport show a
 * placeholder instead of a page, while scrolling a large PDF at a given speed?
 *
 * Usage:  node probe-coverage.mjs [url] [speed] [file]
 *   node probe-coverage.mjs http://localhost:5173/ 200 /2024-wttc-introduction-to-ai.pdf
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const URL_ = process.argv[2] ?? "http://localhost:5173/";
const SPEED = Number(process.argv[3] ?? 200);
const FILE = process.argv[4] ?? "";
/** Optional page-width override (a very wide page exceeds the render margin). */
const PAGE_WIDTH = Number(process.env.PAGE_WIDTH ?? 0) || 0;
const SECONDS = Number(process.env.PROBE_SECONDS ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** First window in the viewport that shows a page still shimmering. */
const PROBE = `(() => {
  const t = document.getElementById("track");
  const m = /translate3d\\(-50%, (-?[\\d.]+)px/.exec(t.style.transform);
  const offset = m ? Math.abs(parseFloat(m[1])) : 0;
  const viewportH = window.innerHeight - 48;
  const uncovered = [];
  for (const p of t.querySelectorAll(".page")) {
    const top = p.offsetTop - offset;
    const bottom = top + p.offsetHeight;
    if (bottom > 0 && top < viewportH && p.dataset.state !== "ready")
      uncovered.push({ page: Number(p.dataset.pageNumber),
                       visiblePx: Math.round(Math.min(bottom, viewportH) - Math.max(top, 0)) });
  }
  return { offset: Math.round(offset), uncovered,
           ready: t.querySelectorAll('.page[data-state="ready"]').length,
           total: t.querySelectorAll('.page').length };
})()`;

async function main() {
  const profile = await mkdtemp(join(tmpdir(), "pdf-probe-"));
  const port = 9700 + Math.floor(Math.random() * 200);
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--hide-scrollbars",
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
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === "Runtime.exceptionThrown")
      problems.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
  };
  const send = (method, params = {}) =>
    new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) =>
    (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))
      .result?.result?.value;

  // Emulate a modest laptop: PDF.js rendering is CPU-bound, so throttling it
  // widens the window in which a page reaches the viewport before it is
  // painted — exactly where a too-short paint lead shows up.
  const CPU_RATE = Number(process.env.CPU_RATE ?? 4);
  if (CPU_RATE > 1) await send("Emulation.setCPUThrottlingRate", { rate: CPU_RATE });

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
  const url = `${URL_}?speed=${SPEED}${FILE ? `&file=${encodeURIComponent(FILE)}` : ""}${PAGE_WIDTH ? `&pageWidth=${PAGE_WIDTH}` : ""}`;
  console.log("probing", url);
  await send("Page.navigate", { url });

  for (let i = 0; i < 150; i++) {
    if (await evaluate(`document.querySelectorAll('.page[data-state="ready"]').length > 0`)) break;
    await sleep(200);
  }

  let samples = 0, bad = 0, worstSlice = 0, affectedPages = new Set();
  const until = Date.now() + SECONDS * 1000;
  let sawLoadingEver = 0;
  const firstProbe = await evaluate(PROBE);
  const firstBadAtMs = { value: null };
  const t0 = Date.now();
  while (Date.now() < until) {
    const p = await evaluate(PROBE);
    if (p) {
      samples++;
      if (p.uncovered.length) {
        bad++;
        if (firstBadAtMs.value === null) firstBadAtMs.value = Date.now() - t0;
        for (const u of p.uncovered) {
          affectedPages.add(u.page);
          worstSlice = Math.max(worstSlice, u.visiblePx);
        }
      }
      // Sanity signal: 'loading' pages must be observable, or the probe is
      // blind (e.g. the track transform wasn't being parsed).
      if (p.ready < p.total) sawLoadingEver++;
    }
    await sleep(100);
  }

  ws.close();
  chrome.kill("SIGKILL");
  await rm(profile, { recursive: true, force: true }).catch(() => {});

  console.log(JSON.stringify({
    speed: SPEED,
    file: FILE || "(default)",
    pageWidth: PAGE_WIDTH || "(auto)",
    cpuThrottle: Number(process.env.CPU_RATE ?? 4),
    samples,
    firstProbe,
    sawAnyLoadingPageInSamples: sawLoadingEver,
    samplesWithPlaceholder: bad,
    firstPlaceholderAtMsAfterFirstReady: firstBadAtMs.value,
    placeholderRatePct: samples ? Math.round((bad / samples) * 100) : 0,
    worstPlaceholderHeightPx: worstSlice,
    pagesAffected: [...affectedPages].sort((a, b) => a - b),
    consoleErrors: problems,
  }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
