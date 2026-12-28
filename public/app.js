import { buildForecast, formatRunwayHours, SEVERITY_RANK } from "/lib/burn-rate.mjs";

const LIMITS = {
  workersDailyReq: 100_000,
  workersCpuMs: 10,
  kvDailyReads: 100_000,
  kvDailyWrites: 1_000,
  kvStorageBytes: 1_000_000_000,
  d1DailyRowsRead: 5_000_000,
  d1DailyRowsWritten: 100_000,
  d1StorageBytes: 5_000_000_000,
  d1DbMaxBytes: 500_000_000,
  r2MonthlyClassA: 1_000_000,
  r2MonthlyClassB: 10_000_000,
  r2StorageBytes: 10_000_000_000,
  doDailyDurationGbS: 13_000,
  doDailyRowsRead: 5_000_000,
  doDailyRowsWritten: 100_000,
  doStorageBytes: 5_000_000_000,
  workersAiDailyNeurons: 10_000,
  pagesMonthlyBuilds: 500,
};

const VIEW_TITLES = {
  overview: "Overview",
  services: "Services",
  domains: "Domains",
  "stay-free": "Stay free",
};

const CHART_METRICS = [
  { id: "zoneRequests", label: "Zone traffic", unit: "requests" },
  { id: "r2ClassB", label: "R2 reads", unit: "Class B ops" },
  { id: "workersRequests", label: "Workers & Pages", unit: "requests" },
  { id: "kvWrites", label: "KV writes", unit: "writes" },
  { id: "doDurationGbS", label: "DO duration", unit: "GB-s", decimal: true },
  { id: "aiNeurons", label: "Workers AI", unit: "neurons", decimal: true },
];

let state = {
  data: null,
  view: "overview",
  metric: "zoneRequests",
  expandedQuota: null,
};

const fmtInt = (n) => new Intl.NumberFormat("en-US").format(Math.round(n || 0));

function fmtNum(n) {
  const val = Number(n) || 0;
  if (val === 0) return "0";
  if (Math.abs(val) >= 1_000 || Number.isInteger(val)) return fmtInt(val);
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(val);
}

const fmtGbS = (n) => `${fmtNum(n)} GB-s`;

function fmtCompactInt(n) {
  const val = Number(n) || 0;
  if (val >= 1_000_000) {
    const m = val / 1_000_000;
    return `${m >= 10 || Number.isInteger(m) ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (val >= 100_000) {
    const k = val / 1_000;
    return `${Math.round(k)}K`;
  }
  return fmtInt(val);
}

function fmtCompactUsage(usedLabel, limitLabel, used, limit) {
  if (limit >= 1_000_000 && !/[a-z]/i.test(usedLabel)) {
    return `${fmtCompactInt(used)} / ${limitLabel}`;
  }
  return `${usedLabel} / ${limitLabel}`;
}

function fmtUtcClock(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

function fmtPctWhole(pct) {
  const val = Number(pct) || 0;
  if (val === 0) return "0%";
  if (val < 1) return "<1%";
  return `${Math.round(val)}%`;
}

function fmtMetricVal(n, metric) {
  return metric?.decimal ? fmtNum(n) : fmtInt(n);
}

function fmtTick(n) {
  if (n === 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  if (!Number.isInteger(n) && n < 10) return Number(n.toFixed(2)).toString();
  return fmtInt(n);
}

function getDurableObjects(data) {
  if (data?.durableObjects) return data.durableObjects;
  return {
    available: false,
    error: "Refresh to fetch Durable Objects analytics.",
    today: { durationGbS: 0, activeTimeMs: 0, rowsRead: 0, rowsWritten: 0, requests: 0, errors: 0, maxWebsockets: 0 },
    month: { durationGbS: 0, activeTimeMs: 0, rowsRead: 0, rowsWritten: 0, requests: 0, errors: 0, maxWebsockets: 0 },
    peakDurationDay: { date: "-", durationGbS: 0 },
    peakReadDay: { date: "-", rowsRead: 0 },
    namespaces: [],
    totalBytes: 0,
  };
}

function getWorkersAi(data) {
  if (data?.workersAi) return data.workersAi;
  return {
    available: false,
    error: "Refresh to fetch Workers AI analytics.",
    today: { neurons: 0, requests: 0, inputTokens: 0, outputTokens: 0 },
    month: { neurons: 0, requests: 0, inputTokens: 0, outputTokens: 0 },
    peakDay: { date: "-", neurons: 0 },
    models: [],
  };
}

function getPagesBuilds(data) {
  if (data?.pagesBuilds) return data.pagesBuilds;
  return {
    available: false,
    reason: "missing-data",
    error: "Refresh to fetch Cloudflare Pages monthly builds.",
    monthBuilds: 0,
    monthDirectUploads: 0,
    monthSkipped: 0,
    monthDeployments: 0,
    truncated: false,
    projects: [],
  };
}

function fmtBytes(bytes) {
  if (!bytes) return "0 B";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

function fmtPct(used, limit) {
  const pct = (used / limit) * 100;
  if (pct === 0) return "0%";
  if (pct < 0.1) return "<0.1%";
  if (pct < 10) return `${pct.toFixed(1)}%`;
  return `${pct.toFixed(0)}%`;
}

function fmtDateShort(isoDate) {
  if (!isoDate || isoDate === "-") return "-";
  const d = new Date(`${isoDate}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function fmtMonthLabel(isoDate) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

function fmtBurnRate(rate) {
  const val = Number(rate) || 0;
  if (val === 0) return "0x";
  if (val < 0.1) return "<0.1x";
  if (val < 10) return `${val.toFixed(1)}x`;
  return `${Math.round(val)}x`;
}

function fmtPctHr(pctPerHr) {
  const val = Number(pctPerHr) || 0;
  if (val === 0) return "0%/hr";
  if (val < 0.1) return "<0.1%/hr";
  if (val < 10) return `${val.toFixed(1)}%/hr`;
  return `${Math.round(val)}%/hr`;
}

function fmtSynced(data) {
  const meta = data?.meta;
  const base = meta?.source === "sample"
    ? "Sample snapshot"
    : `Synced ${new Date(meta?.fetchedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  if (data?.poller?.enabled) {
    return `${base} · Poll ${data.poller.intervalMinutes}m`;
  }
  return base;
}

function getForecast(data) {
  if (data?.forecast?.quotas) return data.forecast;
  return buildForecast(data, { samples: [] });
}

function statusForQuota(q) {
  if (q.forecast) {
    if (q.forecast.windowRolledOver) return { label: "Reset pending", cls: "ok" };
    const sev = q.forecast.severity;
    if (sev === "exhausted") return { label: "Exhausted", cls: "high" };
    if (sev === "critical") return { label: "Critical", cls: "high" };
    if (sev === "warning") return { label: "Watch", cls: "accent" };
    return { label: "On track", cls: "ok" };
  }
  return statusForPct(q.pct);
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function shortId(id) {
  if (!id || id.length <= 14) return id || "-";
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusForPct(pct) {
  if (pct >= 80) return { label: "Tight", cls: "high" };
  if (pct >= 50) return { label: "Watch", cls: "accent" };
  return { label: "Headroom", cls: "ok" };
}

function buildQuotas(data) {
  const kvWritesToday = (data.kv.today.write || 0) + (data.kv.today.delete || 0) + (data.kv.today.list || 0);
  const leadWorker = data.workers.cpuLeadScript || data.workers.scripts.find((s) => s.type === "Worker")?.name;
  const topClassA = data.r2.month.breakdownA?.[0]?.action;
  const forecastMap = getForecast(data).quotas || {};
  const rows = [
    {
      service: "Workers",
      resource: leadWorker ? `CPU time P99 (${leadWorker})` : "CPU time P99",
      period: "Per request",
      used: data.workers.cpuP99Ms,
      limit: LIMITS.workersCpuMs,
      usedLabel: `${data.workers.cpuP99Ms.toFixed(2)} ms`,
      limitLabel: "10 ms",
      note: `P50 ${data.workers.cpuP50Ms.toFixed(2)} ms`,
    },
    {
      service: "R2",
      resource: "Standard storage",
      period: "Monthly",
      used: data.r2.totalBytes,
      limit: LIMITS.r2StorageBytes,
      usedLabel: fmtBytes(data.r2.totalBytes),
      limitLabel: "10 GB",
      note: `${fmtInt(data.r2.totalObjects)} objects`,
    },
    {
      forecastId: "kv_writes",
      service: "KV",
      resource: "Writes, deletes, lists",
      period: "Daily UTC",
      used: kvWritesToday,
      limit: LIMITS.kvDailyWrites,
      usedLabel: fmtInt(kvWritesToday),
      limitLabel: "1,000",
      note: `Peak ${fmtInt(data.kv.peakWriteDay.writes)} on ${fmtDateShort(data.kv.peakWriteDay.date)}`,
    },
    {
      forecastId: "r2_class_b",
      service: "R2",
      resource: "Class B reads",
      period: "Monthly",
      used: data.r2.month.classB,
      limit: LIMITS.r2MonthlyClassB,
      usedLabel: fmtInt(data.r2.month.classB),
      limitLabel: "10M",
      note: "Zero egress fee",
    },
    {
      forecastId: "d1_rows_read",
      service: "D1",
      resource: "Rows read",
      period: "Daily UTC",
      used: data.d1.today.rowsRead,
      limit: LIMITS.d1DailyRowsRead,
      usedLabel: fmtInt(data.d1.today.rowsRead),
      limitLabel: "5M",
      note: `Peak ${fmtTick(data.d1.peakReadDay.rowsRead)} on ${fmtDateShort(data.d1.peakReadDay.date)}`,
    },
    {
      forecastId: "workers_requests",
      service: "Workers & Pages",
      resource: "Invocations (shared pool)",
      period: "Daily UTC",
      used: data.workers.todayRequests,
      limit: LIMITS.workersDailyReq,
      usedLabel: fmtInt(data.workers.todayRequests),
      limitLabel: "100,000",
      note: `${fmtInt(data.workers.todayWorkers)} Worker · ${fmtInt(data.workers.todayPages)} Pages`,
    },
    {
      forecastId: "kv_reads",
      service: "KV",
      resource: "Reads",
      period: "Daily UTC",
      used: data.kv.today.read || 0,
      limit: LIMITS.kvDailyReads,
      usedLabel: fmtInt(data.kv.today.read || 0),
      limitLabel: "100,000",
      note: `${fmtInt(data.kv.month.read)} this month`,
    },
    {
      service: "D1",
      resource: "Database storage",
      period: "Account",
      used: data.d1.totalBytes,
      limit: LIMITS.d1StorageBytes,
      usedLabel: fmtBytes(data.d1.totalBytes),
      limitLabel: "5 GB",
      note: plural(data.d1.databases.length, "database"),
    },
    {
      service: "KV",
      resource: "Total storage",
      period: "Account",
      used: data.kv.totalBytes,
      limit: LIMITS.kvStorageBytes,
      usedLabel: fmtBytes(data.kv.totalBytes),
      limitLabel: "1 GB",
      note: `${fmtInt(data.kv.totalKeys)} keys · ${plural(data.kv.namespaces.length, "namespace")}`,
    },
    {
      forecastId: "r2_class_a",
      service: "R2",
      resource: "Class A writes & lists",
      period: "Monthly",
      used: data.r2.month.classA,
      limit: LIMITS.r2MonthlyClassA,
      usedLabel: fmtInt(data.r2.month.classA),
      limitLabel: "1M",
      note: topClassA ? `Top op: ${topClassA}` : "Writes & lists",
    },
    {
      forecastId: "d1_rows_written",
      service: "D1",
      resource: "Rows written",
      period: "Daily UTC",
      used: data.d1.today.rowsWritten,
      limit: LIMITS.d1DailyRowsWritten,
      usedLabel: fmtInt(data.d1.today.rowsWritten),
      limitLabel: "100,000",
      note: `Peak ${fmtInt(data.d1.peakWriteDay.rowsWritten)} on ${fmtDateShort(data.d1.peakWriteDay.date)}`,
    },
  ];

  const doData = getDurableObjects(data);
  if (doData.available) {
    rows.push(
      {
        forecastId: "do_duration_gbs",
        service: "Durable Objects",
        resource: "Duration",
        period: "Daily UTC",
        used: doData.today.durationGbS,
        limit: LIMITS.doDailyDurationGbS,
        usedLabel: fmtGbS(doData.today.durationGbS),
        limitLabel: "13,000 GB-s",
        note: doData.peakDurationDay.date !== "-"
          ? `Peak ${fmtGbS(doData.peakDurationDay.durationGbS)} on ${fmtDateShort(doData.peakDurationDay.date)}`
          : "No duration recorded",
      },
      {
        forecastId: "do_rows_read",
        service: "Durable Objects",
        resource: "SQLite rows read",
        period: "Daily UTC",
        used: doData.today.rowsRead,
        limit: LIMITS.doDailyRowsRead,
        usedLabel: fmtInt(doData.today.rowsRead),
        limitLabel: "5M",
        note: doData.peakReadDay.date !== "-"
          ? `Peak ${fmtTick(doData.peakReadDay.rowsRead)} on ${fmtDateShort(doData.peakReadDay.date)}`
          : "SQLite-backed DOs",
      },
      {
        forecastId: "do_rows_written",
        service: "Durable Objects",
        resource: "SQLite rows written",
        period: "Daily UTC",
        used: doData.today.rowsWritten,
        limit: LIMITS.doDailyRowsWritten,
        usedLabel: fmtInt(doData.today.rowsWritten),
        limitLabel: "100,000",
        note: `${fmtInt(doData.month.rowsWritten)} this month`,
      },
      {
        service: "Durable Objects",
        resource: "SQLite storage",
        period: "Account",
        used: doData.totalBytes,
        limit: LIMITS.doStorageBytes,
        usedLabel: fmtBytes(doData.totalBytes),
        limitLabel: "5 GB",
        note: plural(doData.namespaces.length, "namespace"),
      },
    );
  }

  const aiData = getWorkersAi(data);
  if (aiData.available) {
    rows.push({
      forecastId: "workers_ai_neurons",
      service: "Workers AI",
      resource: "Neurons",
      period: "Daily UTC",
      used: aiData.today.neurons,
      limit: LIMITS.workersAiDailyNeurons,
      usedLabel: fmtNum(aiData.today.neurons),
      limitLabel: "10,000",
      note: aiData.peakDay.date !== "-"
        ? `Peak ${fmtNum(aiData.peakDay.neurons)} on ${fmtDateShort(aiData.peakDay.date)}`
        : `${fmtNum(aiData.month.neurons)} this month`,
    });
  }

  const pagesBuilds = getPagesBuilds(data);
  if (pagesBuilds.available) {
    rows.push({
      forecastId: "pages_builds",
      service: "Pages",
      resource: "Monthly builds",
      period: "Monthly",
      used: pagesBuilds.monthBuilds,
      limit: LIMITS.pagesMonthlyBuilds,
      usedLabel: `${fmtInt(pagesBuilds.monthBuilds)}${pagesBuilds.truncated ? "+" : ""}`,
      limitLabel: "500",
      note: pagesBuilds.monthDirectUploads > 0
        ? `${fmtInt(pagesBuilds.monthDirectUploads)} direct uploads (exempt)`
        : plural(pagesBuilds.projects.length, "project"),
    });
  }

  return rows
    .map((r) => {
      const pct = (r.used / r.limit) * 100;
      const forecast = r.forecastId ? (forecastMap[r.forecastId] || null) : null;
      const urgencyScore = forecast ? forecast.urgencyScore : Math.min(100, pct);
      return { ...r, pct, forecast, urgencyScore };
    })
    .sort((a, b) => b.urgencyScore - a.urgencyScore || b.pct - a.pct);
}

function updateCountdown() {
  const el = document.getElementById("utc-countdown");
  if (!el) return;
  const now = new Date();
  const nextUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  const diffMin = Math.max(0, Math.floor((nextUtc - now) / 60000));
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  el.textContent = `Resets in ${h}h ${String(m).padStart(2, "0")}m UTC`;
}

function renderChart(series, metricId) {
  const metric = CHART_METRICS.find((m) => m.id === metricId) || CHART_METRICS[0];
  const values = series.map((d) => d[metricId] || 0);
  const maxRaw = Math.max(...values, 1);
  const niceMax = niceCeiling(maxRaw);

  const total30 = values.reduce((a, b) => a + b, 0);
  const peakIdx = values.indexOf(Math.max(...values));
  const peakVal = values[peakIdx] || 0;
  const peakDate = series[peakIdx]?.date || "-";

  return {
    svg: `
      <div class="chart-wrap" id="chart-wrap">
        <div id="chart-slot" style="width:100%;height:100%"></div>
        <div class="chart-tooltip" id="chart-tooltip">
          <div class="chart-tooltip-date" id="tt-date"></div>
          <div class="chart-tooltip-val" id="tt-val"></div>
        </div>
      </div>
      <div class="chart-footer">
        <span class="mono">30d total ${fmtMetricVal(total30, metric)} ${metric.unit}</span>
        <span class="mono">Peak ${fmtMetricVal(peakVal, metric)} on ${fmtDateShort(peakDate)}</span>
      </div>
    `,
    attach() {
      const wrap = document.getElementById("chart-wrap");
      const slot = document.getElementById("chart-slot");
      const tt = document.getElementById("chart-tooltip");
      const ttDate = document.getElementById("tt-date");
      const ttVal = document.getElementById("tt-val");
      if (!wrap || !slot) return;

      let pts = [];
      let padL = 48;
      let plotW = 600;
      let curW = 680;

      const draw = () => {
        const W = Math.max(300, Math.round(wrap.clientWidth || 680));
        const H = 280;
        padL = 48;
        const padR = 12;
        const padT = 16;
        const padB = 32;
        plotW = W - padL - padR;
        const plotH = H - padT - padB;
        curW = W;

        const xAt = (i) => padL + (series.length > 1 ? (i / (series.length - 1)) * plotW : plotW / 2);
        const yAt = (v) => padT + plotH - (v / niceMax) * plotH;

        pts = series.map((d, i) => [xAt(i), yAt(d[metricId] || 0)]);
        const linePath = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
        const areaPath = `${linePath} L${pts[pts.length - 1][0].toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0][0].toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

        const gridTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => {
          const val = niceMax * t;
          const y = yAt(val);
          return `
            <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(237,237,237,0.06)" stroke-width="1" />
            <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="#85858b" font-size="11" font-family="Geist Mono, monospace" text-anchor="end">${fmtTick(val)}</text>
          `;
        }).join("");

        const labelIdx = [0, Math.floor(series.length / 3), Math.floor((series.length * 2) / 3), series.length - 1];
        const xLabels = [...new Set(labelIdx)].map((i) => {
          const anchor = i === 0 ? "start" : i === series.length - 1 ? "end" : "middle";
          return `<text x="${xAt(i).toFixed(1)}" y="${H - 8}" fill="#85858b" font-size="11" font-family="Geist Mono, monospace" text-anchor="${anchor}">${fmtDateShort(series[i].date)}</text>`;
        }).join("");

        slot.innerHTML = `
          <svg class="chart-svg" id="chart-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(metric.label)} over the last 30 days">
            <defs>
              <linearGradient id="accent-fade" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#e57339" stop-opacity="0.16" />
                <stop offset="100%" stop-color="#e57339" stop-opacity="0" />
              </linearGradient>
            </defs>
            ${gridTicks}
            ${xLabels}
            <path d="${areaPath}" fill="url(#accent-fade)" />
            <path d="${linePath}" fill="none" stroke="#e57339" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round" />
            <line id="chart-cross" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="rgba(237,237,237,0.22)" stroke-width="1" stroke-dasharray="3 3" opacity="0" />
            <circle id="chart-dot" cx="0" cy="0" r="4" fill="#e57339" stroke="#19191b" stroke-width="2" opacity="0" />
          </svg>
        `;
      };

      draw();
      if (state.ro) state.ro.disconnect();
      if (typeof ResizeObserver !== "undefined") {
        state.ro = new ResizeObserver(() => draw());
        state.ro.observe(wrap);
      }

      const onMove = (e) => {
        const cross = document.getElementById("chart-cross");
        const dot = document.getElementById("chart-dot");
        if (!cross || !dot || !pts.length) return;
        const rect = wrap.getBoundingClientRect();
        const relX = e.clientX - rect.left;
        const idx = Math.max(0, Math.min(series.length - 1, Math.round(((relX - padL) / plotW) * (series.length - 1))));
        const [px, py] = pts[idx];
        cross.setAttribute("x1", px);
        cross.setAttribute("x2", px);
        cross.setAttribute("opacity", "1");
        dot.setAttribute("cx", px);
        dot.setAttribute("cy", py);
        dot.setAttribute("opacity", "1");
        ttDate.textContent = fmtDateShort(series[idx].date);
        ttVal.textContent = `${fmtMetricVal(values[idx], metric)} ${metric.unit}`;
        const left = px > curW * 0.72 ? px - 148 : px + 12;
        tt.style.left = `${Math.max(8, left)}px`;
        tt.classList.add("visible");
      };

      const onLeave = () => {
        const cross = document.getElementById("chart-cross");
        const dot = document.getElementById("chart-dot");
        if (cross) cross.setAttribute("opacity", "0");
        if (dot) dot.setAttribute("opacity", "0");
        tt.classList.remove("visible");
      };

      wrap.addEventListener("pointermove", onMove);
      wrap.addEventListener("pointerleave", onLeave);
    },
  };
}

function niceCeiling(v) {
  if (v <= 0) return 4;
  const stepRaw = v / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(stepRaw)));
  const norm = stepRaw / pow;
  let step;
  if (norm <= 1) step = 1 * pow;
  else if (norm <= 2) step = 2 * pow;
  else if (norm <= 2.5) step = 2.5 * pow;
  else if (norm <= 5) step = 5 * pow;
  else step = 10 * pow;
  return step * 4;
}

function renderOverview(data, quotas) {
  const panel = document.querySelector('[data-panel="overview"]');
  const storagePct = (data.r2.totalBytes / LIMITS.r2StorageBytes) * 100;
  const chart = renderChart(data.dailySeries, state.metric);
  const doData = getDurableObjects(data);
  const aiData = getWorkersAi(data);
  const pagesBuilds = getPagesBuilds(data);
  const forecast = getForecast(data);

  const flowItems = Object.values(forecast.quotas || {});
  const burnAlerts = flowItems
    .filter((q) => SEVERITY_RANK[q.severity] >= SEVERITY_RANK.warning)
    .sort((a, b) => b.urgencyScore - a.urgencyScore || b.burnRate - a.burnRate);
  const topBurn = forecast.topBurnId ? forecast.quotas?.[forecast.topBurnId] : null;
  const topBurnTone = !topBurn || topBurn.windowRolledOver
    ? ""
    : topBurn.severity === "critical" || topBurn.severity === "exhausted"
      ? "high"
      : topBurn.severity === "warning"
        ? "accent"
        : "";
  const topBurnSub = (!topBurn || topBurn.windowRolledOver)
    ? ((forecast.dailyRolledOver || forecast.monthlyRolledOver) ? "Window reset · refresh for live pace" : "All resettable quotas on track")
    : topBurn.burnRate === 0
      ? "All resettable quotas on track"
      : topBurn.exhausted
        ? `${topBurn.service} · exhausted`
        : topBurn.willExhaustEarly && topBurn.hoursToExhaustion !== null
          ? `${topBurn.service} · dry in ${formatRunwayHours(topBurn.hoursToExhaustion)}`
          : `${topBurn.service} · ${fmtPctWhole(topBurn.projectedRemainingPct.p50)} left at reset`;

  const footerNotes = [];
  if (data.meta.unusedServices?.length) {
    footerNotes.push(`Zero usage: ${data.meta.unusedServices.join(", ")}`);
  }
  if (forecast.patternSource && forecast.patternSource !== "cold-start") {
    footerNotes.push(`${forecast.patternSource} baseline (${forecast.patternSampleDays}d)`);
  }
  if (forecast.pollGapDetected && forecast.maxGapHours) {
    footerNotes.push(`Poll gap ${forecast.maxGapHours}h`);
  }
  if (forecast.dailyRolledOver || forecast.monthlyRolledOver) {
    footerNotes.push("Window rolled over · refresh for current window");
  } else if (forecast.stale && forecast.snapshotAgeHours) {
    footerNotes.push(`Snapshot ${forecast.snapshotAgeHours}h old`);
  }
  if (!pagesBuilds.available) {
    footerNotes.push(
      pagesBuilds.reason === "missing-permission"
        ? "Pages builds skipped (needs Pages Read scope)"
        : `Pages builds unavailable`,
    );
  }
  if (!doData.available) footerNotes.push("Durable Objects unavailable");
  if (!aiData.available) footerNotes.push("Workers AI unavailable");

  const headroomTop = quotas.slice(0, 5);

  const alertSummaryParts = [];
  if (forecast.criticalCount > 0) alertSummaryParts.push(`${forecast.criticalCount} critical`);
  if (forecast.warningCount > 0) alertSummaryParts.push(`${forecast.warningCount} watch`);

  const burnAlertBanner = burnAlerts.length
    ? `
      <div class="card burn-banner" role="status">
        <div class="burn-banner-head">
          <div class="burn-banner-title">
            <span class="status-dot ${forecast.criticalCount > 0 ? "high" : "accent"}" aria-hidden="true"></span>
            <span>Burn-rate alerts</span>
          </div>
          <span class="card-meta mono">${esc(alertSummaryParts.join(" · "))}</span>
        </div>
        <div class="burn-alert-list">
          ${burnAlerts.slice(0, 4).map((a) => {
            const dotCls = a.severity === "critical" || a.severity === "exhausted" ? "high" : "accent";
            const isActive = state.expandedQuota === a.id;
            const etaText = a.exhausted
              ? "Exhausted"
              : a.willExhaustEarly && a.hoursToExhaustion !== null
                ? `Dry in ${formatRunwayHours(a.hoursToExhaustion)}`
                : `${fmtPctWhole(a.projectedRemainingPct.p50)} left at reset`;
            return `
              <button class="burn-alert-row ${isActive ? "active" : ""}" type="button" data-jump-quota="${esc(a.id)}" aria-label="${esc(`Inspect ${a.service} ${a.resource}: ${fmtBurnRate(a.burnRate)} pace, ${etaText}`)}">
                <span class="burn-alert-name">
                  <span class="status-dot ${dotCls}" aria-hidden="true"></span>
                  <span class="item-title-truncate"><span>${esc(a.service)}</span> <span class="row-sub">· ${esc(a.resource)}</span></span>
                </span>
                <span class="mono burn-alert-meta">${fmtBurnRate(a.burnRate)} pace</span>
                <span class="mono burn-alert-eta ${dotCls}">${esc(etaText)}</span>
              </button>
            `;
          }).join("")}
        </div>
      </div>
    `
    : "";

  panel.innerHTML = `
    ${burnAlertBanner}

    <div class="stats-grid">
      <div class="card stat-card">
        <span class="stat-label">Peak burn rate</span>
        <span class="stat-value ${topBurnTone}">${topBurn && !topBurn.windowRolledOver ? fmtBurnRate(topBurn.burnRate) : "0x"}</span>
        <span class="stat-sub">${esc(topBurnSub)}</span>
      </div>
      <div class="card stat-card">
        <span class="stat-label">Worker CPU P99</span>
        <span class="stat-value ${data.workers.cpuP99Ms >= 5 ? "accent" : ""}">${data.workers.cpuP99Ms.toFixed(2)} ms</span>
        <span class="stat-sub">of 10 ms limit · P50 ${data.workers.cpuP50Ms.toFixed(2)} ms</span>
      </div>
      <div class="card stat-card">
        <span class="stat-label">R2 storage</span>
        <span class="stat-value">${storagePct.toFixed(1)}%</span>
        <span class="stat-sub">${fmtBytes(data.r2.totalBytes)} of 10 GB free</span>
      </div>
      <div class="card stat-card">
        <span class="stat-label">Requests today</span>
        <span class="stat-value">${fmtInt(data.workers.todayRequests)}</span>
        <span class="stat-sub">Workers + Pages · of 100,000 daily</span>
      </div>
    </div>

    <div class="primary-grid">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Daily activity</h2>
            <span class="card-meta">Last 30 days UTC</span>
          </div>
          <div class="tab-group" role="tablist" aria-label="Chart metric">
            ${CHART_METRICS.map((m) => `
              <button class="tab-btn ${m.id === state.metric ? "active" : ""}" data-metric="${m.id}" role="tab" aria-selected="${m.id === state.metric}" type="button">${esc(m.label)}</button>
            `).join("")}
          </div>
        </div>
        ${chart.svg}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Free limit headroom</h2>
            <span class="card-meta">Ranked by burn urgency · select to inspect</span>
          </div>
        </div>
        <div class="headroom-list">
          ${headroomTop.map((q, idx) => {
            const barWidth = q.pct === 0 ? 0 : Math.max(1.5, Math.min(100, q.pct));
            const st = statusForQuota(q);
            const tone = st.cls === "high" ? "high" : (st.cls === "accent" || (idx === 0 && q.urgencyScore >= 50)) ? "lead" : "";
            const f = q.forecast;
            const rowId = q.forecastId || `${q.service}:${q.resource}`;
            const isActive = state.expandedQuota === rowId;
            const usagePair = fmtCompactUsage(q.usedLabel, q.limitLabel, q.used, q.limit);
            const subRight = f
              ? (f.windowRolledOver
                ? "Window reset"
                : f.exhausted
                  ? "Exhausted"
                  : f.willExhaustEarly && f.hoursToExhaustion !== null && st.cls !== "ok"
                    ? `Dry in ${formatRunwayHours(f.hoursToExhaustion)}`
                    : "Safe through reset")
              : q.period;
            return `
              <button class="headroom-row ${isActive ? "active" : ""}" type="button" data-jump-quota="${esc(rowId)}" aria-label="${esc(`Jump to ${q.service} ${q.resource}: ${fmtPct(q.used, q.limit)}, ${st.label}, ${subRight}`)}">
                <span class="headroom-top">
                  <span class="headroom-name">
                    <span class="status-dot ${st.cls}" aria-hidden="true"></span>
                    <span class="item-title-truncate"><span>${esc(q.service)}</span> <span class="row-sub">· ${esc(q.resource)}</span></span>
                  </span>
                  <span class="headroom-pct ${tone}">${fmtPct(q.used, q.limit)}</span>
                </span>
                <span class="bar-track" aria-hidden="true">
                  <span class="bar-fill ${tone}" style="width: ${barWidth}%"></span>
                </span>
                <span class="headroom-sub">
                  <span>${esc(usagePair)}</span>
                  <span class="${f && f.willExhaustEarly && tone ? `tone-${tone}` : ""}">${esc(subRight)}</span>
                </span>
              </button>
            `;
          }).join("")}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Active quotas</h2>
          <span class="card-meta">Ranked by urgency · select a row for full usage & forecast</span>
        </div>
      </div>
      <div class="table-wrap">
        <table class="quota-table">
          <thead>
            <tr>
              <th scope="col">Quota</th>
              <th scope="col" class="right">Runway</th>
              <th scope="col" class="right">Utilization</th>
              <th scope="col" class="status-col">Status</th>
            </tr>
          </thead>
          <tbody>
            ${quotas.map((q) => {
              const st = statusForQuota(q);
              const barW = q.pct === 0 ? 0 : Math.max(2, Math.min(100, q.pct));
              const barCls = st.cls === "high" ? "high" : st.cls === "accent" ? "lead" : "";
              const f = q.forecast;
              const rowId = q.forecastId || `${q.service}:${q.resource}`;
              const isExpanded = state.expandedQuota === rowId;
              const usagePair = fmtCompactUsage(q.usedLabel, q.limitLabel, q.used, q.limit);

              const runwayHtml = f
                ? (f.windowRolledOver
                  ? `<span class="muted-cell">Reset pending</span>`
                  : f.exhausted
                    ? `<span class="tone-high">Exhausted</span>`
                    : f.willExhaustEarly && f.hoursToExhaustion !== null && st.cls !== "ok"
                      ? `<span class="${st.cls === "high" ? "tone-high" : "tone-lead"}">Dry in ${esc(formatRunwayHours(f.hoursToExhaustion))}</span>`
                      : `<span class="muted-cell">Safe</span>`)
                : `<span class="muted-cell">Static cap</span>`;

              const detailRow = isExpanded
                ? (f
                  ? `
                    <tr class="quota-detail-row">
                      <td colspan="4">
                        <div class="quota-detail-grid">
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Usage (${esc(q.period)})</span>
                            <span class="quota-detail-val mono">${esc(q.usedLabel)} / ${esc(q.limitLabel)}</span>
                          </div>
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Burn pace (1h)</span>
                            <span class="quota-detail-val mono">${f.windowRolledOver ? "Reset pending" : `${fmtBurnRate(f.burnRate)} · ${fmtPctHr(f.lastHourPctPerHr)} (${fmtNum(f.lastHourUnitsPerHr)} ${esc(f.unit)}/hr)`}</span>
                          </div>
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Remaining at reset (p10 / p50 / p90)</span>
                            <span class="quota-detail-val mono">${f.windowRolledOver ? "Refresh for new window" : `${f.projectedRemainingPct.p10}% / ${f.projectedRemainingPct.p50}% / ${f.projectedRemainingPct.p90}%`}</span>
                          </div>
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Forecast & baseline</span>
                            <span class="quota-detail-val mono">${f.windowRolledOver ? "Window rolled over" : f.exhausted ? "Limit reached" : f.willExhaustEarly && f.exhaustionAt ? `Est. dry ${fmtUtcClock(f.exhaustionAt)}` : `${formatRunwayHours(f.remainingHours)} to reset`} · ${esc(f.patternSource)}${f.patternSampleDays ? ` (${f.patternSampleDays}d)` : ""}${f.pollGap && f.gapHours ? ` · ${f.gapHours}h gap` : ""}</span>
                          </div>
                        </div>
                      </td>
                    </tr>
                  `
                  : `
                    <tr class="quota-detail-row">
                      <td colspan="4">
                        <div class="quota-detail-grid">
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Current / Limit</span>
                            <span class="quota-detail-val mono">${esc(q.usedLabel)} / ${esc(q.limitLabel)}</span>
                          </div>
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Window</span>
                            <span class="quota-detail-val mono">${esc(q.period)}</span>
                          </div>
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Details</span>
                            <span class="quota-detail-val mono">${esc(q.note || usagePair)}</span>
                          </div>
                          <div class="quota-detail-item">
                            <span class="quota-detail-label">Alert type</span>
                            <span class="quota-detail-val mono">Static threshold cap</span>
                          </div>
                        </div>
                      </td>
                    </tr>
                  `)
                : "";

              return `
                <tr id="quota-row-${esc(rowId)}" class="quota-row quota-row-expandable ${isExpanded ? "selected" : ""}" data-quota-row="${esc(rowId)}" data-expandable="true">
                  <td class="primary-cell">
                    <button class="row-toggle" type="button" data-toggle-quota="${esc(rowId)}" aria-expanded="${isExpanded}">
                      <svg class="row-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4" /></svg>
                      <span>${esc(q.service)}</span>
                      <span class="row-sub">· ${esc(q.resource)}</span>
                    </button>
                  </td>
                  <td class="right mono">${runwayHtml}</td>
                  <td class="right mono util-cell">
                    <span class="mini-bar"><span class="${barCls}" style="width:${barW}%"></span></span>
                    <span class="util-pct">${fmtPct(q.used, q.limit)}</span>
                  </td>
                  <td class="status-col">
                    <span class="status-cell">
                      <span class="status-dot ${st.cls}" aria-hidden="true"></span>
                      ${esc(st.label)}
                    </span>
                  </td>
                </tr>
                ${detailRow}
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
      <div class="unused-note">
        <span>${esc(footerNotes.length ? footerNotes.join(" · ") : "All tracked services active")}</span>
        <span class="mono">Source: Cloudflare GraphQL Analytics${pagesBuilds.available ? " & Pages API" : ""}</span>
      </div>
    </div>
  `;

  chart.attach();
  panel.querySelectorAll("[data-metric]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.metric = btn.dataset.metric;
      renderOverview(state.data, buildQuotas(state.data));
    });
  });
  const toggleQuota = (id, restoreFocus) => {
    state.expandedQuota = state.expandedQuota === id ? null : id;
    renderOverview(state.data, buildQuotas(state.data));
    if (restoreFocus) {
      panel.querySelector(`[data-toggle-quota="${id.replace(/"/g, '\\"')}"]`)?.focus?.();
    }
  };
  const jumpToQuota = (id) => {
    const escapedId = id.replace(/"/g, '\\"');
    state.expandedQuota = id;
    renderOverview(state.data, buildQuotas(state.data));
    const row = panel.querySelector(`[data-quota-row="${escapedId}"]`);
    if (!row) return;
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    row.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
    row.classList.add("quota-row-flash");
    const toggleBtn = row.querySelector?.(`[data-toggle-quota="${escapedId}"]`)
      || panel.querySelector(`[data-toggle-quota="${escapedId}"]`);
    toggleBtn?.focus?.({ preventScroll: true });
  };
  panel.querySelectorAll("[data-jump-quota]").forEach((btn) => {
    btn.addEventListener("click", () => jumpToQuota(btn.dataset.jumpQuota));
  });
  panel.querySelectorAll("[data-toggle-quota]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleQuota(btn.dataset.toggleQuota, true);
    });
  });
  panel.querySelectorAll('[data-quota-row][data-expandable="true"]').forEach((tr) => {
    tr.addEventListener("click", () => toggleQuota(tr.dataset.quotaRow, false));
  });
}

function renderServices(data) {
  const panel = document.querySelector('[data-panel="services"]');
  const kvWritesToday = (data.kv.today.write || 0) + (data.kv.today.delete || 0) + (data.kv.today.list || 0);
  const doData = getDurableObjects(data);
  const aiData = getWorkersAi(data);
  const pagesBuilds = getPagesBuilds(data);

  panel.innerHTML = `
    <div class="two-col">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Workers & Pages Functions</h2>
            <span class="card-meta">Shared 100,000 requests/day pool</span>
          </div>
          <span class="tag-inline">10 ms CPU limit</span>
        </div>
        <div class="kv-list">
          <div class="kv-item"><span class="kv-key">Requests today</span><span class="kv-val">${fmtInt(data.workers.todayRequests)} / 100,000</span></div>
          <div class="kv-item"><span class="kv-key">Month-to-date</span><span class="kv-val">${fmtInt(data.workers.monthRequests)}</span></div>
          <div class="kv-item"><span class="kv-key">Peak day</span><span class="kv-val">${fmtInt(data.workers.peakDay.requests)} (${fmtDateShort(data.workers.peakDay.date)})</span></div>
          <div class="kv-item"><span class="kv-key">CPU time P50 / P99</span><span class="kv-val">${data.workers.cpuP50Ms.toFixed(2)} ms / ${data.workers.cpuP99Ms.toFixed(2)} ms</span></div>
        </div>
        <div class="sub-heading">Active scripts</div>
        <div class="kv-list">
          ${data.workers.scripts.length ? data.workers.scripts.map((s) => `
            <div class="kv-item">
              <span class="kv-key">${esc(s.name)} <span class="card-meta">· ${esc(s.type)}</span></span>
              <span class="kv-val">${fmtInt(s.monthRequests)} req · ${s.errors} err</span>
            </div>
          `).join("") : `<div class="kv-item"><span class="kv-key">No active scripts this month</span><span class="kv-val">-</span></div>`}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">R2 Object Storage</h2>
            <span class="card-meta">Monthly allowance · zero egress fees</span>
          </div>
          <span class="tag-inline">${fmtBytes(data.r2.totalBytes)} / 10 GB</span>
        </div>
        <div class="kv-list">
          <div class="kv-item"><span class="kv-key">Class B reads (month)</span><span class="kv-val">${fmtInt(data.r2.month.classB)} / 10,000,000</span></div>
          <div class="kv-item"><span class="kv-key">Class A writes & lists (month)</span><span class="kv-val">${fmtInt(data.r2.month.classA)} / 1,000,000</span></div>
          <div class="kv-item"><span class="kv-key">Objects stored</span><span class="kv-val">${fmtInt(data.r2.totalObjects)}</span></div>
        </div>
        <div class="sub-heading">Buckets</div>
        <div class="kv-list">
          ${data.r2.buckets.length ? data.r2.buckets.map((b) => `
            <div class="kv-item">
              <span class="kv-key">${esc(b.bucket)}</span>
              <span class="kv-val">${fmtBytes(b.totalBytes)} (${fmtInt(b.objectCount)} obj)</span>
            </div>
          `).join("") : `<div class="kv-item"><span class="kv-key">No R2 buckets detected</span><span class="kv-val">-</span></div>`}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Workers KV</h2>
            <span class="card-meta">Daily UTC reset · 1 GB total</span>
          </div>
          <span class="tag-inline">${fmtInt(kvWritesToday)} / 1,000 writes</span>
        </div>
        <div class="kv-list">
          <div class="kv-item"><span class="kv-key">Reads today</span><span class="kv-val">${fmtInt(data.kv.today.read)} / 100,000</span></div>
          <div class="kv-item"><span class="kv-key">Writes / lists today</span><span class="kv-val">${fmtInt(kvWritesToday)} / 1,000</span></div>
          <div class="kv-item"><span class="kv-key">Peak write day</span><span class="kv-val">${fmtInt(data.kv.peakWriteDay.writes)} (${fmtDateShort(data.kv.peakWriteDay.date)})</span></div>
          <div class="kv-item"><span class="kv-key">Month reads / writes / lists</span><span class="kv-val">${fmtInt(data.kv.month.read)} / ${fmtInt(data.kv.month.write)} / ${fmtInt(data.kv.month.list)}</span></div>
        </div>
        <div class="sub-heading">Namespaces</div>
        <div class="kv-list">
          ${data.kv.namespaces.length ? data.kv.namespaces.map((ns) => `
            <div class="kv-item">
              <span class="kv-key mono">${esc(shortId(ns.namespaceId))}</span>
              <span class="kv-val">${fmtInt(ns.keyCount)} keys · ${fmtBytes(ns.byteCount)}</span>
            </div>
          `).join("") : `<div class="kv-item"><span class="kv-key">No KV namespaces detected</span><span class="kv-val">-</span></div>`}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">D1 SQL Database</h2>
            <span class="card-meta">Daily UTC reset · 5 GB total</span>
          </div>
          <span class="tag-inline">${fmtBytes(data.d1.totalBytes)} / 5 GB</span>
        </div>
        <div class="kv-list">
          <div class="kv-item"><span class="kv-key">Rows read today</span><span class="kv-val">${fmtInt(data.d1.today.rowsRead)} / 5,000,000</span></div>
          <div class="kv-item"><span class="kv-key">Rows written today</span><span class="kv-val">${fmtInt(data.d1.today.rowsWritten)} / 100,000</span></div>
          <div class="kv-item"><span class="kv-key">Peak write day (month)</span><span class="kv-val">${fmtInt(data.d1.peakWriteDay.rowsWritten)} (${fmtDateShort(data.d1.peakWriteDay.date)})</span></div>
          <div class="kv-item"><span class="kv-key">Peak read day (month)</span><span class="kv-val">${fmtInt(data.d1.peakReadDay.rowsRead)} (${fmtDateShort(data.d1.peakReadDay.date)})</span></div>
        </div>
        <div class="sub-heading">Databases</div>
        <div class="kv-list">
          ${data.d1.databases.length ? data.d1.databases.map((db) => `
            <div class="kv-item">
              <span class="kv-key mono">${esc(shortId(db.databaseId))}</span>
              <span class="kv-val">${fmtBytes(db.sizeBytes)} / 500 MB max</span>
            </div>
          `).join("") : `<div class="kv-item"><span class="kv-key">No D1 databases detected</span><span class="kv-val">-</span></div>`}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Durable Objects</h2>
            <span class="card-meta">Daily UTC reset · SQLite-backed free tier</span>
          </div>
          <span class="tag-inline">${doData.available ? `${fmtGbS(doData.today.durationGbS)} / 13K GB-s` : "Unavailable"}</span>
        </div>
        ${doData.available ? `
          <div class="kv-list">
            <div class="kv-item"><span class="kv-key">Duration today</span><span class="kv-val">${fmtGbS(doData.today.durationGbS)} / 13,000 GB-s</span></div>
            <div class="kv-item"><span class="kv-key">SQLite rows read today</span><span class="kv-val">${fmtInt(doData.today.rowsRead)} / 5,000,000</span></div>
            <div class="kv-item"><span class="kv-key">SQLite rows written today</span><span class="kv-val">${fmtInt(doData.today.rowsWritten)} / 100,000</span></div>
            <div class="kv-item"><span class="kv-key">Peak duration day (30d)</span><span class="kv-val">${fmtGbS(doData.peakDurationDay.durationGbS)}${doData.peakDurationDay.date !== "-" ? ` (${fmtDateShort(doData.peakDurationDay.date)})` : ""}</span></div>
            <div class="kv-item"><span class="kv-key">Peak SQLite reads (30d)</span><span class="kv-val">${fmtInt(doData.peakReadDay.rowsRead)}${doData.peakReadDay.date !== "-" ? ` (${fmtDateShort(doData.peakReadDay.date)})` : ""}</span></div>
            <div class="kv-item"><span class="kv-key">SQLite storage</span><span class="kv-val">${fmtBytes(doData.totalBytes)} / 5 GB</span></div>
          </div>
          <div class="sub-heading">Namespaces</div>
          <div class="kv-list">
            ${doData.namespaces.length ? doData.namespaces.map((ns) => `
              <div class="kv-item">
                <span class="kv-key">${ns.scriptName ? `${esc(ns.scriptName)} <span class="card-meta mono">· ${esc(shortId(ns.namespaceId))}</span>` : `<span class="mono">${esc(shortId(ns.namespaceId))}</span>`}</span>
                <span class="kv-val">${fmtGbS(ns.monthDurationGbS)} · ${fmtTick(ns.monthRowsRead)} reads</span>
              </div>
            `).join("") : `<div class="kv-item"><span class="kv-key">No Durable Objects activity detected</span><span class="kv-val">-</span></div>`}
          </div>
        ` : `<p class="card-meta" style="margin:0">${esc(doData.error || "Durable Objects analytics unavailable.")}</p>`}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Workers AI</h2>
            <span class="card-meta">Daily UTC reset · 10,000 neurons/day</span>
          </div>
          <span class="tag-inline">${aiData.available ? `${fmtNum(aiData.today.neurons)} / 10,000` : "Unavailable"}</span>
        </div>
        ${aiData.available ? `
          <div class="kv-list">
            <div class="kv-item"><span class="kv-key">Neurons today</span><span class="kv-val">${fmtNum(aiData.today.neurons)} / 10,000</span></div>
            <div class="kv-item"><span class="kv-key">Neurons (month)</span><span class="kv-val">${fmtNum(aiData.month.neurons)}</span></div>
            <div class="kv-item"><span class="kv-key">Inferences today / month</span><span class="kv-val">${fmtInt(aiData.today.requests)} / ${fmtInt(aiData.month.requests)}</span></div>
            <div class="kv-item"><span class="kv-key">Peak neuron day (30d)</span><span class="kv-val">${fmtNum(aiData.peakDay.neurons)}${aiData.peakDay.date !== "-" ? ` (${fmtDateShort(aiData.peakDay.date)})` : ""}</span></div>
          </div>
          <div class="sub-heading">Models (month)</div>
          <div class="kv-list">
            ${aiData.models.length ? aiData.models.map((m) => `
              <div class="kv-item">
                <span class="kv-key mono">${esc(m.modelId)}</span>
                <span class="kv-val">${fmtNum(m.monthNeurons)} neurons · ${fmtInt(m.requests)} req</span>
              </div>
            `).join("") : `<div class="kv-item"><span class="kv-key">No Workers AI inferences this month</span><span class="kv-val">-</span></div>`}
          </div>
        ` : `<p class="card-meta" style="margin:0">${esc(aiData.error || "Workers AI analytics unavailable.")}</p>`}
      </div>

      <div class="card span-full">
        <div class="card-header">
          <div>
            <h2 class="card-title">Pages Builds</h2>
            <span class="card-meta">Monthly allowance · 500 Git builds/month</span>
          </div>
          <span class="tag-inline">${pagesBuilds.available ? `${fmtInt(pagesBuilds.monthBuilds)}${pagesBuilds.truncated ? "+" : ""} / 500 builds` : pagesBuilds.reason === "missing-permission" ? "Pages Read needed" : "Unavailable"}</span>
        </div>
        ${pagesBuilds.available ? `
          <div class="service-split">
            <div class="kv-list">
              <div class="kv-item"><span class="kv-key">Builds this month</span><span class="kv-val">${fmtInt(pagesBuilds.monthBuilds)}${pagesBuilds.truncated ? "+" : ""} / 500</span></div>
              <div class="kv-item"><span class="kv-key">Direct uploads (exempt)</span><span class="kv-val">${fmtInt(pagesBuilds.monthDirectUploads)}</span></div>
              <div class="kv-item"><span class="kv-key">Skipped deployments</span><span class="kv-val">${fmtInt(pagesBuilds.monthSkipped)}</span></div>
              <div class="kv-item"><span class="kv-key">Total deployments (month)</span><span class="kv-val">${fmtInt(pagesBuilds.monthDeployments)}</span></div>
            </div>
            <div>
              <div class="sub-heading">Projects</div>
              <div class="kv-list">
                ${pagesBuilds.projects.length ? pagesBuilds.projects.map((p) => `
                  <div class="kv-item">
                    <span class="kv-key">${esc(p.name)} <span class="card-meta">· ${esc(p.sourceType === "direct-upload" ? "Direct Upload" : p.sourceType)}</span></span>
                    <span class="kv-val">${fmtInt(p.monthBuilds)} builds · ${fmtInt(p.monthDeployments)} deploys</span>
                  </div>
                `).join("") : `<div class="kv-item"><span class="kv-key">No Pages projects detected</span><span class="kv-val">-</span></div>`}
              </div>
            </div>
          </div>
        ` : `<p class="card-meta" style="margin:0">${esc(pagesBuilds.error || "Add Account → Cloudflare Pages → Read to your token to track monthly builds.")}</p>`}
      </div>
    </div>
  `;
}

function renderDomains(data) {
  const panel = document.querySelector('[data-panel="domains"]');
  if (!data.zones.length) {
    panel.innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Domains</h2>
            <span class="card-meta">No zones accessible with this token</span>
          </div>
        </div>
      </div>
    `;
    return;
  }
  panel.innerHTML = `
    <div class="two-col">
      ${data.zones.map((z) => `
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">${esc(z.name)}</h2>
              <span class="card-meta">${esc(z.plan)} · unlimited requests & bandwidth</span>
            </div>
            <span class="tag-inline">${z.cacheHitRate}% cached</span>
          </div>
          <div class="kv-list">
            <div class="kv-item"><span class="kv-key">Requests (30d)</span><span class="kv-val">${fmtInt(z.requests30d)}</span></div>
            <div class="kv-item"><span class="kv-key">Requests today</span><span class="kv-val">${fmtInt(z.requestsToday)}</span></div>
            <div class="kv-item"><span class="kv-key">Bandwidth (30d)</span><span class="kv-val">${fmtBytes(z.bytes30d)}</span></div>
            <div class="kv-item"><span class="kv-key">Page views (30d)</span><span class="kv-val">${fmtInt(z.pageViews30d)}</span></div>
            <div class="kv-item"><span class="kv-key">Threats mitigated (30d)</span><span class="kv-val">${fmtInt(z.threats30d)}</span></div>
          </div>
          <div class="sub-heading">Routed DNS records</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Host</th>
                  <th scope="col">Type</th>
                  <th scope="col" class="right">Target</th>
                </tr>
              </thead>
              <tbody>
                ${z.dnsRecords.length ? z.dnsRecords.map((r) => `
                  <tr>
                    <td class="primary-cell mono">${esc(r.name)}</td>
                    <td class="mono">${esc(r.type)}</td>
                    <td class="right mono">${esc(r.content)}</td>
                  </tr>
                `).join("") : `<tr><td colspan="3">No A, AAAA, or CNAME records returned</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>
      `).join("")}
    </div>
  `;
}

function renderStayFree(data) {
  const panel = document.querySelector('[data-panel="stay-free"]');
  const primaryZone = data.zones[0];
  const doData = getDurableObjects(data);
  const aiData = getWorkersAi(data);
  const pagesBuilds = getPagesBuilds(data);
  const leadWorker = data.workers.cpuLeadScript || data.workers.scripts.find((s) => s.type === "Worker")?.name;
  const workerTitle = leadWorker ? `Keep ${esc(leadWorker)} P99 below 10 ms` : "Keep Worker P99 CPU below 10 ms";
  const bucketLabel = data.r2.buckets.length === 1
    ? `Your ${esc(data.r2.buckets[0].bucket)} bucket`
    : data.r2.buckets.length > 1
      ? `Your ${data.r2.buckets.length} R2 buckets`
      : "Your R2 storage";
  const d1PeakDate = fmtDateShort(data.d1.peakWriteDay.date);
  const d1PeakSummary = data.d1.peakWriteDay.rowsWritten > 0
    ? `This month's peak on ${d1PeakDate} reached ${fmtInt(data.d1.peakWriteDay.rowsWritten)} rows written (${fmtPct(data.d1.peakWriteDay.rowsWritten, LIMITS.d1DailyRowsWritten)} of the daily free limit) and ${fmtTick(data.d1.peakReadDay.rowsRead)} rows read.`
    : "No D1 write spikes detected this month.";
  const refreshStatus = data.liveRefreshEnabled
    ? "Token detected · Refresh button pulls live data"
    : data.meta.source === "sample"
      ? "Currently showing bundled sample data · Add a token to fetch live usage"
      : `Currently showing cached snapshot from ${fmtDateShort(data.meta.todayUtc)}`;

  panel.innerHTML = `
    <div class="guide-list">
      <div class="guide-row">
        <span class="guide-tag">Workers CPU</span>
        <div class="guide-body">
          <h3>${workerTitle}</h3>
          <p>The free tier cuts off Worker execution at 10 ms CPU time per request. Your P50 is ${data.workers.cpuP50Ms.toFixed(2)} ms, while P99 reaches ${data.workers.cpuP99Ms.toFixed(2)} ms (${fmtPct(data.workers.cpuP99Ms, 10)} of the cap). Avoid large JSON parses or heavy loops on cold paths.</p>
        </div>
        <span class="guide-metric">${data.workers.cpuP99Ms.toFixed(2)} / 10 ms</span>
      </div>

      <div class="guide-row">
        <span class="guide-tag">R2 + CDN</span>
        <div class="guide-body">
          <h3>Cache public R2 assets aggressively at the edge</h3>
          <p>R2 served ${fmtInt(data.r2.month.classB)} Class B reads this month across ${fmtInt(data.r2.totalObjects)} objects${primaryZone ? `, while ${esc(primaryZone.name)} averages a ${primaryZone.cacheHitRate}% cache hit rate` : ""}. Adding an edge Cache Rule with long Cache-Control headers keeps repeat traffic off R2 reads.</p>
        </div>
        <span class="guide-metric">${fmtPct(data.r2.month.classB, LIMITS.r2MonthlyClassB)} of 10M</span>
      </div>

      <div class="guide-row">
        <span class="guide-tag">D1 writes</span>
        <div class="guide-body">
          <h3>Watch bulk syncs against the 100K/day write cap</h3>
          <p>${d1PeakSummary} Add indexes on filter columns and skip unchanged rows during batch imports to preserve daily write headroom.</p>
        </div>
        <span class="guide-metric">Peak ${fmtInt(data.d1.peakWriteDay.rowsWritten)}</span>
      </div>

      <div class="guide-row">
        <span class="guide-tag">KV writes</span>
        <div class="guide-body">
          <h3>Batch KV updates to protect the 1,000/day limit</h3>
          <p>KV allows 100,000 reads/day but only 1,000 writes, deletes, or lists combined per day across all namespaces. Grouping multiple fields under one JSON key avoids hitting the cap during sync spikes (peak was ${fmtInt(data.kv.peakWriteDay.writes)} on ${fmtDateShort(data.kv.peakWriteDay.date)}).</p>
        </div>
        <span class="guide-metric">Peak ${fmtInt(data.kv.peakWriteDay.writes)} / 1K</span>
      </div>

      <div class="guide-row">
        <span class="guide-tag">R2 storage</span>
        <div class="guide-body">
          <h3>Prune unused assets before crossing 10 GB</h3>
          <p>${bucketLabel} currently stores ${fmtBytes(data.r2.totalBytes)} across ${fmtInt(data.r2.totalObjects)} files (${fmtPct(data.r2.totalBytes, LIMITS.r2StorageBytes)} of the 10 GB monthly free allowance). Converting large originals to WebP/AVIF preserves headroom as assets grow.</p>
        </div>
        <span class="guide-metric">${fmtBytes(data.r2.totalBytes)} / 10 GB</span>
      </div>

      <div class="guide-row">
        <span class="guide-tag">Durable Objects</span>
        <div class="guide-body">
          <h3>Don't hold outbound WebSockets open inside a Durable Object</h3>
          <p>Outbound WebSockets (the DO acting as client) can't hibernate, so one always-open connection pins the object in memory for ~11,059 GB-s/day (~85% of the 13,000 GB-s free allowance). Open outbound sockets on demand or poll from an alarm instead, use <code>ctx.acceptWebSocket()</code> hibernation for inbound clients, and index SQLite filter columns to stay under 5M rows read/day.${doData.available && doData.peakDurationDay.date !== "-" ? ` Your 30-day peak was ${fmtGbS(doData.peakDurationDay.durationGbS)} on ${fmtDateShort(doData.peakDurationDay.date)} (${fmtPct(doData.peakDurationDay.durationGbS, LIMITS.doDailyDurationGbS)}).` : ""}</p>
        </div>
        <span class="guide-metric">${doData.available ? `${fmtGbS(doData.today.durationGbS)} / 13K` : "Unavailable"}</span>
      </div>

      <div class="guide-row">
        <span class="guide-tag">Workers AI</span>
        <div class="guide-body">
          <h3>Cache repeat inferences against the 10K neurons/day cap</h3>
          <p>Workers AI cuts off free-tier requests with a rate-limit error once your account crosses 10,000 neurons in a UTC day. Cache deterministic embeddings or prompts in KV/R2 and prefer smaller quantized models for high-frequency endpoints.</p>
        </div>
        <span class="guide-metric">${aiData.available ? `${fmtNum(aiData.today.neurons)} / 10K` : "Unavailable"}</span>
      </div>

      <div class="guide-row">
        <span class="guide-tag">Pages builds</span>
        <div class="guide-body">
          <h3>Keep Git-triggered builds under 500/month</h3>
          <p>Only Cloudflare-hosted builds count toward the 500/month free cap—Direct Uploads via <code>wrangler pages deploy</code> and skipped commits (build watch paths or <code>[skip ci]</code>) are exempt.${pagesBuilds.available ? ` You have used ${fmtInt(pagesBuilds.monthBuilds)} builds${pagesBuilds.monthDirectUploads ? ` alongside ${fmtInt(pagesBuilds.monthDirectUploads)} exempt direct uploads` : ""} this month.` : " Add Account → Cloudflare Pages → Read to your token to track this live."}</p>
        </div>
        <span class="guide-metric">${pagesBuilds.available ? `${fmtInt(pagesBuilds.monthBuilds)} / 500` : "Needs scope"}</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Live refresh setup</h2>
          <span class="card-meta">${refreshStatus}</span>
        </div>
      </div>
      <p class="card-meta" style="margin:0">
        Create a read-only Cloudflare API token with Account Analytics (Read), Zone Analytics (Read), Zone (Read), DNS (Read), and optionally Cloudflare Pages (Read) for monthly Pages build tracking, then save it in <code>.env</code>. While the server runs, a built-in periodic poller (<code>POLL_INTERVAL_MINUTES=15</code> by default; set <code>0</code> to disable) appends local odometer readings to <code>data/history.json</code> for burn-rate forecasting.
      </p>
      <pre class="code-block">cp .env.example .env
# Add CLOUDFLARE_API_TOKEN=...
npm run refresh
# Optional for cron alerts (exits 2 on critical/exhausted burn):
npm run refresh -- --fail-on-critical</pre>
    </div>
  `;
}

function setView(view) {
  state.view = view;
  document.getElementById("page-title").textContent = VIEW_TITLES[view] || "Overview";
  document.querySelectorAll(".nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
  });
  document.querySelectorAll(".view").forEach((s) => {
    s.hidden = s.dataset.panel !== view;
  });
  closeMobileMenu();
}

function showNotice(msg) {
  const el = document.getElementById("notice");
  if (!msg) {
    el.hidden = true;
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

function renderAll(data) {
  state.data = data;
  const acctEl = document.getElementById("account-name");
  acctEl.textContent = data.meta.accountName.replace(/@[^']*('s Account)?$/i, "").replace(/'s Account$/i, "");
  acctEl.title = data.meta.accountName;
  document.getElementById("account-plan").textContent = `Free plan · ${plural(data.zones.length, "zone")}`;
  document.getElementById("page-period").textContent = fmtMonthLabel(data.meta.monthStart);
  document.getElementById("sync-meta").textContent = fmtSynced(data);

  const quotas = buildQuotas(data);
  renderOverview(data, quotas);
  renderServices(data);
  renderDomains(data);
  renderStayFree(data);
}

async function loadUsage() {
  const res = await fetch("/api/usage", { cache: "no-store" });
  if (!res.ok) throw new Error(`Failed to load usage (${res.status})`);
  const data = await res.json();
  renderAll(data);
}

async function handleRefresh() {
  const btn = document.getElementById("refresh-btn");
  btn.disabled = true;
  btn.classList.add("loading");
  showNotice("");
  try {
    const res = await fetch("/api/refresh", { method: "POST" });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || `Refresh failed (${res.status})`);
    renderAll(payload);
    if (payload.refreshNotice) showNotice(payload.refreshNotice);
  } catch (err) {
    showNotice(String(err.message || err));
  } finally {
    btn.disabled = false;
    btn.classList.remove("loading");
  }
}

const sidebar = document.getElementById("sidebar");
const scrim = document.getElementById("scrim");
const openMobileMenu = () => {
  sidebar.classList.add("open");
  scrim.hidden = false;
};
const closeMobileMenu = () => {
  sidebar.classList.remove("open");
  scrim.hidden = true;
};

document.getElementById("menu-btn").addEventListener("click", openMobileMenu);
scrim.addEventListener("click", closeMobileMenu);
document.getElementById("refresh-btn").addEventListener("click", handleRefresh);
document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => setView(btn.dataset.view));
});

updateCountdown();
setInterval(updateCountdown, 30_000);
setInterval(() => {
  if (state.data?.poller?.enabled && !document.hidden) {
    loadUsage().catch(() => {});
  }
}, 60_000);
loadUsage().catch((err) => showNotice(String(err.message || err)));
