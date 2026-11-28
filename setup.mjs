/**
 * Copies the pdf.js runtime that this project serves at /pdfjs/.
 *
 * A normal project would `npm install pdfjs-dist` and point its bundler
 * (vite / webpack / esbuild) at node_modules. This project instead runs
 * straight from Node with no bundler, so `setup.mjs` verifies that
 * pdfjs-dist@5 is installed and copies the two files the browser needs
 * into ./pdfjs/build/.
 *
 * Usage:  npm install && npm run setup
 */
import { cp, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const SRC = join(ROOT, "node_modules", "pdfjs-dist");
const DEST = join(ROOT, "pdfjs", "build");

const FILES = ["pdf.mjs", "pdf.worker.mjs"];

async function main() {
  if (!existsSync(join(SRC, "package.json"))) {
    console.error(
      "pdfjs-dist is not installed.\n" +
        "Run:  npm install\n" +
        "      npm run setup",
    );
    process.exit(1);
  }

  const pkg = JSON.parse(await readFile(join(SRC, "package.json"), "utf8"));
  if (!String(pkg.version).startsWith("5.")) {
    console.warn(
      `Warning: expected pdfjs-dist@5.x, found ${pkg.version}. ` +
        "The app targets the v5 ESM build (pdf-dist/build/pdf.mjs).",
    );
  }

  await mkdir(DEST, { recursive: true });
  for (const name of FILES) {
    await cp(join(SRC, "build", name), join(DEST, name));
    console.log(`copied build/${name}`);
  }
  console.log(`pdf.js ${pkg.version} ready in ${DEST}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
