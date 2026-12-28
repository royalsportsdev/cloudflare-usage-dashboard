import fs from "node:fs";
import path from "node:path";
import { extractCounters } from "./burn-rate.mjs";

const HISTORY_VERSION = 1;
const RETENTION_MS = 90 * 86_400_000;
const RAW_DETAIL_MS = 7 * 86_400_000;
const DEDUP_WINDOW_MS = 60_000;
const MAX_SAMPLES_PER_ACCOUNT = 2500;

export function defaultHistoryPath(rootDir) {
  return path.join(rootDir, "data", "history.json");
}

export function loadHistory(historyPath) {
  try {
    if (!fs.existsSync(historyPath)) {
      return { version: HISTORY_VERSION, accounts: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.accounts !== "object") {
      return { version: HISTORY_VERSION, accounts: {} };
    }
    return { version: HISTORY_VERSION, accounts: parsed.accounts };
  } catch {
    return { version: HISTORY_VERSION, accounts: {} };
  }
}

export function getAccountSamples(history, accountId) {
  if (!accountId || !history?.accounts?.[accountId]) return [];
  const samples = history.accounts[accountId].samples;
  return Array.isArray(samples) ? samples : [];
}

/**
 * Compact older samples (>7d old) to at most one latest reading per UTC hour,
 * prune beyond 90 days, and cap total samples per account.
 */
export function pruneSamples(samples, nowMs) {
  const cutoffMs = nowMs - RETENTION_MS;
  const rawCutoffMs = nowMs - RAW_DETAIL_MS;

  const sorted = (samples || [])
    .filter((s) => {
      const ts = Date.parse(s?.ts);
      return Number.isFinite(ts) && ts >= cutoffMs;
    })
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

  const olderByHour = new Map();
  const recent = [];

  for (const s of sorted) {
    const ts = Date.parse(s.ts);
    if (ts < rawCutoffMs) {
      const hourBucket = s.ts.slice(0, 13); // YYYY-MM-DDTHH
      olderByHour.set(hourBucket, s);
    } else {
      recent.push(s);
    }
  }

  const merged = [...olderByHour.values(), ...recent];
  return merged.length > MAX_SAMPLES_PER_ACCOUNT
    ? merged.slice(merged.length - MAX_SAMPLES_PER_ACCOUNT)
    : merged;
}

export function saveHistory(historyPath, history) {
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  const tmpPath = `${historyPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(history, null, 2));
  fs.renameSync(tmpPath, historyPath);
}

/**
 * Append (or deduplicate within 60s) a live usage snapshot to local history
 * keyed by accountId, returning the updated sample list for that account.
 */
export function recordSnapshot(historyPath, usageData) {
  const accountId = usageData?.meta?.accountId;
  if (!accountId || usageData?.meta?.source === "sample") {
    return [];
  }

  const ts = usageData.meta.fetchedAt || new Date().toISOString();
  const nowMs = Date.parse(ts);
  if (!Number.isFinite(nowMs)) return [];

  const sample = {
    ts,
    day: usageData.meta.todayUtc || ts.slice(0, 10),
    month: usageData.meta.monthStart || `${ts.slice(0, 7)}-01`,
    counters: extractCounters(usageData),
  };

  const history = loadHistory(historyPath);
  const existing = getAccountSamples(history, accountId);

  const prev = existing[existing.length - 1];
  const prevMs = prev ? Date.parse(prev.ts) : NaN;
  const next = [...existing];

  if (
    prev &&
    Number.isFinite(prevMs) &&
    Math.abs(nowMs - prevMs) < DEDUP_WINDOW_MS &&
    prev.day === sample.day &&
    prev.month === sample.month
  ) {
    next[next.length - 1] = sample;
  } else {
    next.push(sample);
  }

  const pruned = pruneSamples(next, nowMs);
  history.accounts[accountId] = { samples: pruned };
  saveHistory(historyPath, history);
  return pruned;
}
