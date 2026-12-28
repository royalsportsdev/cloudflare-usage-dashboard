# Cloudflare Usage Dashboard

A calm, zero-dependency usage dashboard tracking how close your Cloudflare services are to their free-tier limits. 

![image](./assets/poster.png)

## Run locally

```bash
npm start
```

Open `http://localhost:4173`. It immediately renders the bundled sample snapshot in `lib/sample-usage.json` and switches to your live metrics in `data/usage.json` (gitignored) once refreshed via Cloudflare GraphQL Analytics.

## Live refresh setup

To pull fresh data whenever you click **Refresh** or run `npm run refresh`:

1. Create a read-only Cloudflare API token with:
   - Account → Account Analytics → Read
   - Account → Cloudflare Pages → Read *(optional; enables monthly Pages build tracking—skipped gracefully if omitted)*
   - Zone → Analytics → Read
   - Zone → Zone → Read
   - Zone → DNS → Read
2. Copy `.env.example` to `.env` and fill in `CLOUDFLARE_API_TOKEN`.
3. Restart `npm start` or run `npm run refresh`.
   - While `npm start` is running with a token configured, an in-process periodic poller refreshes every `15` minutes (`POLL_INTERVAL_MINUTES=15`, set `0` to disable) and appends local odometer snapshots to `data/history.json` (gitignored).
   - For OS cron alerting, pass `--fail-on-critical` (`npm run refresh -- --fail-on-critical`) to exit with status `2` whenever a resettable quota hits critical or exhausted burn rate.

## Burn-rate forecasting

![Burn-rate alerts and urgency-ranked headroom](./assets/burn-rate-forecaster.jpg)

Inspired by SRE multi-window burn-rate alerting, the local-first forecaster ranks resettable daily and monthly quotas by **urgency** rather than raw percent consumed:

- **Normalized burn rate (`1.0x` = steady pace to reset):** Consuming 70% in hour 1 (`16.8x` burn, projected dry in ~26m) triggers a **Critical** alert, while having 20% left in hour 23 (`0.8x` burn, projected safe through reset) stays **On track**.
- **Last-hour burn rate (`%/hr` and `units/hr`):** Combines live Cloudflare 1-hour GraphQL/Pages lookbacks (clamped to the current UTC reset window) with local odometer deltas in `data/history.json`, handling UTC rollovers and missed poll gaps without false spikes.
- **Weekday vs. weekend `p10`/`p50`/`p90` forecast:** Learns separate weekday and weekend usage distributions from 30-day history and local polls to project remaining quota at reset and estimated exhaustion time.
- **Static limits stay static:** Workers CPU P99 latency and storage byte limits use threshold alerts instead of reset-window burn math.

## What is tracked

- **Workers & Pages Functions:** shared 100,000 requests/day pool and 10 ms CPU time limit (P50 & P99)
- **Cloudflare Pages Builds:** 500 Git-triggered builds/month (Direct Uploads and skipped commits counted separately as exempt; requires optional `Cloudflare Pages → Read` scope)
- **Durable Objects:** 13,000 GB-s/day compute duration, 5M SQLite rows read/day, 100,000 SQLite rows written/day, and 5 GB SQLite storage
- **Workers AI:** 10,000 neurons/day (UTC) with per-model breakdown
- **Workers KV:** 100,000 reads/day, 1,000 writes/deletes/lists per day, and 1 GB total storage
- **D1:** 5M rows read/day, 100,000 rows written/day, and 5 GB account storage (500 MB per DB)
- **R2:** 10M Class B reads/month, 1M Class A writes/lists per month, and 10 GB storage (zero egress fees)
- **Zones:** traffic, bandwidth, cache hit rate, threats, and DNS targets across all accessible zones

## Use as an Agent Skill or Plugin (Claude Code, Antigravity, Codex, Cursor)

This repo ships with a cross-agent skill at [`skills/cloudflare-usage-dashboard/SKILL.md`](./skills/cloudflare-usage-dashboard/SKILL.md), plugin manifests (`plugin.json` and `.claude-plugin/plugin.json`), and [`AGENTS.md`](./AGENTS.md).

- **Universal Skills CLI (Claude Code, Codex, Antigravity, Cursor):**
  ```bash
  npx skills add royalsportsdev/cloudflare-usage-dashboard
  ```
- **Manual single-file install** — copy `skills/cloudflare-usage-dashboard/SKILL.md` into your agent's skills folder:
  - Claude Code: `~/.claude/skills/cloudflare-usage-dashboard/SKILL.md`
  - Antigravity (AGY): `~/.gemini/config/skills/cloudflare-usage-dashboard/SKILL.md`
  - Codex: `~/.codex/skills/cloudflare-usage-dashboard/SKILL.md`

## License

[MIT](./LICENSE)
