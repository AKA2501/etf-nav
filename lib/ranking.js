"use strict";

const { number } = require("./market-data");
const watchlist = require("../watchlist.json");

const positive = (value) => {
  const parsed = number(value);
  return parsed != null && parsed > 0 ? parsed : null;
};
const nonnegative = (value) => {
  const parsed = number(value);
  return parsed != null && parsed >= 0 ? parsed : null;
};
const relativePct = (value, base) => value != null && base != null && base > 0 ? (value - base) / base * 100 : null;

function quoteMap(snapshot, references = watchlist) {
  const allowed = new Set(references.map((entry) => entry.symbol));
  const quotes = new Map();
  for (const row of snapshot.data) {
    const symbol = String(row.symbol || "").trim().toUpperCase();
    if (!allowed.has(symbol)) continue;
    const quote = {
      symbol,
      cmp: positive(row.lastPrice),
      nav: positive(row.nav),
      inav: positive(row.inav),
      turnover: nonnegative(row.totalTradedValue),
      volume: nonnegative(row.totalTradedVolume),
    };
    const existing = quotes.get(symbol);
    if (!existing || (quote.cmp != null && existing.cmp == null) ||
        ((quote.cmp != null) === (existing.cmp != null) && (quote.turnover || 0) > (existing.turnover || 0))) {
      quotes.set(symbol, quote);
    }
  }
  return quotes;
}

function rankEtfs(snapshot, history, references = watchlist, limit = 10) {
  const quotes = quoteMap(snapshot, references);
  const ranked = [];
  const unavailable = [];
  references.forEach((reference, order) => {
    const quote = quotes.get(reference.symbol);
    if (!quote || quote.cmp == null) {
      unavailable.push({ symbol: reference.symbol, reason: "Missing valid NSE market price" });
      return;
    }
    const latest = new Map();
    for (const entry of history.get(reference.symbol) || []) {
      if (entry.date && positive(entry.close) != null && !latest.has(entry.date)) latest.set(entry.date, positive(entry.close));
    }
    const days = [...latest.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 20);
    if (days.length !== 20) {
      unavailable.push({ symbol: reference.symbol, reason: "Only " + days.length + "/20 historical closes" });
      return;
    }
    const dma = days.reduce((sum, entry) => sum + entry[1], 0) / 20;
    if (!Number.isFinite(dma) || dma <= 0) {
      unavailable.push({ symbol: reference.symbol, reason: "Invalid 20 DMA" });
      return;
    }
    ranked.push({
      ...quote,
      asset: reference.asset,
      order,
      dma,
      dmaThrough: days[0][0],
      dmaFrom: days[days.length - 1][0],
      difference: quote.cmp - dma,
      dmaDeviation: relativePct(quote.cmp, dma),
      cmpVsInav: relativePct(quote.cmp, quote.inav),
      inavVsNav: relativePct(quote.inav, quote.nav),
    });
  });
  // The reference sheet uses SMALL on the raw percentage values. Do not rank
  // rounded percentages, NAV discounts, or liquidity. Use sheet order for ties.
  ranked.sort((a, b) => a.dmaDeviation - b.dmaDeviation || a.order - b.order);
  return {
    top: ranked.slice(0, limit),
    rankedCount: ranked.length,
    referenceCount: references.length,
    unavailable,
  };
}

const rupees = (v, digits = 2) => v == null ? "N/A" : "₹" + v.toFixed(digits);
const signed = (v, digits = 2) => v == null ? "N/A" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(digits);
const percent = (v) => v == null ? "N/A" : signed(v) + "%";
function compactMoney(v) {
  if (v == null) return "N/A";
  if (v >= 1e7) return "₹" + (v / 1e7).toFixed(2) + " Cr";
  if (v >= 1e5) return "₹" + (v / 1e5).toFixed(2) + " L";
  return "₹" + v.toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

function formatReport(result, snapshot, phase, options = {}) {
  const heading = phase === "OPEN" ? "🟢 MARKET OPENING" :
    phase === "CLOSE" ? "🔴 MARKET CLOSING" : "📊 ETF MONITOR";
  const lines = [
    heading + " — TOP " + result.top.length + " ETFs",
    "NSE snapshot: " + snapshot.timestamp + " IST",
    "Declared NAV date: " + (snapshot.navDate || "N/A"),
    "Ranked by % deviation from 20 DMA (lowest first).",
    "",
  ];
  if (options.stale) lines.splice(2, 0, "⚠️ Historical/manual snapshot; not live.");
  result.top.forEach((row, i) => {
    const asset = String(row.asset || "").replace(/\s+/g, " ").trim().slice(0, 75);
    lines.push(
      "#" + (i + 1) + " " + row.symbol + " — " + asset,
      "CMP " + rupees(row.cmp) + " | 20 DMA " + rupees(row.dma, 4),
      "Gap " + signed(row.difference, 4) + " INR (" + percent(row.dmaDeviation) + ")",
      "NAV " + rupees(row.nav, 4) + " | iNAV " + rupees(row.inav, 4),
      "CMP vs iNAV " + percent(row.cmpVsInav) + " | iNAV vs NAV " + percent(row.inavVsNav),
      "Volume " + (row.volume == null ? "N/A" : row.volume.toLocaleString("en-IN")) +
        " | Turnover " + compactMoney(row.turnover) + " | DMA thru " + row.dmaThrough,
      ""
    );
  });
  if (!result.top.length) lines.push("No ETFs have both a valid current price and 20 daily closes.", "");
  lines.push(
    "Ranked: " + result.rankedCount + "/" + result.referenceCount +
      " | Unavailable: " + result.unavailable.length,
    "NAV/iNAV are context only; iNAV may be delayed. LTP may differ from executable prices."
  );
  const report = lines.join("\n");
  if (report.length > 4096) throw new Error("Telegram report exceeds 4096 characters (" + report.length + ")");
  return report;
}

module.exports = { relativePct, quoteMap, rankEtfs, formatReport };
