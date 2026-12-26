/**
 * Manager-only performance ledger.
 *
 * This compatibility module keeps the low-level DLMM close path intact while
 * removing learning, AI prompts, HiveMind, cooldowns, and blacklist effects.
 */
import path from "path";
import { fileURLToPath } from "url";
import { loadRecoverableJson, saveJsonAtomic } from "./json-store.js";
import { log } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PERFORMANCE_FILE = process.env.PERFORMANCE_FILE || path.join(__dirname, "performance.json");

function load() {
  const data = loadRecoverableJson(PERFORMANCE_FILE, { performance: [] }, {
    label: "performance.json",
    log: (message) => log("performance_recovery", message),
  });
  if (!Array.isArray(data.performance)) data.performance = [];
  return data;
}

function save(data) {
  data.performance = data.performance.slice(-10_000);
  saveJsonAtomic(PERFORMANCE_FILE, data);
}

function optionalNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export async function recordPerformance(perf = {}) {
  const data = load();
  const index = perf.position ? data.performance.findIndex(entry => entry.position === perf.position) : -1;
  const existing = data.performance[index];
  if (existing && !(existing.pnl_pending && perf.pnl_pending === false)) return existing;

  const initialUsd = optionalNumber(perf.initial_value_usd) ?? 0;
  const finalUsd = perf.pnl_unavailable ? null : (optionalNumber(perf.final_value_usd) ?? 0);
  const feesUsd = optionalNumber(perf.fees_earned_usd) ?? 0;
  const pnlUsd = finalUsd == null ? null : finalUsd + feesUsd - initialUsd;
  const minutesHeld = Math.max(0, Number(perf.minutes_held) || 0);
  const minutesInRange = Math.max(0, Number(perf.minutes_in_range) || 0);
  const entry = {
    ...perf,
    initial_value_usd: initialUsd,
    final_value_usd: finalUsd,
    fees_earned_usd: feesUsd,
    pnl_usd: pnlUsd == null ? null : Number(pnlUsd.toFixed(8)),
    pnl_pct: pnlUsd == null || !(initialUsd > 0) ? null : Number(((pnlUsd / initialUsd) * 100).toFixed(4)),
    pnl_sol: optionalNumber(perf.pnl_sol),
    pnl_sol_pct: optionalNumber(perf.pnl_sol_pct),
    fees_earned_sol: optionalNumber(perf.fees_earned_sol),
    initial_value_sol: optionalNumber(perf.initial_value_sol),
    final_value_sol: optionalNumber(perf.final_value_sol),
    range_efficiency: minutesHeld > 0 ? Number(((minutesInRange / minutesHeld) * 100).toFixed(2)) : 0,
    recorded_at: existing?.recorded_at || perf.recorded_at || new Date().toISOString(),
    ledger_type: "close",
  };
  if (existing) data.performance[index] = entry;
  else data.performance.push(entry);
  save(data);
  return entry;
}

export function getAllPerformanceRecords() {
  return [...load().performance];
}

export function getPerformanceHistory({ hours = 24, limit = 50 } = {}) {
  const cutoff = Date.now() - Math.max(0, Number(hours) || 0) * 60 * 60_000;
  const positions = load().performance
    .filter((entry) => new Date(entry.recorded_at || 0).getTime() >= cutoff)
    .slice(-Math.max(1, Number(limit) || 50));
  const valid = positions.filter((entry) => Number.isFinite(Number(entry.pnl_sol ?? entry.pnl_usd)));
  const pnlSol = valid.reduce((sum, entry) => sum + Number(entry.pnl_sol ?? 0), 0);
  return {
    hours,
    count: positions.length,
    valid_pnl_count: valid.length,
    total_pnl_sol: Number(pnlSol.toFixed(8)),
    positions,
  };
}

export function getPerformanceSummary() {
  const records = load().performance;
  const valid = records.filter((entry) => Number.isFinite(Number(entry.pnl_sol ?? entry.pnl_usd)));
  if (!valid.length) return null;
  const pnlSol = valid.reduce((sum, entry) => sum + Number(entry.pnl_sol ?? 0), 0);
  const wins = valid.filter((entry) => Number(entry.pnl_sol ?? entry.pnl_usd) > 0).length;
  return {
    total_positions_closed: records.length,
    positions_with_valid_pnl: valid.length,
    total_pnl_sol: Number(pnlSol.toFixed(8)),
    win_rate_pct: Math.round((wins / valid.length) * 100),
  };
}

export async function reconcileClosedPerformanceRecords() {
  return { recovered: 0, skipped: true, reason: "Manager ledger records closes at execution/reconciliation time" };
}
