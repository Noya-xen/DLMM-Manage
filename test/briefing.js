import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-briefing-"));
const history = process.env.WALLET_HISTORY_FILE = path.join(dir, "wallet.json");
const performance = process.env.PERFORMANCE_FILE = path.join(dir, "performance.json");
const activity = process.env.WALLET_ACTIVITY_FILE = path.join(dir, "old-activity.json");

function snapshot(date, time, sol) {
  return { at: date + "T" + time + "+07:00", date_wib: date, month_wib: date.slice(0, 7), sol };
}

try {
  const { buildDailyBriefing, buildMonthlySolReport } = await import("../briefing.js");
  const first = new Date("2026-12-01T07:00:00+07:00");
  const second = new Date("2026-12-02T07:00:00+07:00");
  fs.writeFileSync(history, JSON.stringify({ snapshots: [
    snapshot("2026-11-30", "23:59:00", 999),
    snapshot("2026-12-01", "06:59:00", 5.4),
    snapshot("2026-12-01", "00:01:00", 5),
    snapshot("2026-12-01", "04:00:00", 12),
    snapshot("2026-12-01", "06:59:59", null),
    snapshot("2026-12-02", "00:02:00", 6),
    snapshot("2026-12-02", "06:55:00", 5.8),
  ] }));
  fs.writeFileSync(performance, JSON.stringify({ performance: [
    { recorded_at: "2026-11-30T16:59:59Z", pnl_sol: 999 },
    { recorded_at: "2026-11-30T17:01:00Z", pnl_sol: 0.15, ledger_type: "close" },
    { recorded_at: "2026-12-01T01:00:00Z", pnl_sol: -0.05 },
    { recorded_at: "2026-12-01T02:00:00Z", pnl_sol: 999, ledger_type: "swap" },
    { recorded_at: "2026-12-01T17:00:00Z", pnl_sol: -0.02 },
  ] }));
  const daily = buildDailyBriefing(first);
  const monthly = buildMonthlySolReport(second);
  assert.ok(!fs.existsSync(activity));
  fs.writeFileSync(activity, JSON.stringify({ external: [
    { month_wib: "2026-12", date_wib: "2026-12-01", sol_delta: 999 },
    { month_wib: "2026-12", date_wib: "2026-12-03", sol_delta: -999 },
  ] }));
  assert.equal(buildDailyBriefing(first), daily);
  assert.equal(buildMonthlySolReport(second), monthly);
  assert.doesNotMatch(daily + monthly, /external|swap|reconcil|expected|inflow|outflow|999\.0000|03 Des/i);
  assert.match(daily, /CLOSED LP PnL\n◎\+0\.1000/);
  assert.match(daily, /Awal:\s+◎5\.0000\nTerbaru: ◎5\.4000\nPerubahan: ◎\+0\.4000/);
  assert.match(buildDailyBriefing(second), /Perubahan: ◎-0\.2000/);
  assert.ok(monthly.includes("01 Des | ◎+0.1000 | ◎+0.4000"));
  assert.ok(monthly.includes("02 Des | ◎-0.0200 | ◎-0.2000"));
  assert.ok(monthly.includes("Total close PnL: ◎+0.0800"));
  assert.ok(monthly.includes("Total wallet growth: ◎+0.8000"));

  // A single snapshot is insufficient. Two equal balances are a real zero.
  const snapshots = [snapshot("2026-12-01", "00:01:00", 0)];
  fs.writeFileSync(history, JSON.stringify({ snapshots }));
  assert.ok(buildDailyBriefing(first).includes("Perubahan: —"));
  assert.ok(buildMonthlySolReport(second).includes("Total wallet growth: —"));
  assert.ok(buildMonthlySolReport(second).includes("02 Des | ◎-0.0200 | —"));
  snapshots.push(snapshot("2026-12-01", "03:01:00", 0));
  fs.writeFileSync(history, JSON.stringify({ snapshots }));
  assert.ok(buildDailyBriefing(first).includes("Perubahan: ◎+0.0000"));
  assert.ok(buildDailyBriefing(second).includes("Perubahan: —"));
  fs.writeFileSync(performance, JSON.stringify({ performance: [
    { recorded_at: first.toISOString(), pnl_sol: null, pnl_usd: 12 },
    { recorded_at: second.toISOString(), pnl_sol: 0.04 },
  ] }));
  assert.ok(buildDailyBriefing(first).includes("CLOSED LP PnL\n—*"));
  assert.ok(buildMonthlySolReport(second).includes("Total close PnL: ◎+0.0400*"));
  console.log("daily and monthly SOL briefing: ok");
} finally {
  for (const name of [history, performance, activity]) fs.rmSync(name, { force: true });
  fs.rmdirSync(dir);
}
