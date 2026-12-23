# ETF NAV Monitor

A twice-daily Telegram report ranking the fixed ETF universe from the
[Equity ETF Shop reference sheet](https://docs.google.com/spreadsheets/d/14y2i6c9Z8zTXd9OENkFP1uWpOqRmIAxFsBeo5wfCkO8/edit?gid=431328683#gid=431328683).

This project builds on the original [ETF NAV Alert by sachin5678](https://github.com/sachin5678/etf-nav-alert).
The original Git authorship is retained. The current ranking and historical-price
pipeline are a new implementation. Confirm permission for redistribution of the
original project and respect the source data providers' terms.

## How it works

- **Fixed reference universe:** all 107 unique ETF codes and underlying assets
  from rows A3:B109, stored in watchlist.json. No additional ETFs, turnover
  threshold, category filter, or minimum discount threshold is applied.
- Fetch current NSE ETF market-watch data: CMP (last traded price), declared NAV,
  indicative NAV, traded volume, and traded value.
- Fetch official NSE CM UDiFF daily Bhavcopy archives for historical closing
  prices over the previous 60 calendar days. The latest 20 available distinct
  daily closes for each ETF form its 20-day moving average. Opening uses only
  prior completed dates; closing includes today's final Bhavcopy if available.
- Compute difference = CMP - 20 DMA, and percentage = difference / 20 DMA * 100.
  Ascending raw percentage determines the rank, with original watchlist order
  breaking ties. Even a positive deviation can appear in the top 10.
- Skip symbols with missing CMP or fewer than 20 closes. Log their symbols and
  reason in Actions, not Telegram. Do not substitute other ETF symbols.
- Send only the top 10 ranked names (or fewer if fewer are rankable), including
  CMP, 20 DMA, absolute and percentage gaps, NAV, iNAV, CMP vs iNAV,
  iNAV vs NAV, traded volume, traded value and last DMA observation date.

NAV and iNAV do **not** determine rank. They may be unavailable or stale,
especially for international ETFs, and are shown as N/A when missing.
The ranking describes a price-to-moving-average relationship; it is not a
valuation, trading recommendation or execution engine. Last-traded prices
may differ from executable quotes.

## Schedule

| Report | IST | UTC cron |
| --- | --- | --- |
| Market opening | 09:15 Mon-Fri | 45 3 * * 1-5 |
| Market closing | 15:30 Mon-Fri | 0 10 * * 1-5 |

The opening report waits at least 60 seconds for a fresh second snapshot and
ranks that final snapshot. Closing uses one eligible closing snapshot.
GitHub may queue scheduled jobs; delivery is not guaranteed at the exact minute.
The snapshot must belong to the current IST day, and the opening/closing
timestamp must be within/after the relevant session respectively. A stale
snapshot or unavailable session is not sent. Special weekend sessions are not
automatically scheduled. In public repositories, GitHub may disable scheduled
workflows after 60 days without repository activity.

Do not run the old external cron-job.org schedules alongside this workflow.

## Setup

1. On GitHub, open Settings -> Secrets and variables -> Actions and add
   TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID as repository secrets.
2. Open Actions, choose ETF watchlist alerts and enable it if prompted.
3. Manually run the workflow with phase MANUAL and dry_run checked to preview
   the report. On weekends/holidays, allow stale_ok only for manual testing.
4. Uncheck dry_run to send a real Telegram test when data is available.

No npm install is needed. Node.js 22.9+ is required for the local env-file flag.

## Local commands (PowerShell)

Copy-Item .env.example .env

# Fill in .env privately, then run:
npm test
npm run preview
npm run preview:stale
npm start

The dry runs never contact Telegram. Errors fail the run and are visible in the
console or Actions logs rather than sending an inaccurate ranking.

## Data sources and limits

- Live market snapshot:
  https://www.nseindia.com/market-data/exchange-traded-funds-etf
- Historical closes:
  https://www.nseindia.com/all-reports
  (CM-UDiFF Common Bhavcopy Final ZIP)
- Reference watchlist and rank formula: Equity ETF Shop, A3:I109.

Historical data comes from NSE's published closing prices rather than GOOGLEFINANCE.
The feed and archive endpoints are website data interfaces, not guaranteed
stable APIs. HTTP access failure, changed schema, symbol changes, corporate
actions and delayed or missing data can prevent exact parity with the sheet.
NSE raw closes are not retroactively corporate-action-adjusted here. If an ETF
has recently split or changed symbol, investigate the history and adjust the
watchlist deliberately rather than trusting the apparent rank.

Archives are cached under .cache/bhavcopy (ignored by Git); GitHub Actions
restores the cache to reduce repeat download requests. Missing archives are
not cached. No trading orders, broker access or Telegram token is stored in Git.
