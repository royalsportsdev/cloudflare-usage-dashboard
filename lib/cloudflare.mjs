import fs from "node:fs";
import path from "node:path";

const CLASS_A = new Set([
  "ListBuckets", "PutBucket", "ListObjects", "PutObject", "CopyObject",
  "CreateMultipartUpload", "UploadPart", "UploadPartCopy",
  "CompleteMultipartUpload", "ListMultipartUploads", "ListParts",
  "LifecycleStorageTierTransition", "PutBucketEncryption",
  "PutBucketCors", "PutBucketLifecycleConfiguration",
]);

const CLASS_B = new Set([
  "GetObject", "HeadObject", "HeadBucket", "UsageSummary",
  "GetBucketEncryption", "GetBucketLocation", "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);

export function loadEnvFile(rootDir) {
  const envPath = path.join(rootDir, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

async function cfRequest(token, urlPath, { method = "GET", body } = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  if (!res.ok || json.success === false) {
    const msg = (json.errors || []).map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    const err = new Error(`Cloudflare API ${urlPath}: ${msg}`);
    err.status = res.status;
    err.codes = (json.errors || []).map((e) => e.code).filter((c) => c != null);
    throw err;
  }
  return json;
}

async function cfGraphQL(token, query, variables) {
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  if (!res.ok || (json.errors && json.errors.length)) {
    const msg = (json.errors || []).map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    const err = new Error(`Cloudflare GraphQL: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return json.data;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function isAuthError(err) {
  if (!err) return false;
  if (err.status === 401 || err.status === 403) return true;
  if (Array.isArray(err.codes) && err.codes.some((c) => c === 9109 || c === 10000 || c === 8000013)) return true;
  return /unauthorized|forbidden|authentication|permission/i.test(err.message || "");
}

export function isPagesBuild(deployment, project) {
  if (!deployment || deployment.is_skipped) return false;
  const stages = Array.isArray(deployment.stages) ? deployment.stages : [];
  const ran = (name) => {
    const st = stages.find((s) => s.name === name);
    return Boolean(st && st.status && st.status !== "idle" && st.status !== "skipped");
  };
  if (ran("build") || ran("clone_repo")) return true;
  const skippedBuild = stages.some(
    (s) => (s.name === "build" || s.name === "clone_repo") && s.status === "skipped",
  );
  if (!project?.source || skippedBuild) return false;
  if (ran("initialize") || !stages.length) return true;
  if (deployment.latest_stage?.name === "queued" && deployment.latest_stage?.status === "active") {
    return true;
  }
  return false;
}

async function fetchPagesBuilds(token, aid, monthStart) {
  const MAX_PROJECT_PAGES = 20;
  const MAX_DEPLOYMENT_PAGES = 25;
  const PROJECTS_PER_PAGE = 10;
  const DEPLOYMENTS_PER_PAGE = 25;
  const CONCURRENCY = 5;
  const monthStartMs = Date.parse(`${monthStart}T00:00:00Z`);
  // Keep the account ID out of persisted/displayed error messages.
  const scrub = (msg) => String(msg || "").split(aid).join("<account>");

  const empty = (reason, error) => ({
    available: false,
    reason,
    error: scrub(error),
    monthBuilds: 0,
    monthDirectUploads: 0,
    monthSkipped: 0,
    monthDeployments: 0,
    truncated: false,
    projects: [],
  });

  const projects = [];
  let truncated = false;
  try {
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages && page <= MAX_PROJECT_PAGES) {
      const res = await cfRequest(token, `/accounts/${aid}/pages/projects?per_page=${PROJECTS_PER_PAGE}&page=${page}`);
      const items = res.result || [];
      projects.push(...items);
      totalPages = Math.max(1, Number(res.result_info?.total_pages || 1));
      if (items.length < PROJECTS_PER_PAGE) break;
      page += 1;
    }
    if (totalPages > MAX_PROJECT_PAGES) truncated = true;
  } catch (err) {
    if (isAuthError(err)) {
      return empty("missing-permission", "Add Account → Cloudflare Pages → Read to your token to track monthly builds.");
    }
    return empty("error", err.message);
  }

  const projectSummaries = [];
  let authFailed = false;
  let lastError = null;

  for (let i = 0; i < projects.length; i += CONCURRENCY) {
    const batch = projects.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(batch.map(async (project) => {
      let monthBuilds = 0;
      let monthDirectUploads = 0;
      let monthSkipped = 0;
      let monthDeployments = 0;
      let latestDeploymentOn = null;
      let projectTruncated = false;

      let page = 1;
      let totalPages = 1;
      let crossedBoundary = false;

      try {
        while (page <= totalPages && page <= MAX_DEPLOYMENT_PAGES) {
          const res = await cfRequest(
            token,
            `/accounts/${aid}/pages/projects/${encodeURIComponent(project.name)}/deployments?per_page=${DEPLOYMENTS_PER_PAGE}&page=${page}`,
          );
          const items = res.result || [];
          totalPages = Math.max(1, Number(res.result_info?.total_pages || 1));
          if (!items.length) break;

          for (const dep of items) {
            if (!dep.created_on) continue;
            const depMs = Date.parse(dep.created_on);
            if (Number.isNaN(depMs)) continue;
            if (depMs < monthStartMs) {
              crossedBoundary = true;
              continue;
            }
            monthDeployments += 1;
            if (!latestDeploymentOn || dep.created_on > latestDeploymentOn) {
              latestDeploymentOn = dep.created_on;
            }
            if (dep.is_skipped) {
              monthSkipped += 1;
            } else if (isPagesBuild(dep, project)) {
              monthBuilds += 1;
            } else if (!project?.source) {
              monthDirectUploads += 1;
            } else {
              monthSkipped += 1;
            }
          }

          if (crossedBoundary || items.length < DEPLOYMENTS_PER_PAGE) break;
          page += 1;
        }
        if (!crossedBoundary && totalPages > MAX_DEPLOYMENT_PAGES) {
          projectTruncated = true;
        }
      } catch (err) {
        if (isAuthError(err)) {
          authFailed = true;
          return null;
        }
        if (err.status === 404) return null;
        lastError = err;
        return null;
      }

      return {
        name: project.name,
        sourceType: project.source?.type || "direct-upload",
        monthBuilds,
        monthDirectUploads,
        monthSkipped,
        monthDeployments,
        latestDeploymentOn,
        truncated: projectTruncated,
      };
    }));

    if (authFailed) {
      return empty("missing-permission", "Add Account → Cloudflare Pages → Read to your token to track monthly builds.");
    }
    for (const row of settled) {
      if (!row) continue;
      if (row.truncated) truncated = true;
      const { truncated: _t, ...summary } = row;
      projectSummaries.push(summary);
    }
  }

  if (lastError && projects.length > 0 && projectSummaries.length === 0) {
    return empty("error", lastError.message);
  }
  if (lastError) {
    truncated = true;
  }

  projectSummaries.sort((a, b) => b.monthBuilds - a.monthBuilds || b.monthDeployments - a.monthDeployments);

  return {
    available: true,
    reason: null,
    error: null,
    monthBuilds: projectSummaries.reduce((a, p) => a + p.monthBuilds, 0),
    monthDirectUploads: projectSummaries.reduce((a, p) => a + p.monthDirectUploads, 0),
    monthSkipped: projectSummaries.reduce((a, p) => a + p.monthSkipped, 0),
    monthDeployments: projectSummaries.reduce((a, p) => a + p.monthDeployments, 0),
    truncated,
    projects: projectSummaries,
  };
}

async function fetchDurableObjectsData(token, aid, { monthStart, todayUtc, rangeStart, nowIso }) {
  try {
    const data = await cfGraphQL(token, `query($aid: string, $ms: Time, $ts: Time, $now: Time, $msd: Date, $s30d: Date, $td: Date) {
      viewer { accounts(filter: { accountTag: $aid }) {
        doToday: durableObjectsPeriodicGroups(limit: 100, filter: { date_geq: $td, date_leq: $td }) {
          dimensions { namespaceId }
          sum { duration activeTime rowsRead rowsWritten }
          max { activeWebsocketConnections }
        }
        doMonth: durableObjectsPeriodicGroups(limit: 100, filter: { date_geq: $msd, date_leq: $td }) {
          dimensions { namespaceId }
          sum { duration activeTime rowsRead rowsWritten }
          max { activeWebsocketConnections }
        }
        doDaily: durableObjectsPeriodicGroups(limit: 100, filter: { date_geq: $s30d, date_leq: $td }, orderBy: [date_ASC]) {
          dimensions { date }
          sum { duration activeTime rowsRead rowsWritten }
        }
        doInvToday: durableObjectsInvocationsAdaptiveGroups(limit: 100, filter: { datetime_geq: $ts, datetime_leq: $now }) {
          dimensions { scriptName namespaceId }
          sum { requests errors }
        }
        doInvMonth: durableObjectsInvocationsAdaptiveGroups(limit: 100, filter: { datetime_geq: $ms, datetime_leq: $now }) {
          dimensions { scriptName namespaceId }
          sum { requests errors }
        }
        doSqlStorage: durableObjectsSqlStorageGroups(limit: 500, filter: { date_geq: $s30d, date_leq: $td }, orderBy: [date_DESC]) {
          dimensions { date namespaceId }
          max { storedBytes }
        }
      }}
    }`, {
      aid,
      ms: `${monthStart}T00:00:00Z`,
      ts: `${todayUtc}T00:00:00Z`,
      now: nowIso,
      msd: monthStart,
      s30d: rangeStart,
      td: todayUtc,
    });
    return { available: true, error: null, raw: data?.viewer?.accounts?.[0] || {} };
  } catch (err) {
    return { available: false, error: err.message, raw: {} };
  }
}

async function fetchWorkersAiData(token, aid, { monthStart, todayUtc, rangeStart }) {
  try {
    const data = await cfGraphQL(token, `query($aid: string, $msd: Date, $s30d: Date, $td: Date) {
      viewer { accounts(filter: { accountTag: $aid }) {
        aiToday: aiInferenceAdaptiveGroups(limit: 100, filter: { date_geq: $td, date_leq: $td }) {
          count
          dimensions { modelId }
          sum { totalNeurons totalInputTokens totalOutputTokens }
        }
        aiMonth: aiInferenceAdaptiveGroups(limit: 100, filter: { date_geq: $msd, date_leq: $td }) {
          count
          dimensions { modelId }
          sum { totalNeurons totalInputTokens totalOutputTokens }
        }
        aiDaily: aiInferenceAdaptiveGroups(limit: 100, filter: { date_geq: $s30d, date_leq: $td }, orderBy: [date_ASC]) {
          count
          dimensions { date }
          sum { totalNeurons }
        }
      }}
    }`, { aid, msd: monthStart, s30d: rangeStart, td: todayUtc });
    return { available: true, error: null, raw: data?.viewer?.accounts?.[0] || {} };
  } catch (err) {
    return { available: false, error: err.message, raw: {} };
  }
}

function buildDateRange(startStr, endStr) {
  const out = [];
  const cur = new Date(`${startStr}T00:00:00Z`);
  const end = new Date(`${endStr}T00:00:00Z`);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

function sumR2Ops(rows) {
  let classA = 0, classB = 0, free = 0;
  const breakdownA = [], breakdownB = [];
  for (const r of rows || []) {
    const action = r.dimensions.actionType;
    const requests = r.sum.requests;
    if (CLASS_A.has(action)) {
      classA += requests;
      breakdownA.push({ action, requests });
    } else if (CLASS_B.has(action)) {
      classB += requests;
      breakdownB.push({ action, requests });
    } else {
      free += requests;
    }
  }
  breakdownA.sort((a, b) => b.requests - a.requests);
  breakdownB.sort((a, b) => b.requests - a.requests);
  return { classA, classB, free, breakdownA, breakdownB };
}

function mapKvOps(rows) {
  const out = { read: 0, write: 0, delete: 0, list: 0 };
  for (const r of rows || []) {
    const act = r.dimensions.actionType;
    out[act] = (out[act] || 0) + r.sum.requests;
  }
  return out;
}

export async function fetchLiveUsage({ token, accountId }) {
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");

  const accountsRes = await cfRequest(token, "/accounts");
  const account = accountId
    ? accountsRes.result.find((a) => a.id === accountId) || accountsRes.result[0]
    : accountsRes.result[0];
  if (!account) throw new Error("No Cloudflare accounts accessible with this token");

  const aid = account.id;
  const zonesRes = await cfRequest(token, "/zones?per_page=50");
  const zones = zonesRes.result || [];

  const now = new Date();
  const todayUtc = now.toISOString().slice(0, 10);
  const monthStart = `${todayUtc.slice(0, 7)}-01`;
  const rangeStart = new Date(now.getTime() - 29 * 86400000).toISOString().slice(0, 10);
  const nowIso = now.toISOString();

  const [monthData, todayData, d1DailyData, dailyData, doResult, aiResult, pagesBuilds, zoneSeries, zoneDns] = await Promise.all([
    cfGraphQL(token, `query($aid: string, $ms: Time, $now: Time, $msd: Date, $td: Date) {
      viewer { accounts(filter: { accountTag: $aid }) {
        workers: workersInvocationsAdaptive(limit: 50, filter: { datetime_geq: $ms, datetime_leq: $now }) {
          sum { requests errors subrequests }
          quantiles { cpuTimeP50 cpuTimeP99 }
          dimensions { scriptName }
        }
        pages: pagesFunctionsInvocationsAdaptiveGroups(limit: 50, filter: { datetime_geq: $ms, datetime_leq: $now }) {
          sum { requests errors subrequests }
          dimensions { scriptName }
        }
        kvOps: kvOperationsAdaptiveGroups(limit: 50, filter: { date_geq: $msd, date_leq: $td }) {
          sum { requests }
          dimensions { actionType }
        }
        d1Ops: d1AnalyticsAdaptiveGroups(limit: 50, filter: { date_geq: $msd, date_leq: $td }) {
          sum { readQueries writeQueries rowsRead rowsWritten }
          dimensions { databaseId }
        }
        r2Ops: r2OperationsAdaptiveGroups(limit: 100, filter: { datetime_geq: $ms, datetime_leq: $now }) {
          sum { requests }
          dimensions { actionType bucketName }
        }
      }}
    }`, { aid, ms: `${monthStart}T00:00:00Z`, now: nowIso, msd: monthStart, td: todayUtc }),

    cfGraphQL(token, `query($aid: string, $ts: Time, $now: Time, $td: Date) {
      viewer { accounts(filter: { accountTag: $aid }) {
        workers: workersInvocationsAdaptive(limit: 50, filter: { datetime_geq: $ts, datetime_leq: $now }) {
          sum { requests errors subrequests }
          dimensions { scriptName }
        }
        pages: pagesFunctionsInvocationsAdaptiveGroups(limit: 50, filter: { datetime_geq: $ts, datetime_leq: $now }) {
          sum { requests errors subrequests }
          dimensions { scriptName }
        }
        kvOps: kvOperationsAdaptiveGroups(limit: 50, filter: { date_geq: $td, date_leq: $td }) {
          sum { requests }
          dimensions { actionType }
        }
        d1Ops: d1AnalyticsAdaptiveGroups(limit: 50, filter: { date_geq: $td, date_leq: $td }) {
          sum { readQueries writeQueries rowsRead rowsWritten }
          dimensions { databaseId }
        }
      }}
    }`, { aid, ts: `${todayUtc}T00:00:00Z`, now: nowIso, td: todayUtc }),

    cfGraphQL(token, `query($aid: string, $s: Date, $e: Date) {
      viewer { accounts(filter: { accountTag: $aid }) {
        d1Daily: d1AnalyticsAdaptiveGroups(limit: 50, filter: { date_geq: $s, date_leq: $e }, orderBy: [date_ASC]) {
          dimensions { date }
          sum { readQueries writeQueries rowsRead rowsWritten }
        }
      }}
    }`, { aid, s: monthStart, e: todayUtc }),

    cfGraphQL(token, `query($aid: string, $s30: Time, $s30d: Date, $now: Time, $td: Date) {
      viewer { accounts(filter: { accountTag: $aid }) {
        workersDaily: workersInvocationsAdaptive(limit: 200, filter: { datetime_geq: $s30, datetime_leq: $now }) {
          dimensions { date }
          sum { requests errors }
        }
        pagesDaily: pagesFunctionsInvocationsAdaptiveGroups(limit: 200, filter: { datetime_geq: $s30, datetime_leq: $now }) {
          dimensions { date }
          sum { requests errors }
        }
        kvDaily: kvOperationsAdaptiveGroups(limit: 200, filter: { date_geq: $s30d, date_leq: $td }) {
          dimensions { date actionType }
          sum { requests }
        }
        r2Daily: r2OperationsAdaptiveGroups(limit: 500, filter: { date_geq: $s30d, date_leq: $td }) {
          dimensions { date actionType }
          sum { requests }
        }
        r2Storage: r2StorageAdaptiveGroups(limit: 50, filter: { date_geq: $s30d, date_leq: $td }) {
          dimensions { date bucketName }
          max { payloadSize metadataSize objectCount }
        }
        d1Storage: d1StorageAdaptiveGroups(limit: 50, filter: { date_geq: $s30d, date_leq: $td }) {
          dimensions { date databaseId }
          max { databaseSizeBytes }
        }
        kvStorage: kvStorageAdaptiveGroups(limit: 50, filter: { date_geq: $s30d, date_leq: $td }) {
          dimensions { date namespaceId }
          max { byteCount keyCount }
        }
      }}
    }`, { aid, s30: `${rangeStart}T00:00:00Z`, s30d: rangeStart, now: nowIso, td: todayUtc }),

    fetchDurableObjectsData(token, aid, { monthStart, todayUtc, rangeStart, nowIso }),
    fetchWorkersAiData(token, aid, { monthStart, todayUtc, rangeStart }),
    fetchPagesBuilds(token, aid, monthStart),

    Promise.all(zones.map(async (z) => {
      const data = await cfGraphQL(token, `query($zid: string, $s: Date, $e: Date) {
        viewer { zones(filter: { zoneTag: $zid }) {
          httpRequests1dGroups(limit: 35, filter: { date_geq: $s, date_leq: $e }, orderBy: [date_ASC]) {
            dimensions { date }
            sum { requests cachedRequests bytes cachedBytes threats pageViews }
            uniq { uniques }
          }
        }}
      }`, { zid: z.id, s: rangeStart, e: todayUtc });
      return [z.name, data?.viewer?.zones?.[0]?.httpRequests1dGroups || []];
    })),

    Promise.all(zones.map(async (z) => {
      try {
        const res = await cfRequest(token, `/zones/${z.id}/dns_records?per_page=100`);
        return [z.name, (res.result || []).filter((r) => ["A", "AAAA", "CNAME"].includes(r.type)).map((r) => ({
          type: r.type, name: r.name, content: r.content, proxied: r.proxied,
        }))];
      } catch {
        return [z.name, []];
      }
    })),
  ]);

  const dates = buildDateRange(rangeStart, todayUtc);
  const mt = monthData?.viewer?.accounts?.[0] || {};
  const tt = todayData?.viewer?.accounts?.[0] || {};
  const ds = dailyData?.viewer?.accounts?.[0] || {};
  const d1DailyList = (d1DailyData?.viewer?.accounts?.[0]?.d1Daily || []).map((r) => ({
    date: r.dimensions.date,
    ...r.sum,
  }));

  const workersByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  for (const r of ds.workersDaily || []) {
    if (r.dimensions.date in workersByDate) workersByDate[r.dimensions.date] += r.sum.requests;
  }
  const pagesByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  for (const r of ds.pagesDaily || []) {
    if (r.dimensions.date in pagesByDate) pagesByDate[r.dimensions.date] += r.sum.requests;
  }
  const kvWriteByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  const kvReadByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  for (const r of ds.kvDaily || []) {
    const dt = r.dimensions.date;
    if (!(dt in kvWriteByDate)) continue;
    if (["write", "delete", "list"].includes(r.dimensions.actionType)) kvWriteByDate[dt] += r.sum.requests;
    else if (r.dimensions.actionType === "read") kvReadByDate[dt] += r.sum.requests;
  }
  const r2BByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  const r2AByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  for (const r of ds.r2Daily || []) {
    const dt = r.dimensions.date;
    if (!(dt in r2BByDate)) continue;
    if (CLASS_B.has(r.dimensions.actionType)) r2BByDate[dt] += r.sum.requests;
    else if (CLASS_A.has(r.dimensions.actionType)) r2AByDate[dt] += r.sum.requests;
  }

  const zoneMaps = Object.fromEntries(zoneSeries.map(([name, rows]) => [
    name,
    Object.fromEntries(rows.map((r) => [r.dimensions.date, r])),
  ]));
  const dnsMap = Object.fromEntries(zoneDns);

  const zoneSummaries = zoneSeries.map(([name, rows]) => {
    const requests30d = rows.reduce((a, r) => a + r.sum.requests, 0);
    const cachedRequests30d = rows.reduce((a, r) => a + r.sum.cachedRequests, 0);
    const bytes30d = rows.reduce((a, r) => a + r.sum.bytes, 0);
    const cachedBytes30d = rows.reduce((a, r) => a + r.sum.cachedBytes, 0);
    const threats30d = rows.reduce((a, r) => a + r.sum.threats, 0);
    const pageViews30d = rows.reduce((a, r) => a + r.sum.pageViews, 0);
    const uniques30d = rows.reduce((a, r) => a + r.uniq.uniques, 0);
    const todayRow = zoneMaps[name]?.[todayUtc];
    const zMeta = zones.find((z) => z.name === name);
    return {
      name,
      plan: zMeta?.plan?.name || "Free Website",
      requests30d,
      cachedRequests30d,
      cacheHitRate: requests30d ? Math.round((cachedRequests30d / requests30d) * 1000) / 10 : 0,
      bytes30d,
      cachedBytes30d,
      threats30d,
      pageViews30d,
      uniques30d,
      requestsToday: todayRow?.sum?.requests || 0,
      bytesToday: todayRow?.sum?.bytes || 0,
      dnsRecords: dnsMap[name] || [],
    };
  }).sort((a, b) => b.requests30d - a.requests30d);

  const latestR2 = {};
  for (const r of [...(ds.r2Storage || [])].sort((a, b) => a.dimensions.date.localeCompare(b.dimensions.date))) {
    latestR2[r.dimensions.bucketName] = {
      bucket: r.dimensions.bucketName,
      date: r.dimensions.date,
      payloadBytes: r.max.payloadSize,
      metadataBytes: r.max.metadataSize,
      totalBytes: r.max.payloadSize + r.max.metadataSize,
      objectCount: r.max.objectCount,
    };
  }

  const latestD1 = {};
  for (const r of [...(ds.d1Storage || [])].sort((a, b) => a.dimensions.date.localeCompare(b.dimensions.date))) {
    latestD1[r.dimensions.databaseId] = {
      databaseId: r.dimensions.databaseId,
      date: r.dimensions.date,
      sizeBytes: r.max.databaseSizeBytes,
    };
  }

  const latestKv = {};
  for (const r of [...(ds.kvStorage || [])].sort((a, b) => a.dimensions.date.localeCompare(b.dimensions.date))) {
    latestKv[r.dimensions.namespaceId] = {
      namespaceId: r.dimensions.namespaceId,
      date: r.dimensions.date,
      byteCount: r.max.byteCount,
      keyCount: r.max.keyCount,
    };
  }

  const wMonth = mt.workers || [];
  const pMonth = mt.pages || [];
  const wToday = tt.workers || [];
  const pToday = tt.pages || [];

  const wTodayReq = wToday.reduce((a, x) => a + x.sum.requests, 0);
  const pTodayReq = pToday.reduce((a, x) => a + x.sum.requests, 0);
  const wMonthReq = wMonth.reduce((a, x) => a + x.sum.requests, 0);
  const pMonthReq = pMonth.reduce((a, x) => a + x.sum.requests, 0);

  const topCpuWorker = [...wMonth]
    .filter((w) => w.quantiles?.cpuTimeP99 != null)
    .sort((a, b) => (b.quantiles.cpuTimeP99 || 0) - (a.quantiles.cpuTimeP99 || 0))[0];
  const cpuP50Ms = topCpuWorker?.quantiles?.cpuTimeP50 != null ? Math.round((topCpuWorker.quantiles.cpuTimeP50 / 1000) * 100) / 100 : 0;
  const cpuP99Ms = topCpuWorker?.quantiles?.cpuTimeP99 != null ? Math.round((topCpuWorker.quantiles.cpuTimeP99 / 1000) * 100) / 100 : 0;
  const cpuLeadScript = topCpuWorker?.dimensions?.scriptName || null;

  const kvMonth = mapKvOps(mt.kvOps);
  const kvToday = mapKvOps(tt.kvOps);
  const d1Month = {
    readQueries: (mt.d1Ops || []).reduce((a, x) => a + x.sum.readQueries, 0),
    writeQueries: (mt.d1Ops || []).reduce((a, x) => a + x.sum.writeQueries, 0),
    rowsRead: (mt.d1Ops || []).reduce((a, x) => a + x.sum.rowsRead, 0),
    rowsWritten: (mt.d1Ops || []).reduce((a, x) => a + x.sum.rowsWritten, 0),
  };
  const d1Today = {
    readQueries: (tt.d1Ops || []).reduce((a, x) => a + x.sum.readQueries, 0),
    writeQueries: (tt.d1Ops || []).reduce((a, x) => a + x.sum.writeQueries, 0),
    rowsRead: (tt.d1Ops || []).reduce((a, x) => a + x.sum.rowsRead, 0),
    rowsWritten: (tt.d1Ops || []).reduce((a, x) => a + x.sum.rowsWritten, 0),
  };

  const d1PeakWrite = d1DailyList.reduce((m, r) => (r.rowsWritten > m.rowsWritten ? r : m), { date: "-", rowsWritten: 0 });
  const d1PeakRead = d1DailyList.reduce((m, r) => (r.rowsRead > m.rowsRead ? r : m), { date: "-", rowsRead: 0 });
  const kvPeakDate = dates.reduce((best, d) => (kvWriteByDate[d] > kvWriteByDate[best] ? d : best), dates[0]);
  const wPeakDate = dates.reduce((best, d) => ((workersByDate[d] + pagesByDate[d]) > (workersByDate[best] + pagesByDate[best]) ? d : best), dates[0]);

  // Durable Objects aggregation
  const doRaw = doResult.raw || {};
  const doDurationByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  const doRowsReadByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  for (const r of doRaw.doDaily || []) {
    const dt = r.dimensions?.date;
    if (!(dt in doDurationByDate)) continue;
    doDurationByDate[dt] += Number(r.sum?.duration || 0);
    doRowsReadByDate[dt] += Number(r.sum?.rowsRead || 0);
  }

  const sumDoPeriodic = (rows) => ({
    durationGbS: round2((rows || []).reduce((a, r) => a + Number(r.sum?.duration || 0), 0)),
    activeTimeMs: round2((rows || []).reduce((a, r) => a + Number(r.sum?.activeTime || 0), 0) / 1000),
    rowsRead: (rows || []).reduce((a, r) => a + Number(r.sum?.rowsRead || 0), 0),
    rowsWritten: (rows || []).reduce((a, r) => a + Number(r.sum?.rowsWritten || 0), 0),
    maxWebsockets: (rows || []).reduce((m, r) => Math.max(m, Number(r.max?.activeWebsocketConnections || 0)), 0),
  });
  const doTodayPeriodic = sumDoPeriodic(doRaw.doToday);
  const doMonthPeriodic = sumDoPeriodic(doRaw.doMonth);
  const doTodayReq = (doRaw.doInvToday || []).reduce((a, r) => a + Number(r.sum?.requests || 0), 0);
  const doTodayErr = (doRaw.doInvToday || []).reduce((a, r) => a + Number(r.sum?.errors || 0), 0);
  const doMonthReq = (doRaw.doInvMonth || []).reduce((a, r) => a + Number(r.sum?.requests || 0), 0);
  const doMonthErr = (doRaw.doInvMonth || []).reduce((a, r) => a + Number(r.sum?.errors || 0), 0);

  const latestDoSql = {};
  for (const r of [...(doRaw.doSqlStorage || [])].sort((a, b) => (a.dimensions?.date || "").localeCompare(b.dimensions?.date || ""))) {
    const nsId = r.dimensions?.namespaceId;
    if (!nsId) continue;
    latestDoSql[nsId] = {
      namespaceId: nsId,
      date: r.dimensions.date,
      storedBytes: Number(r.max?.storedBytes || 0),
    };
  }

  const doNsMap = {};
  const ensureDoNs = (nsId) => {
    const key = nsId || "unknown";
    if (!doNsMap[key]) {
      doNsMap[key] = {
        namespaceId: key,
        scriptName: null,
        monthDurationGbS: 0,
        monthRowsRead: 0,
        monthRowsWritten: 0,
        monthRequests: 0,
        storedBytes: latestDoSql[key]?.storedBytes || 0,
      };
    }
    return doNsMap[key];
  };
  for (const r of doRaw.doMonth || []) {
    const ns = ensureDoNs(r.dimensions?.namespaceId);
    ns.monthDurationGbS = round2(ns.monthDurationGbS + Number(r.sum?.duration || 0));
    ns.monthRowsRead += Number(r.sum?.rowsRead || 0);
    ns.monthRowsWritten += Number(r.sum?.rowsWritten || 0);
  }
  for (const r of doRaw.doInvMonth || []) {
    const ns = ensureDoNs(r.dimensions?.namespaceId || r.dimensions?.scriptName);
    if (r.dimensions?.scriptName && !ns.scriptName) ns.scriptName = r.dimensions.scriptName;
    ns.monthRequests += Number(r.sum?.requests || 0);
  }
  for (const entry of Object.values(latestDoSql)) {
    const ns = ensureDoNs(entry.namespaceId);
    ns.storedBytes = entry.storedBytes;
  }
  const doNamespaces = Object.values(doNsMap).sort(
    (a, b) => b.monthDurationGbS - a.monthDurationGbS || b.monthRowsRead - a.monthRowsRead || b.monthRequests - a.monthRequests,
  );
  const doTotalBytes = Object.values(latestDoSql).reduce((a, x) => a + x.storedBytes, 0);

  const doPeakDurDate = dates.reduce((best, d) => (doDurationByDate[d] > doDurationByDate[best] ? d : best), dates[0]);
  const doPeakReadDate = dates.reduce((best, d) => (doRowsReadByDate[d] > doRowsReadByDate[best] ? d : best), dates[0]);
  const durableObjects = {
    available: doResult.available,
    error: doResult.error,
    today: { ...doTodayPeriodic, requests: doTodayReq, errors: doTodayErr },
    month: { ...doMonthPeriodic, requests: doMonthReq, errors: doMonthErr },
    peakDurationDay: doDurationByDate[doPeakDurDate] > 0
      ? { date: doPeakDurDate, durationGbS: round2(doDurationByDate[doPeakDurDate]) }
      : { date: "-", durationGbS: 0 },
    peakReadDay: doRowsReadByDate[doPeakReadDate] > 0
      ? { date: doPeakReadDate, rowsRead: doRowsReadByDate[doPeakReadDate] }
      : { date: "-", rowsRead: 0 },
    namespaces: doNamespaces,
    totalBytes: doTotalBytes,
  };

  // Workers AI aggregation
  const aiRaw = aiResult.raw || {};
  const aiNeuronsByDate = Object.fromEntries(dates.map((d) => [d, 0]));
  for (const r of aiRaw.aiDaily || []) {
    const dt = r.dimensions?.date;
    if (!(dt in aiNeuronsByDate)) continue;
    aiNeuronsByDate[dt] += Number(r.sum?.totalNeurons || 0);
  }

  const sumAi = (rows) => ({
    neurons: round2((rows || []).reduce((a, r) => a + Number(r.sum?.totalNeurons || 0), 0)),
    requests: (rows || []).reduce((a, r) => a + Number(r.count || 0), 0),
    inputTokens: Math.round((rows || []).reduce((a, r) => a + Number(r.sum?.totalInputTokens || 0), 0)),
    outputTokens: Math.round((rows || []).reduce((a, r) => a + Number(r.sum?.totalOutputTokens || 0), 0)),
  });
  const aiModelMap = {};
  for (const r of aiRaw.aiMonth || []) {
    const id = r.dimensions?.modelId || "unknown";
    if (!aiModelMap[id]) {
      aiModelMap[id] = { modelId: id, monthNeurons: 0, requests: 0, inputTokens: 0, outputTokens: 0 };
    }
    aiModelMap[id].monthNeurons = round2(aiModelMap[id].monthNeurons + Number(r.sum?.totalNeurons || 0));
    aiModelMap[id].requests += Number(r.count || 0);
    aiModelMap[id].inputTokens += Math.round(Number(r.sum?.totalInputTokens || 0));
    aiModelMap[id].outputTokens += Math.round(Number(r.sum?.totalOutputTokens || 0));
  }
  const aiModels = Object.values(aiModelMap).sort((a, b) => b.monthNeurons - a.monthNeurons || b.requests - a.requests);
  const aiPeakDate = dates.reduce((best, d) => (aiNeuronsByDate[d] > aiNeuronsByDate[best] ? d : best), dates[0]);
  const workersAi = {
    available: aiResult.available,
    error: aiResult.error,
    today: sumAi(aiRaw.aiToday),
    month: sumAi(aiRaw.aiMonth),
    peakDay: aiNeuronsByDate[aiPeakDate] > 0
      ? { date: aiPeakDate, neurons: round2(aiNeuronsByDate[aiPeakDate]) }
      : { date: "-", neurons: 0 },
    models: aiModels,
  };

  const dailySeries = dates.map((d) => {
    const zSum = zoneSummaries.reduce((acc, z) => {
      const s = zoneMaps[z.name]?.[d]?.sum || {};
      return {
        requests: acc.requests + (s.requests || 0),
        cached: acc.cached + (s.cachedRequests || 0),
        bytes: acc.bytes + (s.bytes || 0),
      };
    }, { requests: 0, cached: 0, bytes: 0 });
    return {
      date: d,
      zoneRequests: zSum.requests,
      zoneCached: zSum.cached,
      zoneBytes: zSum.bytes,
      workersRequests: workersByDate[d] + pagesByDate[d],
      workersOnly: workersByDate[d],
      pagesOnly: pagesByDate[d],
      kvWrites: kvWriteByDate[d],
      kvReads: kvReadByDate[d],
      r2ClassB: r2BByDate[d],
      r2ClassA: r2AByDate[d],
      doDurationGbS: round2(doDurationByDate[d]),
      doRowsRead: doRowsReadByDate[d],
      aiNeurons: round2(aiNeuronsByDate[d]),
    };
  });

  const r2Buckets = Object.values(latestR2);
  const d1Dbs = Object.values(latestD1);
  const kvNamespaces = Object.values(latestKv).sort((a, b) => b.byteCount - a.byteCount);

  const unusedServices = [];
  const aiHasUsage = workersAi.month.neurons > 0 || workersAi.month.requests > 0 || workersAi.peakDay.neurons > 0;
  const doHasUsage =
    durableObjects.month.durationGbS > 0 ||
    durableObjects.month.rowsRead > 0 ||
    durableObjects.month.rowsWritten > 0 ||
    durableObjects.month.requests > 0 ||
    durableObjects.totalBytes > 0 ||
    durableObjects.peakDurationDay.durationGbS > 0 ||
    durableObjects.peakReadDay.rowsRead > 0;
  if (workersAi.available && !aiHasUsage) unusedServices.push("Workers AI");
  if (durableObjects.available && !doHasUsage) unusedServices.push("Durable Objects");
  unusedServices.push("Queues", "Vectorize", "Analytics Engine", "Stream", "Images", "Tunnels");

  return {
    meta: {
      fetchedAt: nowIso,
      accountId: aid,
      accountName: account.name,
      monthStart,
      todayUtc,
      rangeStart,
      source: "live-api",
      unusedServices,
    },
    workers: {
      todayRequests: wTodayReq + pTodayReq,
      todayWorkers: wTodayReq,
      todayPages: pTodayReq,
      monthRequests: wMonthReq + pMonthReq,
      peakDay: { date: wPeakDate, requests: workersByDate[wPeakDate] + pagesByDate[wPeakDate] },
      cpuP50Ms,
      cpuP99Ms,
      cpuLeadScript,
      scripts: [
        ...wMonth.map((x) => ({ name: x.dimensions.scriptName, type: "Worker", monthRequests: x.sum.requests, errors: x.sum.errors, subrequests: x.sum.subrequests })),
        ...pMonth.map((x) => ({ name: x.dimensions.scriptName, type: "Pages Function", monthRequests: x.sum.requests, errors: x.sum.errors, subrequests: x.sum.subrequests })),
      ],
    },
    kv: {
      today: kvToday,
      month: kvMonth,
      peakWriteDay: { date: kvPeakDate, writes: kvWriteByDate[kvPeakDate] },
      namespaces: kvNamespaces,
      totalBytes: kvNamespaces.reduce((a, x) => a + x.byteCount, 0),
      totalKeys: kvNamespaces.reduce((a, x) => a + x.keyCount, 0),
    },
    d1: {
      today: d1Today,
      month: d1Month,
      peakWriteDay: { date: d1PeakWrite.date, rowsWritten: d1PeakWrite.rowsWritten },
      peakReadDay: { date: d1PeakRead.date, rowsRead: d1PeakRead.rowsRead },
      dailyMonth: d1DailyList,
      databases: d1Dbs,
      totalBytes: d1Dbs.reduce((a, x) => a + x.sizeBytes, 0),
    },
    r2: {
      month: sumR2Ops(mt.r2Ops),
      buckets: r2Buckets,
      totalBytes: r2Buckets.reduce((a, x) => a + x.totalBytes, 0),
      totalObjects: r2Buckets.reduce((a, x) => a + x.objectCount, 0),
    },
    durableObjects,
    workersAi,
    pagesBuilds,
    zones: zoneSummaries,
    dailySeries,
  };
}
