// Pure, zero-dependency SRE burn-rate forecaster.
// Safe to import in both Node.js and browsers (ESM, no Node built-ins).

export const FLOW_QUOTAS = [
  { id: "workers_requests", service: "Workers & Pages", resource: "Invocations (shared pool)", window: "daily", limit: 100_000, unit: "req", dailyField: "workersRequests" },
  { id: "kv_writes", service: "KV", resource: "Writes, deletes, lists", window: "daily", limit: 1_000, unit: "ops", dailyField: "kvWrites" },
  { id: "kv_reads", service: "KV", resource: "Reads", window: "daily", limit: 100_000, unit: "ops", dailyField: "kvReads" },
  { id: "d1_rows_read", service: "D1", resource: "Rows read", window: "daily", limit: 5_000_000, unit: "rows", dailyField: "d1RowsRead" },
  { id: "d1_rows_written", service: "D1", resource: "Rows written", window: "daily", limit: 100_000, unit: "rows", dailyField: "d1RowsWritten" },
  { id: "do_duration_gbs", service: "Durable Objects", resource: "Duration", window: "daily", limit: 13_000, unit: "GB-s", dailyField: "doDurationGbS" },
  { id: "do_rows_read", service: "Durable Objects", resource: "SQLite rows read", window: "daily", limit: 5_000_000, unit: "rows", dailyField: "doRowsRead" },
  { id: "do_rows_written", service: "Durable Objects", resource: "SQLite rows written", window: "daily", limit: 100_000, unit: "rows", dailyField: "doRowsWritten" },
  { id: "workers_ai_neurons", service: "Workers AI", resource: "Neurons", window: "daily", limit: 10_000, unit: "neurons", dailyField: "aiNeurons" },
  { id: "r2_class_b", service: "R2", resource: "Class B reads", window: "monthly", limit: 10_000_000, unit: "ops", dailyField: "r2ClassB" },
  { id: "r2_class_a", service: "R2", resource: "Class A writes & lists", window: "monthly", limit: 1_000_000, unit: "ops", dailyField: "r2ClassA" },
  { id: "pages_builds", service: "Pages", resource: "Monthly builds", window: "monthly", limit: 500, unit: "builds", dailyField: "pagesBuilds" },
];

export const SEVERITY_RANK = {
  ok: 0,
  warning: 1,
  critical: 2,
  exhausted: 3,
};

const HOUR_MS = 3_600_000;
const MIN_ELAPSED_HOURS = 5 / 60; // 5-minute floor prevents division noise right after 00:00 UTC
const POLL_GAP_THRESHOLD_HOURS = 1.5;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

export function isWeekendUtc(isoDateOrDate) {
  const d = typeof isoDateOrDate === "string"
    ? new Date(`${isoDateOrDate.slice(0, 10)}T00:00:00Z`)
    : isoDateOrDate;
  const dow = d.getUTCDay();
  return dow === 0 || dow === 6;
}

export function getWindowBounds(windowType, nowMs) {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  if (windowType === "monthly") {
    const startMs = Date.UTC(y, m, 1, 0, 0, 0, 0);
    const endMs = Date.UTC(y, m + 1, 1, 0, 0, 0, 0);
    return {
      windowStart: new Date(startMs).toISOString().slice(0, 10),
      startMs,
      endMs,
      totalHours: (endMs - startMs) / HOUR_MS,
      elapsedHours: Math.max(0, (nowMs - startMs) / HOUR_MS),
      remainingHours: Math.max(0, (endMs - nowMs) / HOUR_MS),
    };
  }
  const startMs = Date.UTC(y, m, day, 0, 0, 0, 0);
  const endMs = Date.UTC(y, m, day + 1, 0, 0, 0, 0);
  return {
    windowStart: new Date(startMs).toISOString().slice(0, 10),
    startMs,
    endMs,
    totalHours: 24,
    elapsedHours: Math.max(0, (nowMs - startMs) / HOUR_MS),
    remainingHours: Math.max(0, (endMs - nowMs) / HOUR_MS),
  };
}

export function quantile(values, q) {
  const nums = (values || []).map(Number).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  if (nums.length === 1) return nums[0];
  const pos = clamp(q, 0, 1) * (nums.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return nums[lo];
  return nums[lo] + (nums[hi] - nums[lo]) * (pos - lo);
}

/**
 * Compute last-hour consumption rate from local timestamped odometer samples
 * with UTC rollover detection and missed-poll gap handling.
 */
export function computeOdometerRate({ samples, metricId, windowType, windowStart, nowMs, currentValue }) {
  const valid = (samples || [])
    .map((s) => ({
      tsMs: typeof s.ts === "number" ? s.ts : Date.parse(s.ts),
      windowKey: windowType === "monthly" ? s.month : s.day,
      value: s.counters?.[metricId],
    }))
    .filter((s) => Number.isFinite(s.tsMs) && Number.isFinite(s.value) && s.tsMs <= nowMs)
    .sort((a, b) => a.tsMs - b.tsMs);

  if (!valid.length) {
    return {
      available: false,
      unitsPerHour: null,
      gapHours: null,
      pollGap: false,
      rolloverDetected: false,
      source: "none",
    };
  }

  // Ensure current reading is represented as the latest odometer point
  const last = valid[valid.length - 1];
  const curValue = Number.isFinite(currentValue) ? currentValue : last.value;
  const sameWindow = valid.filter((s) => s.windowKey === windowStart && s.tsMs < nowMs - 60_000);
  const prevOtherWindow = valid.filter((s) => s.windowKey !== windowStart && s.tsMs < nowMs);
  const rolloverDetected = prevOtherWindow.length > 0 && sameWindow.length === 0;

  if (!sameWindow.length) {
    // First reading in a newly rolled-over window: measure from window start if recent
    const elapsedSinceStart = Math.max(0, (nowMs - Date.parse(`${windowStart}T00:00:00Z`)) / HOUR_MS);
    if (rolloverDetected && elapsedSinceStart > 0 && elapsedSinceStart <= POLL_GAP_THRESHOLD_HOURS) {
      const effHours = Math.max(elapsedSinceStart, MIN_ELAPSED_HOURS);
      return {
        available: true,
        unitsPerHour: Math.max(0, curValue) / effHours,
        gapHours: round2(elapsedSinceStart),
        pollGap: false,
        rolloverDetected: true,
        source: "window-rollover",
      };
    }
    return {
      available: false,
      unitsPerHour: null,
      gapHours: prevOtherWindow.length
        ? round2((nowMs - prevOtherWindow[prevOtherWindow.length - 1].tsMs) / HOUR_MS)
        : null,
      pollGap: prevOtherWindow.length
        ? (nowMs - prevOtherWindow[prevOtherWindow.length - 1].tsMs) / HOUR_MS > POLL_GAP_THRESHOLD_HOURS
        : false,
      rolloverDetected,
      source: rolloverDetected ? "rollover-gap" : "single-sample",
    };
  }

  // Prefer the non-decreasing reading closest to 1 hour ago within [15m, 90m].
  const targetMs = nowMs - HOUR_MS;
  const monotonic = sameWindow.filter((s) => s.value <= curValue);
  const candidates = monotonic.length ? monotonic : [];
  if (!candidates.length) {
    // Counter dropped mid-window (e.g. analytics revision/reset): do not emit negative rate
    return {
      available: false,
      unitsPerHour: null,
      gapHours: round2((nowMs - sameWindow[sameWindow.length - 1].tsMs) / HOUR_MS),
      pollGap: false,
      rolloverDetected: true,
      source: "counter-reset",
    };
  }

  const inHourBand = candidates.filter((s) => {
    const dtH = (nowMs - s.tsMs) / HOUR_MS;
    return dtH >= 0.25 && dtH <= POLL_GAP_THRESHOLD_HOURS;
  });

  let baseline;
  if (inHourBand.length) {
    baseline = inHourBand.reduce((best, s) =>
      Math.abs(s.tsMs - targetMs) < Math.abs(best.tsMs - targetMs) ? s : best,
    );
  } else {
    // Missed poll gap (> 1.5h) or very frequent polls (< 15m): pick closest prior monotonic sample
    const olderThan15m = candidates.filter((s) => (nowMs - s.tsMs) / HOUR_MS >= 0.25);
    baseline = olderThan15m.length ? olderThan15m[olderThan15m.length - 1] : candidates[candidates.length - 1];
  }

  const elapsedHours = (nowMs - baseline.tsMs) / HOUR_MS;
  const effHours = Math.max(elapsedHours, MIN_ELAPSED_HOURS);
  const delta = Math.max(0, curValue - baseline.value);
  const pollGap = elapsedHours > POLL_GAP_THRESHOLD_HOURS;

  return {
    available: true,
    unitsPerHour: delta / effHours,
    gapHours: round2(elapsedHours),
    pollGap,
    rolloverDetected: false,
    source: pollGap ? "local-odometer-gap" : "local-odometer",
  };
}

/**
 * Extract completed historical day totals (strictly before todayUtc) split by weekday/weekend,
 * plus optional intra-day remaining-consumption observations from local history.
 */
function buildHistoricalProfile({ metricId, windowType, todayUtc, nowMs, dailySeries, samples }) {
  const dayTotals = new Map();

  // 1. Completed days from 30-day GraphQL dailySeries (if available)
  const spec = FLOW_QUOTAS.find((q) => q.id === metricId);
  if (spec?.dailyField && Array.isArray(dailySeries)) {
    for (const row of dailySeries) {
      if (!row?.date || row.date >= todayUtc) continue;
      const val = row[spec.dailyField];
      if (Number.isFinite(val)) {
        dayTotals.set(row.date, Math.max(dayTotals.get(row.date) ?? 0, val));
      }
    }
  }

  // 2. Completed days + intra-day hour curves from local odometer history (daily quotas)
  const byDay = new Map();
  if (Array.isArray(samples)) {
    for (const s of samples) {
      const val = s?.counters?.[metricId];
      if (!s?.day || s.day >= todayUtc || !Number.isFinite(val)) continue;
      const tsMs = typeof s.ts === "number" ? s.ts : Date.parse(s.ts);
      if (!Number.isFinite(tsMs)) continue;
      if (!byDay.has(s.day)) byDay.set(s.day, []);
      byDay.get(s.day).push({ tsMs, value: val });
    }
  }

  if (windowType === "daily") {
    for (const [day, list] of byDay.entries()) {
      const maxVal = list.reduce((m, x) => Math.max(m, x.value), 0);
      // Only trust local max as a completed day total if GraphQL didn't already supply one
      // and at least one reading was taken in the final quarter of the UTC day (>= 18:00Z).
      const hasLateSample = list.some((x) => new Date(x.tsMs).getUTCHours() >= 18);
      if (dayTotals.has(day)) {
        dayTotals.set(day, Math.max(dayTotals.get(day), maxVal));
      } else if (hasLateSample) {
        dayTotals.set(day, maxVal);
      }
    }
  }

  const weekdayTotals = [];
  const weekendTotals = [];
  for (const [day, total] of dayTotals.entries()) {
    if (isWeekendUtc(day)) weekendTotals.push(total);
    else weekdayTotals.push(total);
  }

  // Empirical intra-day remaining consumption from current UTC hour -> end of day (daily quotas)
  const curHour = new Date(nowMs).getUTCHours() + new Date(nowMs).getUTCMinutes() / 60;
  const intraDayWeekday = [];
  const intraDayWeekend = [];
  if (windowType === "daily") {
    for (const [day, list] of byDay.entries()) {
      const fullDayTotal = dayTotals.get(day);
      if (!Number.isFinite(fullDayTotal)) continue;
      const dayStartMs = Date.parse(`${day}T00:00:00Z`);
      let closest = null;
      let bestDiff = Infinity;
      for (const pt of list) {
        const ptHour = (pt.tsMs - dayStartMs) / HOUR_MS;
        const diff = Math.abs(ptHour - curHour);
        if (diff <= 1.25 && diff < bestDiff) {
          bestDiff = diff;
          closest = pt;
        }
      }
      if (closest) {
        const rem = Math.max(0, fullDayTotal - closest.value);
        if (isWeekendUtc(day)) intraDayWeekend.push(rem);
        else intraDayWeekday.push(rem);
      }
    }
  }

  return {
    weekdayTotals,
    weekendTotals,
    allTotals: [...weekdayTotals, ...weekendTotals],
    intraDayWeekday,
    intraDayWeekend,
  };
}

function countRemainingMonthDayTypes(nowMs, endMs) {
  const cur = new Date(nowMs);
  const endDayStart = endMs;
  const tomorrowMs = Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth(), cur.getUTCDate() + 1, 0, 0, 0, 0);
  const remHoursToday = Math.max(0, (Math.min(tomorrowMs, endDayStart) - nowMs) / HOUR_MS);
  const todayIsWeekend = isWeekendUtc(cur);

  let remWeekdays = 0;
  let remWeekends = 0;
  for (let ms = tomorrowMs; ms < endDayStart; ms += 24 * HOUR_MS) {
    if (isWeekendUtc(new Date(ms))) remWeekends += 1;
    else remWeekdays += 1;
  }
  return { remHoursToday, todayIsWeekend, remWeekdays, remWeekends };
}

/**
 * Forecast burn rate, urgency, exhaustion time, and p10/p50/p90 remaining quota
 * for a single resettable quota.
 */
export function forecastQuota({
  id,
  service,
  resource,
  window: windowType,
  limit,
  unit = "units",
  used = 0,
  now = new Date(),
  lastHourUnits = null,
  lastHourWindowHours = null,
  samples = [],
  dailySeries = [],
}) {
  const parsedNow = typeof now === "number" ? now : now instanceof Date ? now.getTime() : Date.parse(now);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const bounds = getWindowBounds(windowType, nowMs);
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const dayType = isWeekendUtc(todayUtc) ? "weekend" : "weekday";

  const numericLimit = Number(limit);
  const safeLimit = Number.isFinite(numericLimit) && numericLimit > 0 ? numericLimit : 1;
  const safeUsed = Math.max(0, Number(used) || 0);
  const usedFraction = safeUsed / safeLimit;
  const usedPct = round1(usedFraction * 100);
  const remainingNow = Math.max(0, safeLimit - safeUsed);

  const nominalRate = safeLimit / bounds.totalHours; // units/hr for 1.0x burn
  const effElapsedHours = Math.max(bounds.elapsedHours, MIN_ELAPSED_HOURS);
  const windowAvgRate = safeUsed / effElapsedHours;
  const windowBurnRate = nominalRate > 0 ? windowAvgRate / nominalRate : 0;

  // 1. Last-hour burn rate with poll-gap handling
  const odometer = computeOdometerRate({
    samples,
    metricId: id,
    windowType,
    windowStart: bounds.windowStart,
    nowMs,
    currentValue: safeUsed,
  });

  let lastHourUnitsPerHr;
  let rateSource;
  let gapHours = odometer.gapHours;
  let pollGap = odometer.pollGap;
  const rolloverDetected = odometer.rolloverDetected;

  if (Number.isFinite(lastHourUnits) && lastHourUnits >= 0) {
    const apiHours = Number.isFinite(lastHourWindowHours) && lastHourWindowHours > 0
      ? Math.max(lastHourWindowHours, MIN_ELAPSED_HOURS)
      : Math.max(Math.min(1, bounds.elapsedHours), MIN_ELAPSED_HOURS);
    lastHourUnitsPerHr = lastHourUnits / apiHours;
    rateSource = "api-1h";
  } else if (odometer.available && Number.isFinite(odometer.unitsPerHour)) {
    lastHourUnitsPerHr = odometer.unitsPerHour;
    rateSource = odometer.source;
  } else {
    lastHourUnitsPerHr = windowAvgRate;
    rateSource = "window-avg";
  }

  const lastHourPctPerHr = (lastHourUnitsPerHr / safeLimit) * 100;
  const burnRate1h = nominalRate > 0 ? lastHourUnitsPerHr / nominalRate : 0;

  // Blended live pace: responsive to recent spikes, stabilized by window-to-date pace
  const hasFreshRecentRate = rateSource === "api-1h" || rateSource === "local-odometer" || rateSource === "window-rollover";
  const paceRate = hasFreshRecentRate
    ? 0.65 * lastHourUnitsPerHr + 0.35 * windowAvgRate
    : 0.45 * lastHourUnitsPerHr + 0.55 * windowAvgRate;
  const effectiveBurnRate = nominalRate > 0
    ? Math.max(windowBurnRate, hasFreshRecentRate ? (0.7 * burnRate1h + 0.3 * windowBurnRate) : windowBurnRate)
    : 0;

  // 2. Historical weekday vs. weekend empirical distribution
  const hist = buildHistoricalProfile({
    metricId: id,
    windowType,
    todayUtc,
    nowMs,
    dailySeries,
    samples,
  });

  const liveRem = paceRate * bounds.remainingHours;
  let histRemQ10 = null;
  let histRemQ50 = null;
  let histRemQ90 = null;
  let patternSource = "cold-start";
  let patternSampleDays = 0;

  if (windowType === "daily") {
    const intraCohort = dayType === "weekend" ? hist.intraDayWeekend : hist.intraDayWeekday;
    const dayCohort = dayType === "weekend" ? hist.weekendTotals : hist.weekdayTotals;
    if (intraCohort.length >= 3) {
      histRemQ10 = quantile(intraCohort, 0.10);
      histRemQ50 = quantile(intraCohort, 0.50);
      histRemQ90 = quantile(intraCohort, 0.90);
      patternSource = `${dayType}-hourly`;
      patternSampleDays = intraCohort.length;
    } else if (dayCohort.length >= 3) {
      const remFrac = bounds.remainingHours / 24;
      histRemQ10 = quantile(dayCohort, 0.10) * remFrac;
      histRemQ50 = quantile(dayCohort, 0.50) * remFrac;
      histRemQ90 = quantile(dayCohort, 0.90) * remFrac;
      patternSource = dayType;
      patternSampleDays = dayCohort.length;
    } else if (hist.allTotals.length >= 3) {
      const remFrac = bounds.remainingHours / 24;
      histRemQ10 = quantile(hist.allTotals, 0.10) * remFrac;
      histRemQ50 = quantile(hist.allTotals, 0.50) * remFrac;
      histRemQ90 = quantile(hist.allTotals, 0.90) * remFrac;
      patternSource = "all-days";
      patternSampleDays = hist.allTotals.length;
    }
  } else {
    // Monthly window: sum remaining weekday + weekend days in the calendar month
    const { remHoursToday, todayIsWeekend, remWeekdays, remWeekends } = countRemainingMonthDayTypes(nowMs, bounds.endMs);
    const hasSplit = hist.weekdayTotals.length >= 3 && hist.weekendTotals.length >= 3;
    const wk = hasSplit ? hist.weekdayTotals : hist.allTotals;
    const we = hasSplit ? hist.weekendTotals : hist.allTotals;
    if (wk.length >= 3 && we.length >= 3) {
      const todayFrac = remHoursToday / 24;
      const calcRem = (q) => {
        const wkQ = quantile(wk, q);
        const weQ = quantile(we, q);
        return wkQ * remWeekdays + weQ * remWeekends + (todayIsWeekend ? weQ : wkQ) * todayFrac;
      };
      histRemQ10 = calcRem(0.10);
      histRemQ50 = calcRem(0.50);
      histRemQ90 = calcRem(0.90);
      patternSource = hasSplit ? "weekday-weekend" : "all-days";
      patternSampleDays = hist.allTotals.length;
    }
  }

  // 3. Projected additional consumption (10th / 50th / 90th) -> remaining quota (p90 / p50 / p10)
  let addLow;
  let addMed;
  let addHigh;

  if (histRemQ50 !== null) {
    // Anchor to live consumption when current pace exceeds historical median so sudden spikes are never masked
    addMed = liveRem > histRemQ50
      ? 0.65 * liveRem + 0.35 * histRemQ50
      : 0.45 * liveRem + 0.55 * histRemQ50;
    addLow = Math.max(0, Math.min(addMed, 0.55 * histRemQ10 + 0.45 * liveRem * 0.75));
    addHigh = Math.max(addMed, histRemQ90, liveRem * 1.25);
  } else {
    const lowRate = Math.min(windowAvgRate, lastHourUnitsPerHr) * 0.75;
    const highRate = Math.max(windowAvgRate, lastHourUnitsPerHr) * 1.35;
    addMed = liveRem;
    addLow = Math.min(addMed, lowRate * bounds.remainingHours);
    addHigh = Math.max(addMed, highRate * bounds.remainingHours);
  }

  // Remaining quota: p10 = pessimistic (from addHigh), p50 = median (from addMed), p90 = optimistic (from addLow)
  const remUnitsP10 = Math.max(0, safeLimit - safeUsed - addHigh);
  const remUnitsP50 = Math.max(0, safeLimit - safeUsed - addMed);
  const remUnitsP90 = Math.max(0, safeLimit - safeUsed - addLow);

  const projectedRemainingUnits = {
    p10: round2(remUnitsP10),
    p50: round2(remUnitsP50),
    p90: round2(remUnitsP90),
  };
  const projectedRemainingPct = {
    p10: round1((remUnitsP10 / safeLimit) * 100),
    p50: round1((remUnitsP50 / safeLimit) * 100),
    p90: round1((remUnitsP90 / safeLimit) * 100),
  };

  // 4. Estimated exhaustion time
  let exhausted = safeUsed >= safeLimit;
  let willExhaustEarly = exhausted;
  let hoursToExhaustion = exhausted ? 0 : null;
  let exhaustionAt = exhausted ? new Date(nowMs).toISOString() : null;
  let exhaustionDriver = exhausted ? "exhausted" : null;

  if (!exhausted && bounds.remainingHours > 0) {
    const currentRunwayRate = hasFreshRecentRate ? Math.max(paceRate, lastHourUnitsPerHr * 0.85) : paceRate;
    const liveRunwayHours = currentRunwayRate > 0 ? remainingNow / currentRunwayRate : Infinity;
    const histRate = histRemQ50 !== null && bounds.remainingHours > 0 ? histRemQ50 / bounds.remainingHours : 0;
    const histRunwayHours = histRate > 0 ? remainingNow / histRate : Infinity;

    if (liveRunwayHours < bounds.remainingHours) {
      willExhaustEarly = true;
      hoursToExhaustion = round2(liveRunwayHours);
      exhaustionAt = new Date(nowMs + liveRunwayHours * HOUR_MS).toISOString();
      exhaustionDriver = "current-pace";
    } else if (projectedRemainingPct.p50 <= 0 && histRunwayHours < bounds.remainingHours) {
      willExhaustEarly = true;
      hoursToExhaustion = round2(histRunwayHours);
      exhaustionAt = new Date(nowMs + histRunwayHours * HOUR_MS).toISOString();
      exhaustionDriver = "historical-pace";
    }
  }

  // 5. SRE multi-window severity & urgency score
  // Early-window cold-start damping: require meaningful consumed share before firing high-severity alerts
  const minBudgetConsumed = usedFraction >= 0.05 || (usedFraction >= 0.02 && effectiveBurnRate >= 14.4);
  const shortRunwayLimit = windowType === "daily"
    ? Math.min(2, bounds.remainingHours * 0.5)
    : Math.min(48, bounds.remainingHours * 0.25);

  let severity = "ok";
  let statusLabel = "On track";

  if (exhausted) {
    severity = "exhausted";
    statusLabel = "Exhausted";
  } else if (safeUsed > 0 && minBudgetConsumed) {
    const isCritical =
      (willExhaustEarly && effectiveBurnRate >= 6) ||
      (willExhaustEarly && hoursToExhaustion !== null && hoursToExhaustion <= shortRunwayLimit) ||
      (willExhaustEarly && projectedRemainingPct.p50 <= 0 && effectiveBurnRate >= 3);

    const isWarning =
      (willExhaustEarly && effectiveBurnRate >= 1.25) ||
      (projectedRemainingPct.p10 <= 0 && usedFraction >= 0.10 && effectiveBurnRate >= 1.0) ||
      (usedFraction >= 0.85 && effectiveBurnRate >= 1.0);

    if (isCritical) {
      severity = "critical";
      statusLabel = "Critical";
    } else if (isWarning) {
      severity = "warning";
      statusLabel = "Watch";
    }
  }

  let urgencyScore;
  if (exhausted) {
    urgencyScore = round1(100 + Math.min(20, (usedFraction - 1) * 10));
  } else if (severity === "critical") {
    const runwayPressure = hoursToExhaustion !== null
      ? clamp(1 - hoursToExhaustion / bounds.totalHours, 0, 1)
      : 0.7;
    const burnBonus = clamp(Math.log2(Math.max(1, effectiveBurnRate)) / 4, 0, 1);
    urgencyScore = round1(80 + 19 * (0.6 * runwayPressure + 0.4 * burnBonus));
  } else if (severity === "warning") {
    const runwayPressure = hoursToExhaustion !== null
      ? clamp(1 - hoursToExhaustion / bounds.totalHours, 0, 1)
      : clamp(1 - projectedRemainingPct.p10 / 100, 0, 1);
    const burnBonus = clamp(Math.log2(Math.max(1, effectiveBurnRate)) / 4, 0, 1);
    urgencyScore = round1(50 + 28 * (0.5 * runwayPressure + 0.5 * burnBonus));
  } else {
    const projectedUsedPct = clamp(100 - projectedRemainingPct.p50, 0, 100);
    urgencyScore = round1(safeUsed === 0 ? 0 : 0.48 * projectedUsedPct);
  }

  return {
    id,
    service,
    resource,
    window: windowType,
    windowStart: bounds.windowStart,
    windowTotalHours: bounds.totalHours,
    elapsedHours: round2(bounds.elapsedHours),
    remainingHours: round2(bounds.remainingHours),
    dayType,
    unit,
    used: round2(safeUsed),
    limit: safeLimit,
    usedPct,
    burnRate: round2(effectiveBurnRate),
    windowBurnRate: round2(windowBurnRate),
    burnRate1h: round2(burnRate1h),
    lastHourUnitsPerHr: round2(lastHourUnitsPerHr),
    lastHourPctPerHr: round2(lastHourPctPerHr),
    rateSource,
    pollGap,
    gapHours,
    rolloverDetected,
    patternSource,
    patternSampleDays,
    projectedRemainingUnits,
    projectedRemainingPct,
    exhausted,
    willExhaustEarly,
    hoursToExhaustion,
    exhaustionAt,
    exhaustionDriver,
    severity,
    statusLabel,
    urgencyScore,
  };
}

/**
 * Extract current counter snapshot from a Cloudflare usage payload for history storage.
 */
export function extractCounters(data) {
  if (!data) return {};
  const kvWrites = (data.kv?.today?.write || 0) + (data.kv?.today?.delete || 0) + (data.kv?.today?.list || 0);
  const out = {
    workers_requests: Number(data.workers?.todayRequests || 0),
    kv_writes: Number(kvWrites || 0),
    kv_reads: Number(data.kv?.today?.read || 0),
    d1_rows_read: Number(data.d1?.today?.rowsRead || 0),
    d1_rows_written: Number(data.d1?.today?.rowsWritten || 0),
    r2_class_b: Number(data.r2?.month?.classB || 0),
    r2_class_a: Number(data.r2?.month?.classA || 0),
  };
  if (data.durableObjects?.available) {
    out.do_duration_gbs = Number(data.durableObjects.today?.durationGbS || 0);
    out.do_rows_read = Number(data.durableObjects.today?.rowsRead || 0);
    out.do_rows_written = Number(data.durableObjects.today?.rowsWritten || 0);
  }
  if (data.workersAi?.available) {
    out.workers_ai_neurons = Number(data.workersAi.today?.neurons || 0);
  }
  if (data.pagesBuilds?.available) {
    out.pages_builds = Number(data.pagesBuilds.monthBuilds || 0);
  }
  return out;
}

/**
 * Compute full burn-rate forecast across all available resettable quotas in a usage snapshot.
 */
export function buildForecast(data, { samples = [], now } = {}) {
  const evalNow = now || data?.meta?.fetchedAt || new Date().toISOString();
  const counters = extractCounters(data);
  const lastHour = data?.lastHour || {};
  const lastHourWindowHours = Number.isFinite(lastHour.windowHours) ? lastHour.windowHours : null;
  const dailySeries = Array.isArray(data?.dailySeries) ? data.dailySeries : [];

  const quotas = {};
  const alerts = [];

  for (const spec of FLOW_QUOTAS) {
    if (!(spec.id in counters)) continue;
    const item = forecastQuota({
      ...spec,
      used: counters[spec.id],
      now: evalNow,
      lastHourUnits: Number.isFinite(lastHour[spec.id]) ? lastHour[spec.id] : null,
      lastHourWindowHours: spec.window === "daily" ? lastHourWindowHours : (lastHour.monthlyWindowHours ?? 1),
      samples,
      dailySeries,
    });
    quotas[spec.id] = item;
    if (SEVERITY_RANK[item.severity] >= SEVERITY_RANK.warning) {
      alerts.push(item);
    }
  }

  alerts.sort((a, b) => b.urgencyScore - a.urgencyScore || b.burnRate - a.burnRate);

  const allItems = Object.values(quotas);
  const topBurn = allItems.reduce((best, item) => {
    if (!best) return item;
    return item.urgencyScore > best.urgencyScore || (item.urgencyScore === best.urgencyScore && item.burnRate > best.burnRate)
      ? item
      : best;
  }, null);

  const maxSeverity = allItems.reduce(
    (best, item) => (SEVERITY_RANK[item.severity] > SEVERITY_RANK[best] ? item.severity : best),
    "ok",
  );

  const pollGapDetected = allItems.some((q) => q.pollGap);
  const maxGapHours = allItems.reduce((m, q) => (q.gapHours && q.gapHours > m ? q.gapHours : m), 0);
  const patternSummary = allItems.find((q) => q.patternSampleDays > 0) || null;

  return {
    generatedAt: typeof evalNow === "string" ? evalNow : new Date(evalNow).toISOString(),
    dayType: isWeekendUtc(typeof evalNow === "string" ? evalNow : new Date(evalNow)) ? "weekend" : "weekday",
    historySamples: samples.length,
    patternSource: patternSummary ? patternSummary.patternSource : "cold-start",
    patternSampleDays: patternSummary ? patternSummary.patternSampleDays : 0,
    pollGapDetected,
    maxGapHours: maxGapHours ? round2(maxGapHours) : null,
    stale: false,
    snapshotAgeHours: 0,
    dailyRolledOver: false,
    monthlyRolledOver: false,
    maxSeverity,
    criticalCount: alerts.filter((a) => a.severity === "critical" || a.severity === "exhausted").length,
    warningCount: alerts.filter((a) => a.severity === "warning").length,
    topBurnId: topBurn?.id || null,
    quotas,
  };
}

/**
 * Re-evaluate staleness, UTC window rollovers, and remaining exhaustion countdown
 * for a cached live snapshot served later (leaves bundled sample snapshots pinned).
 */
export function refreshForecastFreshness(data, { samples = [], now = Date.now() } = {}) {
  const base = data?.forecast?.quotas ? data.forecast : buildForecast(data, { samples });
  if (!data || data?.meta?.source === "sample") {
    return base;
  }

  const parsedNow = typeof now === "number" ? now : now instanceof Date ? now.getTime() : Date.parse(now);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const fetchedMs = Date.parse(data?.meta?.fetchedAt || base.generatedAt);
  const ageHours = Number.isFinite(fetchedMs) ? Math.max(0, (nowMs - fetchedMs) / HOUR_MS) : 0;

  const currentUtcDay = new Date(nowMs).toISOString().slice(0, 10);
  const currentUtcMonth = `${currentUtcDay.slice(0, 7)}-01`;
  const dailyRolledOver = Boolean(data?.meta?.todayUtc && data.meta.todayUtc !== currentUtcDay);
  const monthlyRolledOver = Boolean(data?.meta?.monthStart && data.meta.monthStart !== currentUtcMonth);
  const isStale = ageHours > POLL_GAP_THRESHOLD_HOURS;

  const nextQuotas = {};
  for (const [id, q] of Object.entries(base.quotas || {})) {
    const rolled = (q.window === "daily" && dailyRolledOver) || (q.window === "monthly" && monthlyRolledOver);
    if (rolled) {
      nextQuotas[id] = {
        ...q,
        stale: true,
        windowRolledOver: true,
        burnRate: 0,
        severity: "ok",
        statusLabel: "Reset pending",
        willExhaustEarly: false,
        exhausted: false,
        hoursToExhaustion: null,
        exhaustionAt: null,
        urgencyScore: 0,
      };
      continue;
    }

    let hoursToExhaustion = q.hoursToExhaustion;
    if (q.willExhaustEarly && q.exhaustionAt && !q.exhausted) {
      const exhMs = Date.parse(q.exhaustionAt);
      if (Number.isFinite(exhMs)) {
        hoursToExhaustion = round2(Math.max(0, (exhMs - nowMs) / HOUR_MS));
      }
    }

    nextQuotas[id] = {
      ...q,
      stale: isStale,
      windowRolledOver: false,
      hoursToExhaustion,
    };
  }

  const allItems = Object.values(nextQuotas);
  const activeItems = allItems.filter((q) => !q.windowRolledOver);
  const alerts = activeItems.filter((q) => SEVERITY_RANK[q.severity] >= SEVERITY_RANK.warning);
  const topBurn = activeItems.reduce((best, item) => {
    if (!best) return item;
    return item.urgencyScore > best.urgencyScore || (item.urgencyScore === best.urgencyScore && item.burnRate > best.burnRate)
      ? item
      : best;
  }, null);
  const maxSeverity = activeItems.reduce(
    (best, item) => (SEVERITY_RANK[item.severity] > SEVERITY_RANK[best] ? item.severity : best),
    "ok",
  );

  return {
    ...base,
    evaluatedAt: new Date(nowMs).toISOString(),
    stale: isStale || dailyRolledOver || monthlyRolledOver,
    snapshotAgeHours: round2(ageHours),
    dailyRolledOver,
    monthlyRolledOver,
    maxSeverity,
    criticalCount: alerts.filter((a) => a.severity === "critical" || a.severity === "exhausted").length,
    warningCount: alerts.filter((a) => a.severity === "warning").length,
    topBurnId: topBurn?.id || null,
    quotas: nextQuotas,
  };
}

/**
 * Format hours as a concise human-readable duration using Intl.DurationFormat when available,
 * with a compact manual fallback for older runtimes.
 */
export function formatRunwayHours(hours) {
  if (!Number.isFinite(hours) || hours < 0) return "-";
  if (hours === 0) return "now";
  const totalMinutes = Math.max(1, Math.round(hours * 60));
  const days = Math.floor(totalMinutes / 1440);
  const remAfterDays = totalMinutes % 1440;
  const hrs = Math.floor(remAfterDays / 60);
  const mins = remAfterDays % 60;

  const duration = days > 0
    ? (hrs > 0 ? { days, hours: hrs } : { days })
    : hrs > 0
      ? (mins > 0 ? { hours: hrs, minutes: mins } : { hours: hrs })
      : { minutes: mins };

  if (typeof Intl !== "undefined" && typeof Intl.DurationFormat === "function") {
    try {
      return new Intl.DurationFormat("en", { style: "narrow" }).format(duration);
    } catch {
      // fall through to manual formatting
    }
  }
  if (days > 0) return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
  if (hrs > 0) return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  return `${mins}m`;
}
