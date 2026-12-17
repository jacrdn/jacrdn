// Tiny static server for the Next.js `out/` export (maps /path to /path.html like Vercel's cleanUrls).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] || "out");
const port = Number(process.argv[3] || 4321);
const types = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff2": "font/woff2", ".txt": "text/plain", ".ico": "image/x-icon",
};

function resolveFile(urlPath) {
  const clean = decodeURIComponent(urlPath.split("?")[0]).replace(/\/+$/, "") || "/";
  const candidates = clean === "/" ? ["/index.html"] : [clean, clean + ".html", clean + "/index.html"];
  for (const c of candidates) {
    const p = path.join(root, c);
    if (!p.startsWith(root)) continue;
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

http.createServer((req, res) => {
  const file = resolveFile(req.url || "/");
  if (!file) {
    res.writeHead(404, { "content-type": "text/html" });
    const nf = path.join(root, "404.html");
    res.end(fs.existsSync(nf) ? fs.readFileSync(nf) : "not found");
    return;
  }
  res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}).listen(port, () => console.log(`static ${root} on http://localhost:${port}`));
