---
name: cloudflare-usage-dashboard
description: >-
  Check Cloudflare free-tier usage and headroom, pull live snapshots from the
  Cloudflare GraphQL Analytics and Pages APIs, or launch the local Cloudflare
  Usage Dashboard. Use when the user asks how close their Cloudflare account is
  to free-tier limits, wants to inspect Workers, Pages (Functions and monthly
  builds), Durable Objects, Workers AI, KV, D1, R2, or Zone quotas, or wants to
  run or extend the local usage dashboard.
---

# Cloudflare Usage Dashboard Skill

Use this skill to inspect a user's Cloudflare free-tier usage, refresh live
quota snapshots, or run the local dashboard on `http://127.0.0.1:4173`.

## Prerequisites

- **Node.js 20+** (zero npm dependencies; no `npm install` required).
- **Read-only Cloudflare API token** (only required for live data; sample data
  works out of the box) with scopes:
  - Account -> Account Analytics -> Read
  - Account -> Cloudflare Pages -> Read (optional, for monthly Pages builds)
  - Zone -> Analytics -> Read
  - Zone -> Zone -> Read
  - Zone -> DNS -> Read

## Workflow

### 1. Locate or clone the repository

If you are not already inside the `cloudflare-usage-dashboard` directory:

```bash
git clone https://github.com/royalsportsdev/cloudflare-usage-dashboard.git
cd cloudflare-usage-dashboard
```

Verify Node 20+:

```bash
node -v
```

### 2. Configure read-only credentials (for live usage)

Never print, log, or commit `CLOUDFLARE_API_TOKEN`.

- Check if `.env` already exists in the repo root.
- If missing and the user wants live metrics, ask the user to copy
  `.env.example` to `.env` and set `CLOUDFLARE_API_TOKEN` (and optionally
  `CLOUDFLARE_ACCOUNT_ID`; it auto-detects the first accessible account if
  omitted).
- If no token is configured yet, you can still run the dashboard with the
  bundled sample snapshot in `data/usage.json`.

### 3. Refresh live metrics via CLI

Pull fresh data from Cloudflare's GraphQL Analytics and REST APIs into
`data/usage.json`:

```bash
npm run refresh
```

### 4. Summarize free-tier headroom (CLI / chat answer)

Read `data/usage.json` and report the tightest quotas first against Cloudflare's
free-tier caps:

- **Workers & Pages Functions:** shared `100,000` requests/day (UTC), `10 ms` CPU time/request (check `workers.cpuP99Ms`)
- **Cloudflare Pages Builds:** `500` Git builds/month (Direct Uploads exempt; requires optional `Cloudflare Pages -> Read` scope)
- **Durable Objects:** `13,000 GB-s`/day duration, `5,000,000` SQLite rows read/day, `100,000` SQLite rows written/day, `5 GB` SQLite storage
- **Workers AI:** `10,000` neurons/day (UTC)
- **Workers KV:** `100,000` reads/day, `1,000` writes + deletes + lists/day (UTC), `1 GB` total storage
- **D1:** `5,000,000` rows read/day, `100,000` rows written/day (UTC), `5 GB` account storage (`500 MB`/DB)
- **R2:** `10,000,000` Class B reads/month, `1,000,000` Class A writes & lists/month, `10 GB` storage
- **Zones:** 30-day requests, cache hit rate, bandwidth, threats, and routed DNS targets

Flag any quota >= 50% as **Watch** and >= 80% as **Tight**.

### 5. Launch the local dashboard (optional)

Start the zero-dependency HTTP server:

```bash
npm start
```

Open `http://localhost:4173`. Clicking **Refresh** triggers `POST /api/refresh`
to pull a new live snapshot when `CLOUDFLARE_API_TOKEN` is set in `.env`.

## Extending to More Cloudflare Services

When adding another Cloudflare service to the dashboard:

1. Add the GraphQL Analytics or read-only REST query and aggregation in `lib/cloudflare.mjs`.
2. Add the free-tier limit constants and quota rows in `public/app.js` (`LIMITS`, `buildQuotas`, `renderServices`, and `renderStayFree`), following `heydamir/unslop` design guidelines.
3. Update the sample payload in `data/usage.json` with anonymized, internally consistent demo figures.
4. Keep all `*.md` docs (`README.md`, `AGENTS.md`, and `skills/cloudflare-usage-dashboard/SKILL.md`) and `.env.example` in sync.
5. Validate syntax with `node --check server.mjs lib/cloudflare.mjs lib/refresh.mjs public/app.js`.
