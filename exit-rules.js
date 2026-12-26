import { config } from "./config.js";
import { confirmPeak, isCurrentPnl, updatePnlAndCheckExits } from "./state.js";
import { getEffectivePositionSettings } from "./manager-settings.js";

function finite(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function exitConfig(position = null) {
  const effective = getEffectivePositionSettings(position?.position);
  return {
    ...config.management,
    takeProfitPct: effective.takeProfitPct,
    trailingTakeProfit: effective.trailingTakeProfit,
    trailingTriggerPct: effective.trailingTriggerPct,
    trailingDropPct: effective.trailingDropPct,
    trailingProfitFloorPct: effective.trailingProfitFloorPct,
    outOfRangeBinsToClose: effective.outOfRangeBinsToClose,
    outOfRangePumpWaitMinutes: effective.outOfRangePumpWaitMinutes,
    // These guards are intentionally disabled in the new manager.
    emergencyPnlStopLossPct: null,
    deepRangeLowYieldProfitGuardEnabled: false,
    lowYieldDeepRangeGuardEnabled: false,
    whaleExitEnabled: false,
    inRangeDangerGuardEnabled: false,
    minFeePerTvl24h: null,
    minAgeBeforeYieldCheck: null,
    // Dump exits immediately; the old left-side wait is not used.
    oorDumpImmediateStopLossEnabled: true,
  };
}

/**
 * Evaluate only the approved manager rules.
 * Returns a close action or null. This function never performs a transaction.
 */
export function evaluateExitRule(position, { confirmTicks = config.pnl.confirmTicks } = {}) {
  const active = finite(position?.active_bin);
  const lower = finite(position?.lower_bin);
  const upper = finite(position?.upper_bin);
  const pnl = finite(position?.pnl_pct);
  const mgmt = exitConfig(position);

  // OOR dump is the highest-priority exit and fires on the first valid range tick.
  if (active != null && lower != null && active < lower) {
    return {
      action: "CLOSE",
      signal: "STOP_LOSS",
      reason: `OOR dump immediate stop-loss: active bin ${active} < lower bin ${lower}`,
      urgent: true,
    };
  }

  // Update peak/OOR/trailing state. Disabled rules are filtered in exitConfig().
  const pnlValid = pnl != null && isCurrentPnl(position);
  let stateExit = null;
  if (position?.position) {
    if (pnlValid) confirmPeak(position.position, pnl, confirmTicks);
    const observation = pnlValid ? position : { ...position, pnl_pct_suspicious: true };
    stateExit = updatePnlAndCheckExits(position.position, observation, mgmt);
  }

  // Fixed take-profit has precedence over a simultaneous trailing/OOR signal.
  if (pnlValid && pnl >= mgmt.takeProfitPct) {
    return {
      action: "CLOSE",
      signal: "TAKE_PROFIT",
      reason: `Take profit: PnL ${pnl.toFixed(2)}% >= configured ${mgmt.takeProfitPct}%`,
      urgent: false,
    };
  }

  if (pnlValid && stateExit?.action === "TRAILING_TP") {
    return {
      action: "CLOSE",
      signal: "TRAILING_TP",
      reason: stateExit.reason,
      urgent: false,
    };
  }

  // Right-side OOR rules are intentionally retained from the original manager.
  if (active != null && upper != null && active > upper + mgmt.outOfRangeBinsToClose) {
    return {
      action: "CLOSE",
      signal: "OOR_PUMP_FAR",
      reason: `Pumped far above range: active bin ${active} > upper bin ${upper} + ${mgmt.outOfRangeBinsToClose}`,
      urgent: false,
    };
  }

  if (stateExit?.action === "OUT_OF_RANGE") {
    return {
      action: "CLOSE",
      signal: "OUT_OF_RANGE",
      reason: stateExit.reason,
      urgent: false,
    };
  }

  if (
    active != null &&
    upper != null &&
    active > upper &&
    Number(position?.minutes_out_of_range ?? 0) >= mgmt.outOfRangePumpWaitMinutes
  ) {
    return {
      action: "CLOSE",
      signal: "OOR_PUMP_TIMEOUT",
      reason: `OOR pump for ${position.minutes_out_of_range ?? 0}m (limit: ${mgmt.outOfRangePumpWaitMinutes}m)`,
      urgent: false,
    };
  }

  return null;
}

export function describeRuleConfig() {
  const m = config.management;
  return [
    `Dump OOR: immediate stop-loss (active < lower)`,
    `Take profit: ${m.takeProfitPct}%`,
    `Trailing: ${m.trailingTakeProfit ? `on / trigger ${m.trailingTriggerPct}% / drop ${m.trailingDropPct}% / floor ${m.trailingProfitFloorPct}%` : "off"}`,
    `Right OOR: far above +${m.outOfRangeBinsToClose} bins or ${m.outOfRangePumpWaitMinutes}m`,
    "Disabled: emergency price, deep-range, whale/TVL, low-yield, cooldown, blacklist",
  ].join("\n");
}
