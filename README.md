# Cloudflare Usage Dashboard

A calm, zero-dependency usage dashboard tracking how close your Cloudflare services are to their free-tier limits. 

![image](./assets/poster.png)

## Run locally

```bash
npm start
```

Open `http://localhost:4173`. It immediately renders the sample snapshot in `data/usage.json` (and switches to your live metrics once refreshed via Cloudflare GraphQL Analytics).

## Live refresh setup

To pull fresh data whenever you click **Refresh** or run `npm run refresh`:

1. Create a read-only Cloudflare API token with:
   - Account → Account Analytics → Read
   - Zone → Analytics → Read
   - Zone → Zone → Read
   - Zone → DNS → Read
2. Copy `.env.example` to `.env` and fill in `CLOUDFLARE_API_TOKEN`.
3. Restart `npm start` or run `npm run refresh`.

## What is tracked

- **Workers & Pages Functions:** shared 100,000 requests/day pool and 10 ms CPU time limit (P50 & P99)
- **Workers KV:** 100,000 reads/day, 1,000 writes/deletes/lists per day, and 1 GB total storage
- **D1:** 5M rows read/day, 100,000 rows written/day, and 5 GB account storage (500 MB per DB)
- **R2:** 10M Class B reads/month, 1M Class A writes/lists per month, and 10 GB storage (zero egress fees)
- **Zones:** traffic, bandwidth, cache hit rate, threats, and DNS targets across all accessible zones
