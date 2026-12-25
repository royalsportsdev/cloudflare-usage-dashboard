import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchLiveUsage, loadEnvFile } from "./cloudflare.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnvFile(rootDir);

const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

if (!token) {
  console.error("Missing CLOUDFLARE_API_TOKEN. Copy .env.example to .env and add a read-only token.");
  process.exit(1);
}

const data = await fetchLiveUsage({ token, accountId });
const outPath = path.join(rootDir, "data", "usage.json");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(data, null, 2));
console.log(`Updated ${outPath} at ${data.meta.fetchedAt}`);
if (data.pagesBuilds && !data.pagesBuilds.available) {
  console.warn(`Note: Pages monthly builds skipped — ${data.pagesBuilds.error}`);
}
if (data.durableObjects && !data.durableObjects.available) {
  console.warn(`Note: Durable Objects analytics unavailable — ${data.durableObjects.error}`);
}
if (data.workersAi && !data.workersAi.available) {
  console.warn(`Note: Workers AI analytics unavailable — ${data.workersAi.error}`);
}
