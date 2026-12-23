"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { inflateRawSync } = require("node:zlib");

const ETF_PAGE = "https://www.nseindia.com/market-data/exchange-traded-funds-etf";
const ETF_API = "https://www.nseindia.com/api/NextApi/apiClient/marketWatchApi?functionName=getETFData&parent=all&child=null";
const ARCHIVE_BASE = "https://nsearchives.nseindia.com/content/cm/";
const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
  "accept-language": "en-IN,en;q=0.9",
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function number(value) {
  if (value == null || (typeof value !== "number" && typeof value !== "string")) return null;
  if (typeof value === "string" && !value.trim()) return null;
  const n = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : null;
}

function istDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return get("year") + "-" + get("month") + "-" + get("day");
}

function dateOffset(day, offset) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function parseSnapshotTime(value) {
  const m = /^(\d{2})-([a-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/i.exec(String(value || "").trim());
  if (!m) return null;
  const month = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"].indexOf(m[2].toLowerCase()) + 1;
  if (!month || +m[4] > 23 || +m[5] > 59 || +m[6] > 59) return null;
  const day = m[3] + "-" + String(month).padStart(2, "0") + "-" + m[1];
  const instant = new Date(day + "T" + m[4] + ":" + m[5] + ":" + m[6] + "+05:30");
  if (!Number.isFinite(instant.getTime()) || istDate(instant) !== day) return null;
  return { day, minutes: +m[4] * 60 + +m[5], millis: instant.getTime() };
}

function snapshotEligibility(snapshot, phase, options = {}) {
  const now = options.now || new Date();
  const stamp = parseSnapshotTime(snapshot.timestamp);
  if (!stamp) throw new Error("Unrecognized NSE snapshot timestamp: " + snapshot.timestamp);
  if (options.staleOk) return { ok: true, stamp };
  if (stamp.day !== istDate(now)) return { ok: false, reason: "NSE snapshot is from " + stamp.day, stamp };
  if (stamp.millis > now.getTime() + 120000) return { ok: false, reason: "NSE snapshot timestamp is in the future", stamp };
  if (phase === "OPEN") {
    if (stamp.minutes < 555 || stamp.minutes >= 930) return { ok: false, reason: "No regular-session opening snapshot yet", stamp };
    if (now.getTime() - stamp.millis > (options.maxOpenAgeSeconds || 300) * 1000) {
      return { ok: false, reason: "Opening snapshot is too old", stamp };
    }
  }
  if (phase === "CLOSE" && stamp.minutes < 930) return { ok: false, reason: "Closing snapshot not yet available", stamp };
  return { ok: true, stamp };
}

async function request(url, options = {}) {
  const fetcher = options.fetcher || fetch;
  const attempts = options.attempts || 3;
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetcher(url, {
        headers: { ...HEADERS, ...options.headers },
        signal: AbortSignal.timeout(20000),
      });
      if (options.allowMissing && response.status === 404) return null;
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response;
    } catch (err) {
      last = err;
      if (attempt < attempts) await sleep(1500 * attempt);
    }
  }
  throw new Error("NSE request failed (" + url + "): " + last.message);
}

async function fetchEtfs(options = {}) {
  const response = await request(ETF_API, {
    ...options,
    headers: { accept: "application/json, text/plain, */*", referer: ETF_PAGE },
  });
  const body = await response.json();
  const snapshot = body && body.data;
  if (!snapshot || !Array.isArray(snapshot.data) || !snapshot.data.length) {
    throw new Error("Unexpected NSE ETF payload; no ETF rows");
  }
  return snapshot;
}

// Read a single CSV member directly from the ZIP central directory. No filesystem
// extraction or third-party package is necessary for NSE's small UDiFF archives.
function unzipCsv(zip) {
  if (!Buffer.isBuffer(zip) || zip.length < 22) throw new Error("Invalid ZIP archive");
  let end = -1;
  const min = Math.max(0, zip.length - 65557);
  for (let i = zip.length - 22; i >= min; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("ZIP directory not found");
  const total = zip.readUInt16LE(end + 10);
  let cursor = zip.readUInt32LE(end + 16);
  for (let i = 0; i < total; i++) {
    if (cursor + 46 > zip.length || zip.readUInt32LE(cursor) !== 0x02014b50) throw new Error("Invalid ZIP directory");
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const compressed = zip.readUInt32LE(cursor + 20);
    const uncompressed = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const offset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    cursor += 46 + nameLength + extraLength + commentLength;
    if (!/\.csv$/i.test(name)) continue;
    if ((flags & 1) || uncompressed > 20 * 1024 * 1024) throw new Error("Unsupported ZIP member");
    if (offset + 30 > zip.length || zip.readUInt32LE(offset) !== 0x04034b50) throw new Error("Invalid ZIP local header");
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    if (start + compressed > zip.length) throw new Error("Truncated ZIP member");
    const payload = zip.subarray(start, start + compressed);
    const result = method === 0 ? payload : method === 8 ? inflateRawSync(payload, { maxOutputLength: 20 * 1024 * 1024 }) : null;
    if (!result || result.length !== uncompressed) throw new Error("Unsupported or corrupt ZIP CSV");
    return result.toString("utf8");
  }
  throw new Error("No CSV in Bhavcopy archive");
}

// RFC 4180-style CSV reader (quoted commas/newlines and escaped quote support).
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const push = () => { row.push(field); field = ""; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") push();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      push(); rows.push(row); row = [];
    } else field += c;
  }
  if (quoted) throw new Error("Unterminated quoted CSV field");
  if (field || row.length) { push(); rows.push(row); }
  return rows;
}

function parseBhavcopy(csv, date, symbols) {
  const rows = parseCsv(csv.replace(/^\uFEFF/, ""));
  if (rows.length < 2) throw new Error("Empty Bhavcopy for " + date);
  const header = rows[0].map((s) => s.trim().toLowerCase());
  const index = (name) => header.indexOf(name.toLowerCase());
  const symbolIndex = index("TckrSymb");
  const closeIndex = index("ClsPric");
  const seriesIndex = index("SctySrs");
  const dateIndex = index("TradDt");
  const volumeIndex = index("TtlTradgVol");
  if (symbolIndex < 0 || closeIndex < 0 || dateIndex < 0) {
    throw new Error("Missing UDiFF columns (TckrSymb, ClsPric, TradDt) for " + date);
  }
  const result = new Map();
  let datedRows = 0;
  for (const row of rows.slice(1)) {
    if ((row[dateIndex] || "").trim() !== date) continue;
    datedRows++;
    const symbol = (row[symbolIndex] || "").trim().toUpperCase();
    if (!symbols.has(symbol)) continue;
    const close = number(row[closeIndex]);
    if (close == null || close <= 0) continue;
    const series = (row[seriesIndex] || "").trim().toUpperCase();
    const volume = number(row[volumeIndex]) || 0;
    const old = result.get(symbol);
    // A symbol can have more than one trading series. Prefer normal EQ series;
    // otherwise take the series with most traded volume for that session.
    if (!old || (series === "EQ" && old.series !== "EQ") ||
        ((series === "EQ") === (old.series === "EQ") && volume > old.volume)) {
      result.set(symbol, { date, close, series, volume });
    }
  }
  if (!datedRows) throw new Error("Bhavcopy trading date does not match " + date);
  return result;
}

async function downloadBhavcopy(day, options = {}) {
  const filename = "BhavCopy_NSE_CM_0_0_0_" + day.replace(/-/g, "") + "_F_0000.csv.zip";
  const cacheDir = options.cacheDir || path.join(__dirname, "..", ".cache", "bhavcopy");
  const cached = path.join(cacheDir, filename);
  try {
    return unzipCsv(await fs.readFile(cached));
  } catch (err) {
    if (err.code !== "ENOENT") console.warn("Ignoring unusable cached Bhavcopy " + day + ": " + err.message);
  }
  const response = await request(ARCHIVE_BASE + filename, {
    ...options, allowMissing: true,
    headers: { accept: "application/zip, application/octet-stream, */*", referer: "https://www.nseindia.com/all-reports" },
  });
  if (!response) return null; // No published archive (e.g., exchange holiday).
  const zip = Buffer.from(await response.arrayBuffer());
  if (zip.length > 8 * 1024 * 1024) throw new Error("Unexpectedly large Bhavcopy archive");
  const csv = unzipCsv(zip);
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(cached, zip);
  return csv;
}

async function collectHistory(symbols, snapshotDay, options = {}) {
  const lookback = options.lookback || 60;
  const required = options.required || 20;
  const load = options.load || downloadBhavcopy;
  const history = new Map([...symbols].map((symbol) => [symbol, []]));
  const start = options.includeToday ? 0 : 1;
  let archives = 0, missing = 0;
  for (let i = start; i <= lookback; i++) {
    if ([...history.values()].every((records) => records.length >= required)) break;
    const day = dateOffset(snapshotDay, -i);
    const csv = await load(day, options);
    if (csv == null) { missing++; continue; }
    const daily = parseBhavcopy(csv, day, symbols);
    archives++;
    for (const [symbol, record] of daily) {
      const records = history.get(symbol);
      if (records.length < required) records.push(record);
    }
  }
  return { history, archives, missing };
}

module.exports = {
  number, sleep, istDate, dateOffset, parseSnapshotTime, snapshotEligibility,
  fetchEtfs, unzipCsv, parseCsv, parseBhavcopy, downloadBhavcopy, collectHistory,
};
