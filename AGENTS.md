# AGENTS.md

Instructions for AI coding agents (Claude Code, Antigravity, Codex, Cursor, Gemini CLI) working in this repository.

## Overview

`cloudflare-usage-dashboard` is a zero-dependency Node 20+ local web app that queries Cloudflare's GraphQL Analytics and REST APIs using a read-only API token and displays free-tier quota utilization.

## Key Files

- `server.mjs` — Local `node:http` server (`127.0.0.1:4173`), serves static UI from `public/`, `/lib/burn-rate.mjs`, `/api/usage`, `POST /api/refresh`, and runs an optional in-process periodic odometer poller (`POLL_INTERVAL_MINUTES`, default `15`).
- `lib/cloudflare.mjs` — Cloudflare GraphQL Analytics (including last-hour lookbacks) + Pages/Zone REST API client and quota aggregator.
- `lib/burn-rate.mjs` — Pure, zero-dependency SRE burn-rate forecaster (shared by Node and browser) computing normalized burn rate, last-hour pace with poll-gap handling, weekday/weekend `p10`/`p50`/`p90` remaining projections, and exhaustion ETAs.
- `lib/history.mjs` — Local-first atomic JSON odometer store (`data/history.json`, gitignored) keyed by account ID with 90-day rolling compaction.
- `lib/refresh.mjs` — CLI entrypoint (`npm run refresh`, optional `--fail-on-critical`) updating `data/usage.json` and `data/history.json` and printing burn-rate alerts.
- `public/app.js`, `public/index.html`, `public/styles.css` — Vanilla JS dashboard, burn-rate alert banner, urgency-ranked headroom, and inline SVG 30-day charts.
- `lib/sample-usage.json` — Bundled read-only anonymized sample snapshot used until a live refresh creates `data/usage.json`.
- `data/` (gitignored) — Local runtime state (`data/usage.json` and `data/history.json`) created on live refresh; never committed.
- `test/burn-rate.test.mjs` — Zero-dependency `node --test` unit test suite for burn-rate math, rollover, poll gaps, and history compaction.
- `skills/cloudflare-usage-dashboard/SKILL.md` — Installable Agent Skill definition.

## Rules

- Keep the project **zero npm dependencies** (standard Node 20+ built-ins and vanilla browser JS/CSS/SVG only).
- Never commit `.env`, `data/`, or real account IDs, emails, origin IPs, or personal domains into `lib/sample-usage.json` or source files.
- Always use read-only Cloudflare API scopes only.
- Keep all `*.md` files (`README.md`, `AGENTS.md`, `skills/cloudflare-usage-dashboard/SKILL.md`) updated whenever tracked services, quotas, API scopes, or workflows change.
- Follow [`heydamir/unslop`](https://github.com/heydamir/unslop) design guidelines for any UI or design change (quiet neutral surfaces, restrained semantic accent, consistent spacing and grid balance, concise domain-driven copy, zero AI visual slop).
- Validate edits with:
  ```bash
  node --check server.mjs && node --check lib/cloudflare.mjs && node --check lib/burn-rate.mjs && node --check lib/history.mjs && node --check lib/refresh.mjs && node --check public/app.js && npm test
  ```
