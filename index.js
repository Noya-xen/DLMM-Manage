import "dotenv/config";
import cron from "node-cron";
import { config, getConfigWarnings } from "./config.js";
import { log } from "./logger.js";
import { getWalletBalances } from "./tools/wallet.js";
import { getMyPositions } from "./tools/dlmm.js";
import { getTrackedPosition, getTrackedPositions } from "./state.js";
import { runManagementCycle, getFreshPositions, isManagementBusy } from "./manager.js";
import { evaluateExitRule } from "./exit-rules.js";
import { executeBotClose, executeBotClaim } from "./execution.js";
import { runSwapRecovery } from "./recovery.js";
import { recordWalletSnapshot } from "./wallet-history.js";
import { scanExternalWalletActivity } from "./wallet-activity.js";
import { buildDailyBriefing, buildMonthlySolReport } from "./briefing.js";
import {
  startPolling,
  stopPolling,
  sendMessage,
  isEnabled as telegramEnabled,
} from "./telegram.js";

const timers = new Set();
let paused = false;
let fastExitBusy = false;
const recentExitRequests = new Map();

function dryRun() {
  return process.env.DRY_RUN === "true";
}

function unit() {
  return config.management.solMode ? "◎" : "$";
}

function fmt(value, decimals = 4) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(decimals).replace(/\.?(0+)$/, "") : "?";
}

function sortPositions(positions) {
  return [...positions].sort((a, b) => {
    const ta = new Date(getTrackedPosition(a.position)?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
    const tb = new Date(getTrackedPosition(b.position)?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
    return ta - tb || String(a.position).localeCompare(String(b.position));
  }).map((position, index) => ({ ...position, display_index: index + 1 }));
}

function formatPosition(position, index = position.display_index) {
  const status = position.in_range ? "🟢 IN" : `🔴 OOR ${position.minutes_out_of_range ?? 0}m`;
  const tracked = getTrackedPosition(position.position);
  const entry = tracked?.deployed_at
    ? new Date(tracked.deployed_at).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit" })
    : "?";
  return [
    `${index}. ${position.pair || "Unknown-SOL"} | entry ${entry} | ${status}`,
    `   Position: ${position.position}`,
    `   Range: ${position.lower_bin ?? "?"} → ${position.upper_bin ?? "?"} | active ${position.active_bin ?? "?"}`,
    `   Value: ${unit()}${fmt(position.total_value_usd)} | PnL: ${fmt(position.pnl_pct, 2)}% | fees: ${unit()}${fmt(position.unclaimed_fees_usd)}`,
  ].join("\n");
}

async function listPositions() {
  const positions = sortPositions((await getMyPositions({ force: true })).positions || []);
  if (!positions.length) return "📊 Open Positions\n\nNo open positions.";
  return [
    `📊 Open Positions (${positions.length})`,
    "",
    positions.map((position) => formatPosition(position)).join("\n\n"),
    "",
    "Use /close <number> or /close all",
  ].join("\n");
}

async function statusText() {
  const [wallet, positionResult] = await Promise.all([
    getWalletBalances({ force: true }),
    getMyPositions({ force: true }),
  ]);
  return [
    "📡 Manager Status",
    `Mode: ${dryRun() ? "DRY RUN" : "LIVE"}`,
    `Wallet: ${unit()}${fmt(wallet.sol)} | USD: $${fmt(wallet.sol_usd, 2)}`,
    `Open positions: ${positionResult.total_positions ?? positionResult.positions?.length ?? 0}`,
    `Monitoring: ${paused ? "PAUSED" : "ACTIVE"}`,
    `Telegram: ${telegramEnabled() ? "enabled" : "disabled"}`,
  ].join("\n");
}

async function closeByArgument(argument) {
  const positions = sortPositions((await getMyPositions({ force: true })).positions || []);
  if (!positions.length) return "No open positions.";
  if (argument.toLowerCase() === "all") {
    const results = [];
    for (const position of positions) {
      const result = await executeBotClose(position, "Manual Telegram /close all");
      results.push(`${result?.success ? "✅" : "❌"} ${position.pair || position.position.slice(0, 8)} — ${result?.success ? "close + swap processed" : result?.error || "failed"}`);
    }
    return `🔄 Close All Finished\n\n${results.join("\n")}`;
  }
  const index = Number(argument) - 1;
  if (!Number.isInteger(index) || !positions[index]) return "Invalid position number. Use /positions first.";
  const position = positions[index];
  const result = await executeBotClose(position, `Manual Telegram /close ${index + 1}`);
  return result?.success
    ? `✅ Closed ${position.pair || position.position}\nClose and SOL swap processed.`
    : `❌ Close failed: ${result?.error || "unknown error"}`;
}

async function claimByArgument(argument) {
  const positions = sortPositions((await getMyPositions({ force: true })).positions || []);
  if (!positions.length) return "No open positions.";
  if (argument.toLowerCase() === "all") {
    const results = [];
    for (const position of positions) {
      const result = await executeBotClaim(position);
      results.push(`${result?.success ? "✅" : "❌"} ${position.pair || position.position.slice(0, 8)} — ${result?.success ? "claimed; token retained" : result?.error || "failed"}`);
    }
    return `💰 Claim All Finished\n\n${results.join("\n")}`;
  }
  const index = Number(argument) - 1;
  if (!Number.isInteger(index) || !positions[index]) return "Invalid position number. Use /positions first.";
  const result = await executeBotClaim(positions[index]);
  return result?.success ? `✅ Fees claimed for ${positions[index].pair || positions[index].position}. Token remains in wallet.` : `❌ Claim failed: ${result?.error || "unknown error"}`;
}

function rulesText() {
  const m = config.management;
  return [
    "⚙️ Active Manager Rules",
    "",
    "• OOR dump: immediate stop-loss when active < lower",
    `• Take-profit: ${m.takeProfitPct}%`,
    `• Trailing TP: ${m.trailingTakeProfit ? `trigger ${m.trailingTriggerPct}% / drop ${m.trailingDropPct}% / floor ${m.trailingProfitFloorPct}%` : "disabled"}`,
    `• OOR pump: far above +${m.outOfRangeBinsToClose} bins or ${m.outOfRangePumpWaitMinutes}m`,
    `• Auto-claim: ${m.autoClaimEnabled ? `on at ${unit()}${m.minClaimAmount}` : "off"}`,
    "• Disabled: AI, deploy, cooldown, blacklist, emergency price, deep-range, whale/TVL, low-yield",
  ].join("\n");
}

async function telegramHandler(message) {
  const text = String(message?.text || "").trim();
  if (!text) return;
  try {
    if (text === "/help") {
      await sendMessage([
        "Telegram commands",
        "",
        "/status — manager and wallet status",
        "/positions — numbered positions",
        "/pool <number> — position details",
        "/close <number> — close and swap to SOL",
        "/close all — close all and swap to SOL",
        "/claim <number> — claim fees, keep token",
        "/claim all — claim all fees, keep tokens",
        "/sync — run management cycle now",
        "/rules — active exit rules",
        "/config — manager configuration",
        "/briefing — daily SOL briefing",
        "/solreport — monthly SOL records",
        "/pause /resume — pause or resume actions",
        "/dryrun on|off — runtime simulation mode",
        "/health — RPC and recovery health",
      ].join("\n"));
      return;
    }
    if (text === "/status") return void await sendMessage(await statusText());
    if (text === "/positions") return void await sendMessage(await listPositions());
    if (text === "/rules") return void await sendMessage(rulesText());
    if (text === "/config") return void await sendMessage(JSON.stringify({ runtime: config.runtime, management: config.management, schedule: config.schedule }, null, 2));
    if (text === "/briefing") return void await sendMessage(buildDailyBriefing());
    if (text === "/solreport") return void await sendMessage(buildMonthlySolReport());
    if (text === "/sync") {
      await sendMessage("🔄 Running management cycle...");
      const result = await runManagementCycle();
      if (result?.report) return;
      return;
    }
    if (text === "/pause") { paused = true; return void await sendMessage("⏸ Manager actions paused. Monitoring/status remains available."); }
    if (text === "/resume") { paused = false; return void await sendMessage("▶️ Manager actions resumed."); }
    const dryMatch = text.match(/^\/dryrun\s+(on|off)$/i);
    if (dryMatch) {
      process.env.DRY_RUN = dryMatch[1].toLowerCase() === "on" ? "true" : "false";
      return void await sendMessage(`Dry-run ${dryMatch[1].toLowerCase() === "on" ? "enabled" : "disabled"}.`);
    }
    const closeMatch = text.match(/^\/close\s+(all|\d+)$/i);
    if (closeMatch) return void await sendMessage(await closeByArgument(closeMatch[1]));
    const claimMatch = text.match(/^\/claim\s+(all|\d+)$/i);
    if (claimMatch) return void await sendMessage(await claimByArgument(claimMatch[1]));
    const poolMatch = text.match(/^\/pool\s+(\d+)$/i);
    if (poolMatch) {
      const positions = sortPositions((await getMyPositions({ force: true })).positions || []);
      const position = positions[Number(poolMatch[1]) - 1];
      return void await sendMessage(position ? formatPosition(position) : "Invalid position number.");
    }
    if (text === "/health") {
      const recovery = await runSwapRecovery({ limit: 0 });
      return void await sendMessage(`Health\nRPC/PnL: configured\nTelegram: ${telegramEnabled() ? "enabled" : "disabled"}\nManagement: ${isManagementBusy() ? "busy" : "idle"}\nRecovery pending checked: ${recovery.checked ?? 0}`);
    }
    await sendMessage("Unknown command. Use /help.");
  } catch (error) {
    log("telegram_handler_error", error.stack || error.message);
    await sendMessage(`❌ Error: ${error.message}`).catch(() => {});
  }
}

async function fastExitPoll() {
  if (paused || fastExitBusy) return;
  fastExitBusy = true;
  try {
    const result = await getMyPositions({ force: true, silent: true }).catch(() => null);
    for (const position of sortPositions(result?.positions || [])) {
      const exit = evaluateExitRule(position);
      if (!exit || recentExitRequests.has(position.position)) continue;
      recentExitRequests.set(position.position, Date.now());
      await executeBotClose(position, exit.reason).catch((error) => log("fast_exit_error", error.message));
    }
    const cutoff = Date.now() - 60_000;
    for (const [position, timestamp] of recentExitRequests) if (timestamp < cutoff) recentExitRequests.delete(position);
  } finally {
    fastExitBusy = false;
  }
}

function startWorkers() {
  const managementTimer = setInterval(() => {
    if (!paused) runManagementCycle().catch((error) => log("manager_error", error.message));
  }, Math.max(1, config.schedule.managementIntervalMin) * 60_000);
  const fastTimer = setInterval(fastExitPoll, Math.max(1, config.pnl.pollIntervalSec) * 1_000);
  const recoveryTimer = setInterval(() => runSwapRecovery({ limit: 5 }).catch((error) => log("swap_recovery_error", error.message)), Math.max(10, config.schedule.recoveryIntervalSec) * 1_000);
  const walletTimer = setInterval(() => {
    recordWalletSnapshot("scheduled").catch((error) => log("wallet_history_warn", error.message));
    scanExternalWalletActivity().catch((error) => log("wallet_activity_warn", error.message));
  }, Math.max(1, config.schedule.walletSnapshotIntervalMin) * 60_000);
  timers.add(managementTimer); timers.add(fastTimer); timers.add(recoveryTimer); timers.add(walletTimer);
}

async function shutdown(signal) {
  for (const timer of timers) {
    if (typeof timer?.stop === "function") timer.stop();
    else clearInterval(timer);
  }
  stopPolling();
  log("shutdown", `Manager stopped: ${signal}`);
  process.exit(0);
}

for (const warning of getConfigWarnings()) log("config_warn", warning);
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

log("startup", `Meteora DLMM Manager starting in ${dryRun() ? "DRY RUN" : "LIVE"} mode`);
log("startup", "AI, screening, deploy, cooldown, blacklist, emergency price, deep-range, and whale/TVL rules are disabled");

await recordWalletSnapshot("startup").catch((error) => log("wallet_history_warn", error.message));
await scanExternalWalletActivity().catch((error) => log("wallet_activity_warn", error.message));
startWorkers();
startPolling(telegramHandler);
await runManagementCycle({ silent: true });

// Deterministic daily briefing at the configured WIB hour, without any AI call.
const briefingTask = cron.schedule("* * * * *", async () => {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit" }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  const dateKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(now);
  if (hour !== config.schedule.briefingHourWIB || minute !== 0 || globalThis.__lastManagerBriefingDate === dateKey) return;
  globalThis.__lastManagerBriefingDate = dateKey;
  await sendMessage(buildDailyBriefing(now)).catch(() => {});
});
timers.add(briefingTask);

console.log("Meteora DLMM Manager is running. Use /help in Telegram.");
