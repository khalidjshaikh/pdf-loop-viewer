/**
 * Tiny zero-dependency dev server for this project.
 *
 * Why not `vite`?  The machine has no network access, so no npm packages.
 * This server:
 *   - serves ./public and ./pdfjs at the site root
 *   - compiles ./src/*.ts to JavaScript on every request using Node's
 *     built-in TypeScript type stripping (node:module stripTypeScriptTypes)
 *   - rewrites bare `import ... from "pdfjs-dist/..."` specifiers to the
 *     local ./pdfjs/ files copied from the installed pdfjs-dist package
 *   - serves ./src/*.ts for editors/tools that ask for TypeScript sources
 *
 * Usage:  node server.mjs [--port 5173]
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { extname, join, normalize, sep, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const portArg = process.argv.indexOf("--port");
const PORT = portArg > -1 ? Number(process.argv[portArg + 1]) : 5173;

/** Where files are served from, keyed by URL prefix. */
const ROOTS = [
  ["/pdfjs/", join(ROOT, "pdfjs")],
  ["/src/", join(ROOT, "src")],
  ["/", join(ROOT, "public")],
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8", // compiled before sending
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
};

const MAPPINGS = {
  "pdfjs-dist/build/pdf.mjs": "/pdfjs/build/pdf.mjs",
  "pdfjs-dist/build/pdf.worker.mjs": "/pdfjs/build/pdf.worker.mjs",
};

/** Rewrite bare pdf.js specifiers to our locally served copies. */
function rewriteSpecifiers(source) {
  return source.replace(
    /(from\s*|import\s*\(\s*)(["'])(pdfjs-dist\/[^"']+)\2/g,
    (whole, lead, quote, spec) => {
      const mapped = MAPPINGS[spec];
      if (!mapped) {
        throw new Error(
          `Unmapped pdfjs-dist specifier "${spec}". Add it to MAPPINGS in server.mjs.`,
        );
      }
      return `${lead}${quote}${mapped}${quote}`;
    },
  );
}

async function resolvePath(urlPath) {
  for (const [prefix, dir] of ROOTS) {
    if (urlPath.startsWith(prefix)) {
      const rel = normalize(decodeURIComponent(urlPath.slice(prefix.length)));
      if (rel.startsWith("..") || rel.startsWith(sep)) return null;
      return { file: join(dir, rel), root: dir };
    }
  }
  return null;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    ...headers,
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    let pathname = url.pathname;

    if (pathname === "/") pathname = "/index.html";

    const hit = await resolvePath(pathname);
    if (!hit) return send(res, 404, "Not found");

    let { file } = hit;
    try {
      const info = await stat(file);
      if (!info.isFile()) return send(res, 404, "Not found");
    } catch {
      return send(res, 404, `Not found: ${pathname}`);
    }

    const ext = extname(file);

    if (ext === ".ts") {
      const source = await readFile(file, "utf8");
      // Node 22.13+/23.2+/24: strip types natively. If unavailable, the
      // TypeScript is assumed to already be valid JavaScript-with-types-free.
      const js = stripTypeScriptTypes(source, { mode: "strip" });
      return send(res, 200, rewriteSpecifiers(js), {
        "Content-Type": MIME[".js"],
        "SourceMap": "",
      });
    }

    const body = await readFile(file);
    const type = MIME[ext] ?? "application/octet-stream";
    // Range support keeps large PDFs / reloads cheap.
    if (ext === ".pdf" && req.headers.range) {
      const size = body.length;
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range);
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start > end) return send(res, 416, "", { "Content-Range": `bytes */${size}` });
        res.writeHead(206, {
          "Content-Type": type,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Cache-Control": "no-store",
        });
        return res.end(body.subarray(start, end + 1));
      }
    }
    return send(res, 200, body, {
      "Content-Type": type,
      "Accept-Ranges": "bytes",
    });
  } catch (err) {
    console.error(`[server] ${req.method} ${req.url} failed:`, err);
    send(res, 500, String(err?.stack ?? err));
  }
});

server.listen(PORT, () => {
  console.log(`PDF loop viewer → http://localhost:${PORT}/`);
});
