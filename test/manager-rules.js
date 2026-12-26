import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "meteora-manager-test-"));
process.env.STATE_FILE = path.join(temp, "state.json");
process.env.BOT_SETTINGS_FILE = path.join(temp, "settings.json");
process.env.PERFORMANCE_FILE = path.join(temp, "performance.json");
process.env.WALLET_HISTORY_FILE = path.join(temp, "wallet.json");
process.env.WALLET_ACTIVITY_FILE = path.join(temp, "activity.json");
process.env.SWAP_RECOVERY_FILE = path.join(temp, "recovery.json");

const { config } = await import("../config.js");
const state = await import("../state.js");
const { evaluateExitRule } = await import("../exit-rules.js");

function track(position) {
  state.trackPosition({
    position,
    pool: `pool-${position}`,
    pool_name: "TEST-SOL",
    base_mint: "TokenMint",
    strategy: "manual",
    bin_range: { min: 100, max: 200, active: 150 },
    amount_sol: 1,
    initial_value_usd: 1,
    deployed_at: new Date(Date.now() - 60 * 60_000).toISOString(),
    origin: "manual",
    event_action: "adopt",
  });
}

track("dump-position");
assert.equal(evaluateExitRule({ position: "dump-position", active_bin: 99, lower_bin: 100, upper_bin: 200, pnl_pct: -1, in_range: false }).signal, "STOP_LOSS");

track("tp-position");
assert.equal(evaluateExitRule({ position: "tp-position", active_bin: 150, lower_bin: 100, upper_bin: 200, pnl_pct: 25, in_range: true }).signal, "TAKE_PROFIT");

track("trail-position");
evaluateExitRule({ position: "trail-position", active_bin: 150, lower_bin: 100, upper_bin: 200, pnl_pct: 3, in_range: true });
const trailing = evaluateExitRule({ position: "trail-position", active_bin: 150, lower_bin: 100, upper_bin: 200, pnl_pct: 2.2, in_range: true });
assert.equal(trailing?.signal, "TRAILING_TP");

track("pump-position");
assert.equal(evaluateExitRule({ position: "pump-position", active_bin: 211, lower_bin: 100, upper_bin: 200, pnl_pct: 1, in_range: false }).signal, "OOR_PUMP_FAR");

track("low-yield-position");
assert.equal(evaluateExitRule({ position: "low-yield-position", active_bin: 150, lower_bin: 100, upper_bin: 200, pnl_pct: -8, fee_per_tvl_24h: 0, in_range: true }), null);

assert.equal(config.management.emergencyPriceDropPct, null);
assert.equal(config.management.deepRangeLowYieldProfitGuardEnabled, false);
assert.equal(config.management.whaleExitEnabled, false);
console.log("manager rules: ok");
