import { config } from "./config.js";
import { getMyPositions } from "./tools/dlmm.js";
import { getTrackedPosition } from "./state.js";
import { evaluateExitRule } from "./exit-rules.js";
import { executeBotClose, executeBotClaim } from "./execution.js";
import { executeBotFlips, evaluateFlipsTrigger, getRangeProgress } from "./flips.js";
import { getEffectivePositionSettings } from "./manager-settings.js";
import { recordWalletSnapshot } from "./wallet-history.js";
import { scanExternalWalletActivity } from "./wallet-activity.js";
import { sendMessage } from "./telegram.js";
import { log } from "./logger.js";

let managementBusy = false;
const SEP = "━━━━━━━━━━━━━━━━━━";

function sortByEntry(a, b) {
  const trackedA = getTrackedPosition(a.position);
  const trackedB = getTrackedPosition(b.position);
  const timeA = new Date(trackedA?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
  const timeB = new Date(trackedB?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
  return timeA - timeB || String(a.position).localeCompare(String(b.position));
}

function unit() {
  return config.management.solMode ? "◎" : "$";
}

function fmt(value, decimals = 4) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(decimals).replace(/\.?(0+)$/, "") : "?";
}

export function positionPnlLabel(position) {
  if (position.pnl_sync_reason) return "⏳ Sinkronisasi";
  if (position.pnl_pct_suspicious || position.pnl_pct == null) return "?";
  return `${fmt(position.pnl_pct, 2)}%`;
}

function positionLine(position, action) {
  const range = position.lower_bin != null && position.upper_bin != null && position.active_bin != null
    ? `${position.lower_bin} → ${position.upper_bin} | active ${position.active_bin}`
    : "range unavailable";
  const status = position.in_range === true ? "🟢 IN" : `🔴 OOR ${position.minutes_out_of_range ?? 0}m`;
  const actionLabel = action.action === "INSTRUCTION" ? "STAY" : action.action;
  const progress = getRangeProgress(position);
  const progressLabel = progress == null ? "?" : `${progress.toFixed(1)}%`;
  const line = [
    `${status} #${position.display_index} ${position.pair || "Unknown-SOL"}`,
    SEP,
    `📍 Position: ${position.position.slice(0, 8)}... | Age: ${position.age_minutes ?? "?"}m`,
    `💰 Value: ${unit()}${fmt(position.total_value_usd)} | 💸 Unclaimed: ${unit()}${fmt(position.unclaimed_fees_usd)}`,
    `📈 PnL: ${positionPnlLabel(position)} | Yield: ${fmt(position.fee_per_tvl_24h, 2)}%`,
    ...(position.pnl_sync_reason ? [`⏸ TP & trailing ditunda • ${position.pnl_sync_reason}`] : []),
    `📏 Range: ${range} | ${progressLabel}`,
    `🔔 Action: ${actionLabel}`,
  ];
  if (action.reason) line.push(`   Reason: ${action.reason}`);
  return line.join("\n");
}

function entryLabel(position) {
  const tracked = getTrackedPosition(position.position);
  if (!tracked?.deployed_at) return "unknown";
  return new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit" }).format(new Date(tracked.deployed_at));
}

function decoratePositions(positions) {
  return [...positions].sort(sortByEntry).map((position, index) => ({
    ...position,
    display_index: index + 1,
    entry_label: entryLabel(position),
  }));
}

export async function getFreshPositions() {
  const result = await getMyPositions({ force: true });
  return decoratePositions(result?.positions || []);
}

export async function runManagementCycle({ silent = false } = {}) {
  if (managementBusy) return { skipped: true, reason: "management cycle already running" };
  managementBusy = true;
  const startedAt = Date.now();
  try {
    const positions = await getFreshPositions();
    await recordWalletSnapshot("management-cycle").catch((error) => log("wallet_history_warn", error.message));
    await scanExternalWalletActivity().catch((error) => log("wallet_activity_warn", error.message));

    if (!positions.length) {
      const report = "🔄 Management Cycle\n\nNo open positions.";
      if (!silent) await sendMessage(report).catch(() => {});
      return { report, positions: [] };
    }

    const actions = [];
    for (const position of positions) {
      const exit = evaluateExitRule(position);
      if (exit) {
        actions.push({ position, action: "CLOSE", reason: exit.reason, signal: exit.signal, urgent: exit.urgent });
      } else {
        const flips = evaluateFlipsTrigger(position);
        if (flips) {
          actions.push({ position, action: "FLIPS", reason: flips.reason, trigger: flips });
        } else if (
          getEffectivePositionSettings(position.position).strategy !== "flips" &&
          config.management.autoClaimEnabled &&
          Number(position.unclaimed_fees_usd) >= config.management.minClaimAmount
        ) {
          actions.push({ position, action: "CLAIM", reason: `Unclaimed fees ${unit()}${fmt(position.unclaimed_fees_usd)} >= ${unit()}${fmt(config.management.minClaimAmount)}` });
        } else {
          actions.push({ position, action: "STAY" });
        }
      }
    }

    const executionResults = [];
    for (const entry of actions) {
      if (entry.action === "CLOSE") {
        const result = await executeBotClose(entry.position, entry.reason, entry.signal);
        executionResults.push(result?.pnl_deferred
          ? { position: entry.position, action: "STAY", reason: result.reason, result }
          : { ...entry, result });
      } else if (entry.action === "CLAIM") {
        const result = await executeBotClaim(entry.position);
        executionResults.push({ ...entry, result });
      } else if (entry.action === "FLIPS") {
        const result = await executeBotFlips(entry.position, entry.trigger);
        executionResults.push({ ...entry, result });
      } else {
        executionResults.push(entry);
      }
    }

    const lines = executionResults.map((entry) => positionLine(entry.position, {
      action: entry.action,
      reason: entry.reason || (
        entry.action === "CLOSE"
          ? entry.result?.success ? "executed" : `failed: ${entry.result?.error || "unknown"}`
          : entry.action === "CLAIM"
            ? entry.result?.success ? "claimed; token retained in wallet" : `claim failed: ${entry.result?.error || "unknown"}`
            : entry.action === "FLIPS"
              ? entry.result?.success ? "claim + curve add completed" : `FLIPS failed: ${entry.result?.error || "unknown"}`
            : null
      ),
    }));

    const totalValue = positions.reduce((sum, position) => sum + (Number(position.total_value_usd) || 0), 0);
    const totalFees = positions.reduce((sum, position) => sum + (Number(position.unclaimed_fees_usd) || 0), 0);
    const executed = executionResults.filter((entry) => entry.action !== "STAY");
    const actionSummary = executed.length
      ? executed.map((entry) => `${entry.action} #${entry.position.display_index}`).join(", ")
      : "no action";
    const report = [
      "🔄 Management Cycle",
      "",
      lines.join("\n\n"),
      "",
      `Summary: 💼 ${positions.length} positions | ${unit()}${fmt(totalValue)} | fees: ${unit()}${fmt(totalFees)} | ${actionSummary}`,
      `Cycle: ${fmt((Date.now() - startedAt) / 1000, 1)}s | mode: ${process.env.DRY_RUN === "true" ? "DRY RUN" : "LIVE"}`,
    ].join("\n");
    if (!silent) await sendMessage(report).catch(() => {});
    return { report, positions, actions: executionResults };
  } catch (error) {
    log("manager_error", `Management cycle failed: ${error.stack || error.message}`);
    const report = `🔄 Management Cycle\n\n❌ Failed: ${error.message}`;
    if (!silent) await sendMessage(report).catch(() => {});
    return { report, error: error.message };
  } finally {
    managementBusy = false;
  }
}

export function isManagementBusy() {
  return managementBusy;
}
