import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchLiveUsage, loadEnvFile } from "./lib/cloudflare.mjs";
import { buildForecast, formatRunwayHours, refreshForecastFreshness, SEVERITY_RANK } from "./lib/burn-rate.mjs";
import { defaultHistoryPath, getAccountSamples, loadHistory, recordSnapshot } from "./lib/history.mjs";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
loadEnvFile(rootDir);

const publicDir = path.join(rootDir, "public");
const burnRateModulePath = path.join(rootDir, "lib", "burn-rate.mjs");
const dataPath = path.join(rootDir, "data", "usage.json");
const sampleDataPath = path.join(rootDir, "lib", "sample-usage.json");
const historyPath = defaultHistoryPath(rootDir);
const port = Number(process.env.PORT || 4173);

function parsePollIntervalMinutes(raw) {
  if (raw === undefined || raw === "") return 15;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1440, Math.max(1, Math.round(n)));
}

const pollIntervalMinutes = parsePollIntervalMinutes(process.env.POLL_INTERVAL_MINUTES);
const pollerState = {
  lastPollAt: null,
  lastError: null,
};
let refreshInFlight = null;

function getPollerMeta() {
  return {
    enabled: Boolean(process.env.CLOUDFLARE_API_TOKEN && pollIntervalMinutes > 0),
    intervalMinutes: pollIntervalMinutes,
    lastPollAt: pollerState.lastPollAt,
    lastError: pollerState.lastError,
  };
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, filePath);
}

function buildRefreshNotices(live) {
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
  return notices.length ? notices.join(" ") : null;
}

async function refreshLiveSnapshot({ source = "manual" } = {}) {
  if (refreshInFlight) return refreshInFlight;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return null;

  refreshInFlight = (async () => {
    const live = await fetchLiveUsage({
      token,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    });
    const samples = recordSnapshot(historyPath, live);
    live.forecast = buildForecast(live, { samples });
    writeJsonAtomic(dataPath, live);
    pollerState.lastPollAt = live.meta.fetchedAt;
    pollerState.lastError = null;

    if (source === "poll") {
      const urgent = Object.values(live.forecast.quotas)
        .filter((q) => SEVERITY_RANK[q.severity] >= SEVERITY_RANK.critical)
        .sort((a, b) => b.urgencyScore - a.urgencyScore);
      if (urgent.length) {
        for (const a of urgent) {
          const eta = a.exhausted ? "exhausted" : `dry in ${formatRunwayHours(a.hoursToExhaustion)}`;
          console.warn(`[poll][${a.severity.toUpperCase()}] ${a.service} · ${a.resource}: ${a.burnRate}x burn (${a.lastHourPctPerHr}%/hr), ${eta}`);
        }
      }
    }
    return live;
  })();

  try {
    return await refreshInFlight;
  } catch (err) {
    if (source === "poll") {
      pollerState.lastError = String(err.message || err);
      console.warn(`[poll] refresh failed: ${pollerState.lastError}`);
    }
    throw err;
  } finally {
    refreshInFlight = null;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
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
  const sourcePath = fs.existsSync(dataPath) ? dataPath : sampleDataPath;
  const raw = fs.readFileSync(sourcePath, "utf8");
  const parsed = JSON.parse(raw);
  const samples = parsed?.meta?.source === "sample"
    ? []
    : getAccountSamples(loadHistory(historyPath), parsed?.meta?.accountId);
  parsed.forecast = refreshForecastFreshness(parsed, { samples, now: Date.now() });
  parsed.liveRefreshEnabled = Boolean(process.env.CLOUDFLARE_API_TOKEN);
  parsed.poller = getPollerMeta();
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
      const live = await refreshLiveSnapshot({ source: "manual" });
      live.liveRefreshEnabled = true;
      live.poller = getPollerMeta();
      const notice = buildRefreshNotices(live);
      if (notice) live.refreshNotice = notice;
      return sendJson(res, 200, live);
    } catch (err) {
      return sendJson(res, 502, { error: String(err.message || err) });
    }
  }

  // Shared pure ESM forecaster module (browser + Node single source of truth)
  if (req.method === "GET" && url.pathname === "/lib/burn-rate.mjs") {
    res.writeHead(200, { "Content-Type": MIME[".mjs"], "Cache-Control": "no-store" });
    fs.createReadStream(burnRateModulePath).pipe(res);
    return;
  }

  // Static files
  let relPath = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const resolved = path.resolve(publicDir, relPath);
  if (!resolved.startsWith(publicDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    const fallback = path.join(publicDir, "index.html");
    res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
    fs.createReadStream(fallback).pipe(res);
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(resolved).pipe(res);
});

let pollTimer = null;

server.listen(port, "127.0.0.1", () => {
  console.log(`Cloudflare Usage dashboard running at http://localhost:${port}`);
  if (process.env.CLOUDFLARE_API_TOKEN && pollIntervalMinutes > 0) {
    console.log(`Periodic odometer poller active (every ${pollIntervalMinutes}m; set POLL_INTERVAL_MINUTES=0 to disable)`);
    pollTimer = setInterval(() => {
      refreshLiveSnapshot({ source: "poll" }).catch(() => {});
    }, pollIntervalMinutes * 60_000);
  }
});

function shutdown() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
