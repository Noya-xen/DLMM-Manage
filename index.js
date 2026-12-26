import "dotenv/config";
import cron from "node-cron";
import { config, getConfigWarnings } from "./config.js";
import { log } from "./logger.js";
import { getMyPositions } from "./tools/dlmm.js";
import { getTrackedPosition } from "./state.js";
import { runManagementCycle } from "./manager.js";
import { evaluateExitRule } from "./exit-rules.js";
import { executeBotClose } from "./execution.js";
import { runSwapRecovery } from "./recovery.js";
import { recordWalletSnapshot } from "./wallet-history.js";
import { scanExternalWalletActivity } from "./wallet-activity.js";
import { buildDailyBriefing, buildMonthlySolReport } from "./briefing.js";
import {
  startPolling,
  stopPolling,
  sendMessage,
} from "./telegram.js";
import { handleTelegramUpdate } from "./telegram-ui.js";

const timers = new Set();
let paused = false;
let fastExitBusy = false;
const recentExitRequests = new Map();

function dryRun() {
  return process.env.DRY_RUN === "true";
}

function sortPositions(positions) {
  return [...positions].sort((a, b) => {
    const ta = new Date(getTrackedPosition(a.position)?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
    const tb = new Date(getTrackedPosition(b.position)?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
    return ta - tb || String(a.position).localeCompare(String(b.position));
  }).map((position, index) => ({ ...position, display_index: index + 1 }));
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
      const result = await executeBotClose(position, exit.reason, exit.signal).catch((error) => log("fast_exit_error", error.message));
      if (result?.pnl_deferred) recentExitRequests.delete(position.position);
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
startPolling((message) => handleTelegramUpdate(message, {
  getPaused: () => paused,
  setPaused: (value) => { paused = !!value; },
}));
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
