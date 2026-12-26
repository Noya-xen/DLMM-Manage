import path from "path";
import { fileURLToPath } from "url";
import { getWalletBalances } from "./tools/wallet.js";
import { loadRecoverableJson, saveJsonAtomic } from "./json-store.js";
import { log } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_FILE = process.env.WALLET_HISTORY_FILE || path.join(__dirname, "wallet-sol-history.json");

function jakartaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

export function jakartaDateKey(date = new Date()) {
  const parts = jakartaParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function jakartaMonthKey(date = new Date()) {
  return jakartaDateKey(date).slice(0, 7);
}

function loadHistory() {
  const data = loadRecoverableJson(HISTORY_FILE, { snapshots: [] }, {
    label: "wallet-sol-history.json",
    log: (message) => log("wallet_history", message),
  });
  if (!Array.isArray(data.snapshots)) data.snapshots = [];
  return data;
}

function saveHistory(data) {
  data.snapshots = data.snapshots.slice(-20_000);
  saveJsonAtomic(HISTORY_FILE, data);
}

function normalizeTokens(tokens) {
  if (!Array.isArray(tokens)) return [];
  return tokens.map((token) => ({
    mint: token.mint || null,
    symbol: token.symbol || token.mint?.slice(0, 8) || "TOKEN",
    amount: Number(token.balance ?? token.amount ?? 0) || 0,
    usd: Number(token.usd ?? 0) || 0,
  })).filter((token) => token.mint);
}

function validBalance(value) {
  return (typeof value === "number" || (typeof value === "string" && value.trim() !== ""))
    && Number.isFinite(Number(value)) && Number(value) >= 0;
}

export async function recordWalletSnapshot(reason = "scheduled") {
  const wallet = await getWalletBalances({ force: true });
  if (wallet?.error || !wallet?.wallet) {
    throw new Error(`Wallet balance unavailable: ${wallet?.error || "wallet is not configured"}`);
  }
  if (!validBalance(wallet.sol)) throw new Error("Wallet SOL balance unavailable");
  const sol = Number(wallet.sol);

  const now = new Date();
  const snapshot = {
    at: now.toISOString(),
    date_wib: jakartaDateKey(now),
    month_wib: jakartaMonthKey(now),
    sol: Number(sol.toFixed(9)),
    tokens: normalizeTokens(wallet.tokens),
    reason,
  };

  const data = loadHistory();
  const previous = data.snapshots.at(-1);
  // Avoid duplicate writes when several workers request the same snapshot.
  if (!previous || Math.abs(new Date(snapshot.at).getTime() - new Date(previous.at).getTime()) >= 30_000) {
    data.snapshots.push(snapshot);
    saveHistory(data);
  }
  return snapshot;
}

export function getWalletSnapshots({ month = null, date = null } = {}) {
  return loadHistory().snapshots.filter((snapshot) => {
    if (!snapshot?.date_wib || !validBalance(snapshot.sol) || !Number.isFinite(Date.parse(snapshot.at))) return false;
    if (month && snapshot.month_wib !== month) return false;
    if (date && snapshot.date_wib !== date) return false;
    return true;
  });
}

export function getDailyWalletRecords({ month = jakartaMonthKey() } = {}) {
  const grouped = new Map();
  for (const snapshot of getWalletSnapshots({ month })) {
    const rows = grouped.get(snapshot.date_wib) || [];
    rows.push(snapshot);
    grouped.set(snapshot.date_wib, rows);
  }
  return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => {
    rows.sort((a, b) => new Date(a.at) - new Date(b.at));
    const first = rows[0];
    const last = rows.at(-1);
    const partial = Date.parse(first.at) === Date.parse(last.at);
    return {
      date,
      first_at: first.at,
      last_at: last.at,
      opening_sol: Number(first.sol),
      closing_sol: Number(last.sol),
      wallet_growth_sol: partial ? null : Number((last.sol - first.sol).toFixed(9)),
      snapshot_count: rows.length,
      partial_day: partial,
    };
  });
}

export function getLatestWalletSnapshot() {
  return loadHistory().snapshots.at(-1) || null;
}
