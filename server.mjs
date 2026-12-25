import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchLiveUsage, loadEnvFile } from "./lib/cloudflare.mjs";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
loadEnvFile(rootDir);

const publicDir = path.join(rootDir, "public");
const dataPath = path.join(rootDir, "data", "usage.json");
const port = Number(process.env.PORT || 4173);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function readCachedUsage() {
  const raw = fs.readFileSync(dataPath, "utf8");
  const parsed = JSON.parse(raw);
  parsed.liveRefreshEnabled = Boolean(process.env.CLOUDFLARE_API_TOKEN);
  return parsed;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${port}`);

  if (req.method === "GET" && url.pathname === "/api/usage") {
    try {
      return sendJson(res, 200, readCachedUsage());
    } catch (err) {
      return sendJson(res, 500, { error: String(err.message || err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/refresh") {
    const token = process.env.CLOUDFLARE_API_TOKEN;
    if (!token) {
      const cached = readCachedUsage();
      const label = cached?.meta?.source === "sample" ? "sample data" : "cached snapshot";
      return sendJson(res, 200, {
        ...cached,
        refreshNotice: `Showing ${label}. Add CLOUDFLARE_API_TOKEN in .env for live refreshes.`,
      });
    }
    try {
      const live = await fetchLiveUsage({
        token,
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      });
      fs.writeFileSync(dataPath, JSON.stringify(live, null, 2));
      live.liveRefreshEnabled = true;
      const notices = [];
      if (live.pagesBuilds && !live.pagesBuilds.available) {
        notices.push(`Pages monthly builds skipped: ${live.pagesBuilds.error}`);
      }
      if (live.durableObjects && !live.durableObjects.available) {
        notices.push(`Durable Objects analytics unavailable: ${live.durableObjects.error}`);
      }
      if (live.workersAi && !live.workersAi.available) {
        notices.push(`Workers AI analytics unavailable: ${live.workersAi.error}`);
      }
      if (notices.length) live.refreshNotice = notices.join(" ");
      return sendJson(res, 200, live);
    } catch (err) {
      return sendJson(res, 502, { error: String(err.message || err) });
    }
  }

  // Static files
  let relPath = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const resolved = path.resolve(publicDir, relPath);
  if (!resolved.startsWith(publicDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    const fallback = path.join(publicDir, "index.html");
    res.writeHead(200, { "Content-Type": MIME[".html"] });
    fs.createReadStream(fallback).pipe(res);
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(resolved).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Cloudflare Usage dashboard running at http://localhost:${port}`);
});
