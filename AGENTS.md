# AGENTS.md

Instructions for AI coding agents (Claude Code, Antigravity, Codex, Cursor, Gemini CLI) working in this repository.

## Overview

`cloudflare-usage-dashboard` is a zero-dependency Node 20+ local web app that queries Cloudflare's GraphQL Analytics and REST APIs using a read-only API token and displays free-tier quota utilization.

## Key Files

- `server.mjs` — Local `node:http` server (`127.0.0.1:4173`), serves static UI from `public/` and `/api/usage`, `POST /api/refresh`.
- `lib/cloudflare.mjs` — Cloudflare GraphQL Analytics + REST API client and quota aggregator.
- `lib/refresh.mjs` — CLI entrypoint (`npm run refresh`) writing snapshots to `data/usage.json`.
- `public/app.js`, `public/index.html`, `public/styles.css` — Vanilla JS dashboard and inline SVG 30-day charts.
- `data/usage.json` — Bundled anonymized sample snapshot (overwritten locally when refreshed with a live token).
- `skills/cloudflare-usage-dashboard/SKILL.md` — Installable Agent Skill definition.

## Rules

- Keep the project **zero npm dependencies** (standard Node 20+ built-ins and vanilla browser JS/CSS/SVG only).
- Never commit `.env` or real account IDs, emails, origin IPs, or personal domains into `data/usage.json` or source files.
- Always use read-only Cloudflare API scopes only.
- Keep all `*.md` files (`README.md`, `AGENTS.md`, `skills/cloudflare-usage-dashboard/SKILL.md`) updated whenever tracked services, quotas, API scopes, or workflows change.
- Follow [`heydamir/unslop`](https://github.com/heydamir/unslop) design guidelines for any UI or design change (quiet neutral surfaces, restrained semantic accent, consistent spacing and grid balance, concise domain-driven copy, zero AI visual slop).
- Validate edits with:
  ```bash
  node --check server.mjs && node --check lib/cloudflare.mjs && node --check lib/refresh.mjs && node --check public/app.js
  ```
