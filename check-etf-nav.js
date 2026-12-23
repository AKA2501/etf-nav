#!/usr/bin/env node
"use strict";

/*
 * ETF watchlist monitor. Ranking matches Equity ETF Shop, cells A3:F109.
 * Original ETF feed / Telegram project: sachin5678/etf-nav-alert.
 * This version ranks the fixed watchlist using historical NSE closing prices.
 */
const watchlist = require("./watchlist.json");
const {
  sleep, istDate, snapshotEligibility, fetchEtfs, collectHistory,
} = require("./lib/market-data");
const { quoteMap, rankEtfs, formatReport } = require("./lib/ranking");

function flag(name) {
  return ["1", "true"].includes(String(process.env[name] || "").toLowerCase());
}

function intEnv(name, fallback, min, max) {
  if (process.env[name] == null || process.env[name] === "") return fallback;
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(name + " must be an integer between " + min + " and " + max);
  }
  return value;
}

function config() {
  const phase = (process.env.MARKET_PHASE || "MANUAL").toUpperCase();
  if (!["OPEN", "CLOSE", "MANUAL"].includes(phase)) throw new Error("Invalid MARKET_PHASE");
  return {
    phase,
    dryRun: flag("DRY_RUN") || process.argv.includes("--dry-run"),
    staleOk: flag("STALE_OK") || process.argv.includes("--stale-ok"),
    confirmSeconds: intEnv("CONFIRM_SECONDS", phase === "OPEN" ? 60 : 0, 0, 300),
    snapshotAttempts: intEnv("SNAPSHOT_ATTEMPTS", 4, 1, 10),
    snapshotRetrySeconds: intEnv("SNAPSHOT_RETRY_SECONDS", 20, 0, 120),
    maxOpenAgeSeconds: intEnv("MAX_OPEN_AGE_SECONDS", 300, 60, 3600),
  };
}

async function getUsableSnapshot(cfg, options = {}) {
  const fetchSnapshot = options.fetchSnapshot || fetchEtfs;
  const wait = options.wait || sleep;
  const now = options.now || (() => new Date());
  const log = options.log || console.log;
  for (let i = 1; i <= cfg.snapshotAttempts; i++) {
    const snapshot = await fetchSnapshot();
    const check = snapshotEligibility(snapshot, cfg.phase, {
      now: now(), staleOk: cfg.staleOk, maxOpenAgeSeconds: cfg.maxOpenAgeSeconds,
    });
    if (check.ok && (options.afterMillis == null || check.stamp.millis > options.afterMillis)) {
      return { snapshot, stamp: check.stamp };
    }
    log("Snapshot " + i + "/" + cfg.snapshotAttempts + ": " +
      (check.ok ? "Opening confirmation timestamp has not advanced" : check.reason));
    if (i < cfg.snapshotAttempts) await wait(cfg.snapshotRetrySeconds * 1000);
  }
  return null;
}

function validSymbols(snapshot) {
  return new Set([...quoteMap(snapshot)].filter(([, quote]) => quote.cmp != null).map(([symbol]) => symbol));
}

async function sendReport(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required");
  let response;
  try {
    response = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: message, link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error("Telegram connection failed");
  }
  const body = await response.json();
  if (!response.ok || !body.ok) throw new Error("Telegram sendMessage failed: " + (body.description || response.status));
  console.log("Telegram message " + body.result.message_id + " sent.");
}

async function run(cfg = config(), dependencies = {}) {
  const latestHistory = dependencies.collectHistory || collectHistory;
  const wait = dependencies.wait || sleep;
  const now = dependencies.now || (() => new Date());
  const send = dependencies.send || sendReport;
  const log = dependencies.log || console.log;
  const initial = await getUsableSnapshot(cfg, { ...dependencies, now });
  if (!initial) {
    log("No eligible market snapshot. No alert sent (holiday, stale feed or unavailable session).");
    return { skipped: true };
  }
  let { snapshot, stamp } = initial;
  const stale = stamp.day !== istDate(now());
  const symbols = validSymbols(snapshot);
  log("Snapshot " + snapshot.timestamp + " | NAV date " + (snapshot.navDate || "N/A") +
    " | NSE rows " + snapshot.data.length + " | watchlist prices " + symbols.size + "/" + watchlist.length);
  if (!quoteMap(snapshot).size) throw new Error("NSE feed did not contain any configured watchlist ETF");

  // Use the last 20 official daily closes within the reference sheet's 60-day
  // window. At opening today cannot be included; at closing use today's
  // finalized archive only if it is already available, never a partial price.
  const includeToday = cfg.phase !== "OPEN" && stamp.minutes >= 930;
  const historicalOptions = { includeToday, lookback: 60, required: 20 };
  const confirm = cfg.phase === "OPEN" && !stale && cfg.confirmSeconds > 0;
  const historyTask = latestHistory(symbols, stamp.day, historicalOptions);
  const [fetched] = await Promise.all([historyTask, confirm ? wait(cfg.confirmSeconds * 1000) : Promise.resolve()]);
  const history = fetched.history;
  log("Historical archives read: " + fetched.archives + "; missing dates: " + fetched.missing);
  if (symbols.size && !fetched.archives) throw new Error("No historical Bhavcopy archives available; unable to rank");

  if (confirm) {
    const confirmed = await getUsableSnapshot(cfg, { ...dependencies, now, afterMillis: stamp.millis });
    if (!confirmed || confirmed.stamp.day !== stamp.day) {
      throw new Error("Opening confirmation failed; no unconfirmed Telegram ranking sent");
    }
    snapshot = confirmed.snapshot;
    stamp = confirmed.stamp;
    // Include any ETF that became measurable in the second feed, without using
    // the first snapshot's prices or imposing a persistence/discount filter.
    const extra = new Set([...validSymbols(snapshot)].filter((symbol) => !history.has(symbol)));
    if (extra.size) {
      const added = await latestHistory(extra, stamp.day, historicalOptions);
      for (const [symbol, records] of added.history) history.set(symbol, records);
    }
  }

  const ranked = rankEtfs(snapshot, history, watchlist, 10);
  log("Ranked " + ranked.rankedCount + "/" + ranked.referenceCount + " ETFs");
  for (const row of ranked.unavailable) log("Skipped " + row.symbol + ": " + row.reason);
  const report = formatReport(ranked, snapshot, cfg.phase, { stale });
  if (cfg.dryRun) {
    log("--- DRY RUN: no Telegram message sent ---\n" + report);
  } else {
    await send(report);
  }
  return { ...ranked, report };
}

if (require.main === module) {
  run().catch((err) => {
    console.error("FAILED:", err.message);
    // Errors are visible in the execution log. Never issue a misleading
    // financial report or send a real notification from a dry run.
    process.exitCode = 1;
  });
}

module.exports = { config, getUsableSnapshot, run };
