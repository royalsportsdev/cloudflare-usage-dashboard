import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildForecast,
  computeOdometerRate,
  forecastQuota,
  formatRunwayHours,
  getWindowBounds,
  quantile,
  refreshForecastFreshness,
  SEVERITY_RANK,
} from "../lib/burn-rate.mjs";
import { fetchLiveUsage } from "../lib/cloudflare.mjs";
import { getAccountSamples, loadHistory, pruneSamples, recordSnapshot } from "../lib/history.mjs";

test("SRE core invariant: 70% exhausted in hour 1 alerts far higher than 20% left in last hour", () => {
  const hour1 = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes, deletes, lists",
    window: "daily",
    limit: 1000,
    unit: "ops",
    used: 700,
    now: "2026-12-28T01:00:00.000Z",
    lastHourUnits: 700,
    lastHourWindowHours: 1,
  });

  const hour23 = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes, deletes, lists",
    window: "daily",
    limit: 1000,
    unit: "ops",
    used: 800,
    now: "2026-12-28T23:00:00.000Z",
    lastHourUnits: 35,
    lastHourWindowHours: 1,
  });

  assert.equal(hour1.severity, "critical");
  assert.equal(hour1.burnRate, 16.8);
  assert.equal(hour1.lastHourPctPerHr, 70);
  assert.equal(hour1.willExhaustEarly, true);
  assert.ok(hour1.hoursToExhaustion > 0 && hour1.hoursToExhaustion < 1, `expected <1h runway, got ${hour1.hoursToExhaustion}`);
  assert.equal(hour1.projectedRemainingPct.p50, 0);
  assert.equal(hour1.projectedRemainingPct.p10, 0);

  assert.equal(hour23.severity, "ok");
  assert.ok(hour23.burnRate < 1.0, `expected <1.0x burn, got ${hour23.burnRate}`);
  assert.equal(hour23.willExhaustEarly, false);
  assert.equal(hour23.hoursToExhaustion, null);
  assert.ok(hour23.projectedRemainingPct.p50 >= 15, `expected >=15% remaining, got ${hour23.projectedRemainingPct.p50}`);

  assert.ok(SEVERITY_RANK[hour1.severity] > SEVERITY_RANK[hour23.severity]);
  assert.ok(hour1.urgencyScore > hour23.urgencyScore + 40);
});

test("Final-hour sudden spike with 20% left still triggers critical exhaustion alert", () => {
  const spike = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes, deletes, lists",
    window: "daily",
    limit: 1000,
    unit: "ops",
    used: 800,
    now: "2026-12-28T23:00:00.000Z",
    lastHourUnits: 320,
    lastHourWindowHours: 1,
  });

  assert.equal(spike.willExhaustEarly, true);
  assert.ok(spike.hoursToExhaustion < 1, `expected <1h runway, got ${spike.hoursToExhaustion}`);
  assert.equal(spike.severity, "critical");
});

test("Early-window cold-start noise damping avoids false alerts right after 00:00 UTC", () => {
  const tinyBurst = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes, deletes, lists",
    window: "daily",
    limit: 1000,
    unit: "ops",
    used: 15, // 1.5% in first 2 minutes
    now: "2026-12-28T00:02:00.000Z",
    lastHourUnits: 15,
    lastHourWindowHours: 2 / 60,
  });

  assert.equal(tinyBurst.severity, "ok");
});

test("Exhausted and zero-usage boundary states behave cleanly", () => {
  const exhausted = forecastQuota({
    id: "workers_ai_neurons",
    service: "Workers AI",
    resource: "Neurons",
    window: "daily",
    limit: 10_000,
    used: 10_250,
    now: "2026-12-28T10:00:00.000Z",
  });
  assert.equal(exhausted.severity, "exhausted");
  assert.equal(exhausted.hoursToExhaustion, 0);
  assert.deepEqual(exhausted.projectedRemainingPct, { p10: 0, p50: 0, p90: 0 });
  assert.ok(exhausted.urgencyScore >= 100);

  const idle = forecastQuota({
    id: "workers_ai_neurons",
    service: "Workers AI",
    resource: "Neurons",
    window: "daily",
    limit: 10_000,
    used: 0,
    now: "2026-12-28T10:00:00.000Z",
    lastHourUnits: 0,
    lastHourWindowHours: 1,
  });
  assert.equal(idle.severity, "ok");
  assert.equal(idle.burnRate, 0);
  assert.equal(idle.willExhaustEarly, false);
  assert.equal(idle.urgencyScore, 0);
});

test("Local odometer handles normal polls, missed poll gaps, UTC midnight rollover, and counter drops", () => {
  // Normal 1-hour interval
  const normal = computeOdometerRate({
    metricId: "kv_writes",
    windowType: "daily",
    windowStart: "2026-12-28",
    nowMs: Date.parse("2026-12-28T06:00:00.000Z"),
    currentValue: 260,
    samples: [
      { ts: "2026-12-28T04:00:00.000Z", day: "2026-12-28", month: "2026-12-01", counters: { kv_writes: 100 } },
      { ts: "2026-12-28T05:00:00.000Z", day: "2026-12-28", month: "2026-12-01", counters: { kv_writes: 140 } },
    ],
  });
  assert.equal(normal.available, true);
  assert.equal(normal.unitsPerHour, 120);
  assert.equal(normal.pollGap, false);
  assert.equal(normal.source, "local-odometer");

  // Missed poll gap (4 hours since last reading -> 200 / 4h = 50 units/hr, flagged pollGap=true)
  const gapped = computeOdometerRate({
    metricId: "kv_writes",
    windowType: "daily",
    windowStart: "2026-12-28",
    nowMs: Date.parse("2026-12-28T09:00:00.000Z"),
    currentValue: 340,
    samples: [
      { ts: "2026-12-28T05:00:00.000Z", day: "2026-12-28", month: "2026-12-01", counters: { kv_writes: 140 } },
    ],
  });
  assert.equal(gapped.available, true);
  assert.equal(gapped.unitsPerHour, 50);
  assert.equal(gapped.pollGap, true);
  assert.equal(gapped.gapHours, 4);
  assert.equal(gapped.source, "local-odometer-gap");

  // UTC midnight rollover (prev day=900 at 23:30Z, new day=40 at 00:30Z -> 80/hr, never negative)
  const rollover = computeOdometerRate({
    metricId: "kv_writes",
    windowType: "daily",
    windowStart: "2026-12-28",
    nowMs: Date.parse("2026-12-28T00:30:00.000Z"),
    currentValue: 40,
    samples: [
      { ts: "2026-12-27T23:30:00.000Z", day: "2026-12-27", month: "2026-12-01", counters: { kv_writes: 900 } },
    ],
  });
  assert.equal(rollover.available, true);
  assert.equal(rollover.rolloverDetected, true);
  assert.equal(rollover.unitsPerHour, 80);
  assert.equal(rollover.source, "window-rollover");

  // Counter drop inside same window never produces negative rate
  const drop = computeOdometerRate({
    metricId: "kv_writes",
    windowType: "daily",
    windowStart: "2026-12-28",
    nowMs: Date.parse("2026-12-28T06:00:00.000Z"),
    currentValue: 100,
    samples: [
      { ts: "2026-12-28T05:00:00.000Z", day: "2026-12-28", month: "2026-12-01", counters: { kv_writes: 500 } },
    ],
  });
  assert.equal(drop.available, false);
  assert.equal(drop.source, "counter-reset");
});

test("Weekday vs. weekend learning produces distinct p10/p50/p90 projections with strict monotonicity", () => {
  // Build 28 completed days: weekdays ~800/1000, weekends ~120/1000
  const dailySeries = [];
  const start = Date.UTC(2026, 10, 29); // 2026-11-29 (Sun)
  for (let i = 0; i < 29; i++) {
    const dt = new Date(start + i * 86_400_000);
    const iso = dt.toISOString().slice(0, 10);
    const dow = dt.getUTCDay();
    const isWe = dow === 0 || dow === 6;
    dailySeries.push({
      date: iso,
      kvWrites: isWe ? 100 + (i % 3) * 20 : 750 + (i % 5) * 25,
    });
  }

  // Evaluate identical midday state (150 used at 12:00Z) on a Saturday vs. a Monday
  const saturday = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes, deletes, lists",
    window: "daily",
    limit: 1000,
    used: 150,
    now: "2026-12-26T12:00:00.000Z", // Saturday
    dailySeries,
  });

  const monday = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes, deletes, lists",
    window: "daily",
    limit: 1000,
    used: 150,
    now: "2026-12-28T12:00:00.000Z", // Monday
    dailySeries,
  });

  assert.equal(saturday.dayType, "weekend");
  assert.equal(saturday.patternSource, "weekend");
  assert.equal(monday.dayType, "weekday");
  assert.equal(monday.patternSource, "weekday");

  for (const res of [saturday, monday]) {
    const { p10, p50, p90 } = res.projectedRemainingPct;
    assert.ok(p10 >= 0 && p10 <= p50 && p50 <= p90 && p90 <= 100, `non-monotonic quantiles: ${JSON.stringify(res.projectedRemainingPct)}`);
  }

  assert.ok(
    saturday.projectedRemainingPct.p50 > monday.projectedRemainingPct.p50 + 10,
    `expected weekend p50 (${saturday.projectedRemainingPct.p50}%) > weekday p50 (${monday.projectedRemainingPct.p50}%)`,
  );
});

test("Intra-day hourly local history learns morning-heavy vs. quiet-evening curve", () => {
  // 4 past weekdays: heavy batch at 02:00Z reaches 600, then barely moves (620 by 23:00Z)
  const weekdays = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"];
  const samples = [];
  for (const day of weekdays) {
    samples.push(
      { ts: `${day}T14:00:00.000Z`, day, month: "2026-12-01", counters: { kv_writes: 600 } },
      { ts: `${day}T23:00:00.000Z`, day, month: "2026-12-01", counters: { kv_writes: 620 } },
    );
  }
  const res = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes, deletes, lists",
    window: "daily",
    limit: 1000,
    used: 600,
    now: "2026-12-28T14:00:00.000Z", // Monday 14:00Z
    lastHourUnits: 2,
    lastHourWindowHours: 1,
    samples,
  });

  assert.equal(res.patternSource, "weekday-hourly");
  assert.equal(res.patternSampleDays, 4);
  assert.ok(res.projectedRemainingPct.p50 >= 25, `expected quiet evening remaining >=25%, got ${res.projectedRemainingPct.p50}%`);
});

test("Monthly window handles leap year February and weekday/weekend calendar projection", () => {
  const leapBounds = getWindowBounds("monthly", Date.parse("2028-02-15T12:00:00.000Z"));
  assert.equal(leapBounds.totalHours, 29 * 24);
  assert.equal(leapBounds.windowStart, "2028-02-01");

  const dailySeries = [];
  for (let i = 1; i <= 14; i++) {
    const day = `2026-12-${String(i).padStart(2, "0")}`;
    const isWe = [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay());
    dailySeries.push({ date: day, r2ClassB: isWe ? 50_000 : 200_000 });
  }
  const r2 = forecastQuota({
    id: "r2_class_b",
    service: "R2",
    resource: "Class B reads",
    window: "monthly",
    limit: 10_000_000,
    used: 2_200_000,
    now: "2026-12-15T12:00:00.000Z",
    lastHourUnits: 8000,
    lastHourWindowHours: 1,
    dailySeries,
  });
  assert.equal(r2.patternSource, "weekday-weekend");
  assert.equal(r2.severity, "ok");
  assert.ok(r2.projectedRemainingPct.p50 > 40);
});

test("Local history store isolates accounts, deduplicates rapid writes, compacts >7d samples, and skips sample data", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-usage-hist-"));
  const histFile = path.join(dir, "history.json");

  try {
    // Sample snapshots must never be persisted
    const ignored = recordSnapshot(histFile, {
      meta: { source: "sample", accountId: "000", fetchedAt: "2026-12-28T10:00:00.000Z", todayUtc: "2026-12-28", monthStart: "2026-12-01" },
      workers: { todayRequests: 10 },
    });
    assert.equal(ignored.length, 0);
    assert.equal(fs.existsSync(histFile), false);

    // Record for account A twice within 30s -> deduplicated to 1 sample
    const mkSnap = (accountId, ts, reqs) => ({
      meta: { source: "live-api", accountId, fetchedAt: ts, todayUtc: ts.slice(0, 10), monthStart: `${ts.slice(0, 7)}-01` },
      workers: { todayRequests: reqs },
      kv: { today: { read: 0, write: 0, delete: 0, list: 0 } },
      d1: { today: { rowsRead: 0, rowsWritten: 0 } },
      r2: { month: { classA: 0, classB: 0 } },
    });
    recordSnapshot(histFile, mkSnap("acct-A", "2026-12-28T10:00:00.000Z", 100));
    const afterDedup = recordSnapshot(histFile, mkSnap("acct-A", "2026-12-28T10:00:30.000Z", 120));
    assert.equal(afterDedup.length, 1);
    assert.equal(afterDedup[0].counters.workers_requests, 120);

    // Record for account B -> isolated from account A
    const acctB = recordSnapshot(histFile, mkSnap("acct-B", "2026-12-28T10:05:00.000Z", 999));
    assert.equal(acctB.length, 1);
    const loaded = loadHistory(histFile);
    assert.equal(getAccountSamples(loaded, "acct-A").length, 1);
    assert.equal(getAccountSamples(loaded, "acct-B").length, 1);

    // Pruning removes >90d samples and compacts >7d samples to 1 per UTC hour
    const nowMs = Date.parse("2026-12-28T12:00:00.000Z");
    const pruned = pruneSamples([
      { ts: "2026-08-01T10:00:00.000Z", day: "2026-08-01", month: "2026-08-01", counters: {} }, // >90d dropped
      { ts: "2026-12-10T10:15:00.000Z", day: "2026-12-10", month: "2026-12-01", counters: { kv_writes: 1 } }, // >7d same hour
      { ts: "2026-12-10T10:45:00.000Z", day: "2026-12-10", month: "2026-12-01", counters: { kv_writes: 2 } }, // >7d kept latest in hour
      { ts: "2026-12-28T10:15:00.000Z", day: "2026-12-28", month: "2026-12-01", counters: { kv_writes: 3 } }, // recent kept
      { ts: "2026-12-28T10:45:00.000Z", day: "2026-12-28", month: "2026-12-01", counters: { kv_writes: 4 } }, // recent kept
    ], nowMs);
    assert.equal(pruned.length, 3);
    assert.equal(pruned[0].counters.kv_writes, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildForecast integrates bundled sample snapshot and formatRunwayHours formats cleanly", () => {
  const sample = JSON.parse(fs.readFileSync(new URL("../lib/sample-usage.json", import.meta.url), "utf8"));
  const fc = buildForecast(sample, { samples: [] });
  assert.equal(Object.keys(fc.quotas).length, 12);
  assert.equal(fc.topBurnId, sample.forecast.topBurnId);
  assert.equal(quantile([10, 20, 30, 40], 0.5), 25);
  assert.equal(formatRunwayHours(0), "now");
  assert.match(formatRunwayHours(0.43), /26/);
  assert.match(formatRunwayHours(2.5), /2.*30/);
  assert.match(formatRunwayHours(50), /2.*2/);
});

test("refreshForecastFreshness suppresses stale alerts after UTC rollover and updates active countdowns", () => {
  const liveSnap = {
    meta: {
      source: "live-api",
      accountId: "acc-1",
      fetchedAt: "2026-12-27T01:00:00.000Z",
      todayUtc: "2026-12-27",
      monthStart: "2026-12-01",
    },
    workers: { todayRequests: 0 },
    kv: { today: { read: 0, write: 700, delete: 0, list: 0 } },
    d1: { today: { rowsRead: 0, rowsWritten: 0 } },
    r2: { month: { classA: 0, classB: 0 } },
    lastHour: { available: true, windowHours: 1, monthlyWindowHours: 1, kv_writes: 700 },
    dailySeries: [],
  };
  liveSnap.forecast = buildForecast(liveSnap, { samples: [] });
  assert.equal(liveSnap.forecast.quotas.kv_writes.severity, "critical");

  // 15 minutes later in the same UTC day: exhaustion countdown shrinks dynamically
  const laterSameDay = refreshForecastFreshness(liveSnap, { now: "2026-12-27T01:15:00.000Z" });
  assert.equal(laterSameDay.dailyRolledOver, false);
  assert.equal(laterSameDay.quotas.kv_writes.severity, "critical");
  assert.ok(
    laterSameDay.quotas.kv_writes.hoursToExhaustion < liveSnap.forecast.quotas.kv_writes.hoursToExhaustion,
    "countdown should shrink as time advances",
  );

  // Next UTC day after midnight rollover: yesterday's daily critical alert is suppressed
  const nextDay = refreshForecastFreshness(liveSnap, { now: "2026-12-28T00:30:00.000Z" });
  assert.equal(nextDay.dailyRolledOver, true);
  assert.equal(nextDay.stale, true);
  assert.equal(nextDay.criticalCount, 0);
  assert.equal(nextDay.quotas.kv_writes.windowRolledOver, true);
  assert.equal(nextDay.quotas.kv_writes.burnRate, 0);
  assert.equal(nextDay.quotas.kv_writes.severity, "ok");
  assert.equal(nextDay.quotas.kv_writes.statusLabel, "Reset pending");
  assert.equal(nextDay.quotas.kv_writes.exhaustionAt, null);
  assert.notEqual(nextDay.topBurnId, "kv_writes", "rolled-over daily quota must not be selected as topBurnId");

  // Sample snapshots remain pinned to their demo clock
  const sample = JSON.parse(fs.readFileSync(new URL("../lib/sample-usage.json", import.meta.url), "utf8"));
  const pinned = refreshForecastFreshness(sample, { now: "2027-06-01T12:00:00.000Z" });
  assert.equal(pinned.dailyRolledOver, false);
  assert.equal(pinned.topBurnId, sample.forecast.topBurnId);
});

test("forecastQuota guards against invalid now strings and non-finite limits", () => {
  const res = forecastQuota({
    id: "kv_writes",
    service: "KV",
    resource: "Writes",
    window: "daily",
    limit: Infinity,
    used: 50,
    now: "not-a-valid-date",
  });
  assert.ok(Number.isFinite(res.usedPct) && res.usedPct > 0);
  assert.ok(Number.isFinite(res.burnRate));

  // Null prior-month pagesBuilds entries must not poison historical quantiles
  const pagesRes = forecastQuota({
    id: "pages_builds",
    service: "Pages",
    resource: "Monthly builds",
    window: "monthly",
    limit: 500,
    used: 40,
    now: "2026-12-06T12:00:00.000Z",
    dailySeries: [
      { date: "2026-11-28", pagesBuilds: null },
      { date: "2026-11-29", pagesBuilds: null },
      { date: "2026-11-30", pagesBuilds: null },
      { date: "2026-12-01", pagesBuilds: 10 },
      { date: "2026-12-02", pagesBuilds: 10 },
      { date: "2026-12-03", pagesBuilds: 10 },
      { date: "2026-12-04", pagesBuilds: 10 },
    ],
  });
  assert.equal(pagesRes.patternSampleDays, 4, "null prior-month entries excluded from sample count");
});

test("fetchLiveUsage isolates DO/AI last-hour errors, sets null pagesBuilds before monthStart, and scrubs account IDs", async () => {
  const realFetch = globalThis.fetch;
  const secretAid = "secret-acct-998877";
  try {
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.endsWith("/accounts")) return new Response(JSON.stringify({ success: true, result: [{ id: secretAid, name: "Test" }] }));
      if (u.includes("/zones?")) return new Response(JSON.stringify({ success: true, result: [] }));
      if (u.includes("/pages/projects")) return new Response(JSON.stringify({ success: true, result: [], result_info: { total_pages: 1 } }));
      if (u.endsWith("/graphql")) {
        const q = JSON.parse(opts.body).query;
        if (q.includes("doLastHour")) {
          return new Response(JSON.stringify({ errors: [{ message: `denied for ${secretAid}` }] }));
        }
        if (q.includes("aiToday")) {
          return new Response(JSON.stringify({ errors: [{ message: `ai failed for ${secretAid}` }] }));
        }
        return new Response(JSON.stringify({ data: { viewer: { accounts: [{}] } } }));
      }
      throw new Error("Unexpected URL: " + u);
    };

    const res = await fetchLiveUsage({ token: "fake" });
    assert.equal(res.durableObjects.available, true, "DO main query survives doLastHour failure");
    assert.equal("do_duration_gbs" in res.lastHour, false, "failed doLastHour omitted from lastHour");
    assert.equal(res.workersAi.available, false);
    assert.ok(!res.workersAi.error.includes(secretAid), "account ID scrubbed from Workers AI error");
    const preMonth = res.dailySeries.filter((r) => r.date < res.meta.monthStart);
    for (const row of preMonth) {
      assert.equal(row.pagesBuilds, null, "prior-month pagesBuilds must be null");
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
