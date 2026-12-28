import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchLiveUsage, loadEnvFile } from "./cloudflare.mjs";
import { buildForecast, formatRunwayHours, SEVERITY_RANK } from "./burn-rate.mjs";
import { defaultHistoryPath, recordSnapshot } from "./history.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnvFile(rootDir);

const failOnCritical = process.argv.includes("--fail-on-critical");
const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

if (!token) {
  console.error("Missing CLOUDFLARE_API_TOKEN. Copy .env.example to .env and add a read-only token.");
  process.exit(1);
}

const data = await fetchLiveUsage({ token, accountId });
const historyPath = defaultHistoryPath(rootDir);
const samples = recordSnapshot(historyPath, data);
data.forecast = buildForecast(data, { samples });

const outPath = path.join(rootDir, "data", "usage.json");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const tmpPath = `${outPath}.${process.pid}.tmp`;
fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
fs.renameSync(tmpPath, outPath);
console.log(`Updated ${outPath} at ${data.meta.fetchedAt} (${samples.length} local history samples)`);

if (data.pagesBuilds && !data.pagesBuilds.available) {
  console.warn(`Note: Pages monthly builds skipped — ${data.pagesBuilds.error}`);
}
if (data.durableObjects && !data.durableObjects.available) {
  console.warn(`Note: Durable Objects analytics unavailable — ${data.durableObjects.error}`);
}
if (data.workersAi && !data.workersAi.available) {
  console.warn(`Note: Workers AI analytics unavailable — ${data.workersAi.error}`);
}

const alerts = Object.values(data.forecast.quotas)
  .filter((q) => SEVERITY_RANK[q.severity] >= SEVERITY_RANK.warning)
  .sort((a, b) => b.urgencyScore - a.urgencyScore || b.burnRate - a.burnRate);

if (alerts.length) {
  console.warn("\nBurn-rate alerts:");
  for (const a of alerts) {
    const eta = a.exhausted
      ? "exhausted"
      : a.willExhaustEarly && a.hoursToExhaustion !== null
        ? `dry in ${formatRunwayHours(a.hoursToExhaustion)}`
        : `p50 ${a.projectedRemainingPct.p50}% left`;
    const gap = a.pollGap && a.gapHours ? ` [poll gap ${a.gapHours}h]` : "";
    console.warn(
      `  [${a.severity.toUpperCase()}] ${a.service} · ${a.resource}: ${a.usedPct}% used, ${a.burnRate}x burn (${a.lastHourPctPerHr}%/hr), ${eta}, p10/p50/p90 rem ${a.projectedRemainingPct.p10}%/${a.projectedRemainingPct.p50}%/${a.projectedRemainingPct.p90}%${gap}`,
    );
  }
}

if (failOnCritical && data.forecast.criticalCount > 0) {
  process.exit(2);
}
