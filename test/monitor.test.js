"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { deflateRawSync } = require("node:zlib");
const refs = require("../watchlist.json");
const {
  number, dateOffset, parseSnapshotTime, snapshotEligibility, parseCsv,
  unzipCsv, parseBhavcopy, collectHistory,
} = require("../lib/market-data");
const { rankEtfs, formatReport } = require("../lib/ranking");
const { run } = require("../check-etf-nav");

const closes = (value, date = "2026-12-22", count = 20) =>
  Array.from({ length: count }, (_, i) => ({ date: dateOffset(date, -i), close: value }));
const quote = (symbol, lastPrice, nav = 100, inav = 99, volume = 1000, turnover = 100000) =>
  ({ symbol, lastPrice, nav, inav, totalTradedVolume: volume, totalTradedValue: turnover });
const snap = (timestamp, data) => ({ timestamp, navDate: "22-Dec-2026", data });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + " != " + expected);

test("reference universe exactly 107 unique symbols, including global exposure", () => {
  assert.equal(refs.length, 107);
  assert.equal(new Set(refs.map((r) => r.symbol)).size, 107);
  assert.ok(refs.some((r) => r.symbol === "MAHKTECH"));
  assert.ok(refs.some((r) => r.symbol === "MON100"));
  assert.ok(refs.some((r) => r.symbol === "NIFTYBEES"));
  assert.ok(!refs.some((r) => r.symbol === "GOLDBEES"));
});

test("ranking uses CMP vs DMA, not iNAV, category, liquidity or threshold", () => {
  const references = [
    { symbol: "A", asset: "one" },
    { symbol: "B", asset: "two" },
    { symbol: "C", asset: "three" },
    { symbol: "D", asset: "four" },
    { symbol: "E", asset: "five" },
  ];
  const data = [
    quote("A", 95, 100, 91, 0, 0), // premium vs iNAV, negative DMA deviation
    quote("B", 99, 100, 150, 999, 9999999),
    quote("C", 102, null, null),
    quote("D", 25),
    quote("OUTSIDE", 1),
  ];
  const history = new Map([
    ["A", closes(100)], ["B", closes(100)], ["C", closes(100)],
    ["D", closes(100, "2026-12-22", 19)], ["OUTSIDE", closes(100)],
  ]);
  const result = rankEtfs(snap("23-Dec-2026 15:30:00", data), history, references);
  assert.deepEqual(result.top.map((r) => r.symbol), ["A", "B", "C"]);
  near(result.top[0].dmaDeviation, -5);
  near(result.top[2].dmaDeviation, 2);
  assert.equal(result.top[2].nav, null);
  assert.deepEqual(result.unavailable.map((r) => r.symbol), ["D", "E"]);
  assert.equal(result.rankedCount, 3);
});

test("takes latest 20 distinct closes, sorts raw scores, deterministic ties and only top 10", () => {
  const references = Array.from({ length: 12 }, (_, i) => ({ symbol: "ETF" + i, asset: "Asset" + i }));
  const data = references.map((r, i) => quote(r.symbol, 99 + i / 1000));
  data[1].lastPrice = data[0].lastPrice;
  const history = new Map(references.map((r) => [r.symbol, [
    { date: "2026-11-01", close: 999 },
    ...closes(100),
    { date: "2026-12-22", close: 100 },
  ]]));
  const result = rankEtfs(snap("23-Dec-2026 15:30:00", data), history, references);
  assert.equal(result.top.length, 10);
  assert.equal(result.rankedCount, 12);
  assert.equal(result.top[0].symbol, "ETF0");
  assert.equal(result.top[1].symbol, "ETF1");
  assert.equal(result.top[0].dma, 100);
  assert.equal(result.top[0].dmaThrough, "2026-12-22");
  assert.ok(result.top[2].dmaDeviation < result.top[3].dmaDeviation);
  const report = formatReport(result, snap("23-Dec-2026 15:30:00", data), "CLOSE");
  assert.match(report, /MARKET CLOSING — TOP 10 ETFs/);
  assert.match(report, /#10 ETF9/);
  assert.doesNotMatch(report, /ETF10|ETF11|#11 /);
  assert.match(report, /NAV ₹100\.0000 \| iNAV ₹99\.0000/);
  assert.ok(report.length < 4096);
});

test("reference sample reproduces original sheet's three ranking percentages", () => {
  const references = [
    { symbol: "MAHKTECH", asset: "Hang Seng TECH" },
    { symbol: "MASPTOP50", asset: "S&P 500 Top 50" },
    { symbol: "MON100", asset: "Nasdaq100" },
  ];
  const result = rankEtfs(
    snap("23-Dec-2026 15:30:00", [quote("MON100", 282.4), quote("MAHKTECH", 18.7), quote("MASPTOP50", 85.3)]),
    new Map([["MAHKTECH", closes(20.175)], ["MASPTOP50", closes(90.892)], ["MON100", closes(296.438)]]),
    references
  );
  assert.deepEqual(result.top.map((r) => r.symbol), ["MAHKTECH", "MASPTOP50", "MON100"]);
  near(result.top[0].dmaDeviation, -7.311028500619574);
  near(result.top[1].dmaDeviation, (85.3 - 90.892) / 90.892 * 100);
});

test("market snapshot cutoffs and stale override", () => {
  const now = new Date("2026-12-23T09:16:00+05:30");
  assert.equal(parseSnapshotTime("23-Dec-2026 09:15:00").day, "2026-12-23");
  assert.equal(parseSnapshotTime("31-Feb-2026 09:15:00"), null);
  assert.equal(snapshotEligibility(snap("23-Dec-2026 09:14:59", []), "OPEN", { now }).ok, false);
  assert.equal(snapshotEligibility(snap("23-Dec-2026 09:15:00", []), "OPEN", { now }).ok, true);
  assert.equal(snapshotEligibility(snap("22-Dec-2026 15:30:00", []), "OPEN", { now }).ok, false);
  assert.equal(snapshotEligibility(snap("22-Dec-2026 15:30:00", []), "MANUAL", { now, staleOk: true }).ok, true);
  const closing = new Date("2026-12-23T15:31:00+05:30");
  assert.equal(snapshotEligibility(snap("23-Dec-2026 15:29:59", []), "CLOSE", { now: closing }).ok, false);
  assert.equal(snapshotEligibility(snap("23-Dec-2026 15:30:00", []), "CLOSE", { now: closing }).ok, true);
});

test("CSV parsing and correct daily series selection", () => {
  const csv = 'TradDt,TckrSymb,SctySrs,ClsPric,TtlTradgVol,FinInstrmNm\r\n' +
    '2026-12-22,ONE,BE,99,500,"One, ETF"\r\n' +
    '2026-12-22,ONE,EQ,100,1,"One ""ETF"""\r\n' +
    '2026-12-22,TWO,EQ,102,12,Two\r\n' +
    '2026-12-22,OUTSIDE,EQ,22,1,Outside\r\n';
  assert.equal(parseCsv(csv)[1][5], "One, ETF");
  assert.equal(parseCsv(csv)[2][5], 'One "ETF"');
  const parsed = parseBhavcopy(csv, "2026-12-22", new Set(["ONE", "TWO"]));
  assert.deepEqual([...parsed.keys()], ["ONE", "TWO"]);
  assert.equal(parsed.get("ONE").close, 100);
  assert.throws(() => parseBhavcopy(csv, "2026-12-21", new Set(["ONE"])), /date/);
  assert.equal(number("1,234.50"), 1234.5);
  assert.equal(number(""), null);
});

function tinyZip(name, text) {
  const filename = Buffer.from(name);
  const raw = Buffer.from(text);
  const packed = deflateRawSync(raw);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(filename.length, 26);
  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6);
  directory.writeUInt16LE(8, 10); directory.writeUInt32LE(packed.length, 20); directory.writeUInt32LE(raw.length, 24);
  directory.writeUInt16LE(filename.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length + packed.length, 16);
  return Buffer.concat([local, filename, packed, directory, filename, end]);
}

test("in-memory NSE-style ZIP and invalid input", () => {
  const text = "TradDt,TckrSymb,ClsPric\n2026-12-22,ONE,100\n";
  assert.equal(unzipCsv(tinyZip("Bhavcopy.csv", text)), text);
  assert.throws(() => unzipCsv(Buffer.from("access denied")), /Invalid ZIP/);
});

test("history scans latest sessions, skips missing files, no future data", async () => {
  const requested = [];
  const result = await collectHistory(new Set(["ONE"]), "2026-12-23", {
    includeToday: true,
    load: async (day) => {
      requested.push(day);
      if (day === "2026-12-23" || day === "2026-12-20") return null;
      return "TradDt,TckrSymb,ClsPric\n" + day + ",ONE,100\n";
    },
  });
  assert.equal(result.history.get("ONE").length, 20);
  assert.equal(result.history.get("ONE")[0].date, "2026-12-22");
  assert.equal(result.archives, 20);
  assert.equal(result.missing, 2);
  assert.equal(requested.length, 22);
});

function configFixture(phase, dryRun) {
  return { phase, dryRun, staleOk: false, snapshotAttempts: 1, snapshotRetrySeconds: 0,
    maxOpenAgeSeconds: 300, confirmSeconds: phase === "OPEN" ? 60 : 0 };
}

test("opening ranks second snapshot, dry run cannot deliver Telegram", async () => {
  let fetches = 0, waits = [], sends = 0;
  const result = await run(configFixture("OPEN", true), {
    log: () => {},
    now: () => new Date("2026-12-23T09:17:00+05:30"),
    fetchSnapshot: async () => {
      fetches++;
      return fetches === 1 ? snap("23-Dec-2026 09:15:00", [quote("NIFTYBEES", 90)]) :
        snap("23-Dec-2026 09:16:00", [quote("NIFTYBEES", 95)]);
    },
    collectHistory: async () => ({ history: new Map([["NIFTYBEES", closes(100)]]), archives: 20, missing: 0 }),
    wait: async (ms) => { waits.push(ms); },
    send: async () => { sends++; },
  });
  assert.equal(fetches, 2);
  assert.deepEqual(waits, [60000]);
  assert.equal(sends, 0);
  near(result.top[0].dmaDeviation, -5);
});

test("closing uses single snapshot and one Telegram delivery", async () => {
  let fetches = 0, sends = 0;
  const result = await run(configFixture("CLOSE", false), {
    log: () => {},
    now: () => new Date("2026-12-23T15:31:00+05:30"),
    fetchSnapshot: async () => { fetches++; return snap("23-Dec-2026 15:30:00", [quote("NIFTYBEES", 98)]); },
    collectHistory: async (symbols, date, options) => {
      assert.equal(date, "2026-12-23");
      assert.equal(options.includeToday, true);
      return { history: new Map([["NIFTYBEES", closes(100)]]), archives: 20, missing: 1 };
    },
    send: async (report) => { sends++; assert.match(report, /MARKET CLOSING/); },
  });
  assert.equal(fetches, 1);
  assert.equal(sends, 1);
  near(result.top[0].dmaDeviation, -2);
});

test("holiday/stale schedule does not fetch history or send Telegram", async () => {
  const result = await run(configFixture("CLOSE", false), {
    log: () => {},
    now: () => new Date("2026-12-23T15:31:00+05:30"),
    fetchSnapshot: async () => snap("22-Dec-2026 15:30:00", [quote("NIFTYBEES", 100)]),
    collectHistory: async () => { throw new Error("History must not be called"); },
    send: async () => { throw new Error("Telegram must not be called"); },
  });
  assert.equal(result.skipped, true);
});

test("unconfirmed opening never sends a stale first sample", async () => {
  await assert.rejects(run(configFixture("OPEN", false), {
    log: () => {},
    now: () => new Date("2026-12-23T09:17:00+05:30"),
    fetchSnapshot: async () => snap("23-Dec-2026 09:15:00", [quote("NIFTYBEES", 95)]),
    collectHistory: async () => ({ history: new Map([["NIFTYBEES", closes(100)]]), archives: 20, missing: 0 }),
    wait: async () => {},
    send: async () => { throw new Error("Telegram must not be called"); },
  }), /confirmation failed/);
});

test("no historical archives fails closed instead of sending an inaccurate summary", async () => {
  await assert.rejects(run(configFixture("CLOSE", false), {
    log: () => {},
    now: () => new Date("2026-12-23T15:31:00+05:30"),
    fetchSnapshot: async () => snap("23-Dec-2026 15:30:00", [quote("NIFTYBEES", 95)]),
    collectHistory: async () => ({ history: new Map([["NIFTYBEES", []]]), archives: 0, missing: 61 }),
    send: async () => { throw new Error("Telegram must not be called"); },
  }), /No historical Bhavcopy/);
});
