import { config } from "./config.js";
import { claimFees, addTokenLiquidityToExistingPosition, getExistingPositionMints } from "./tools/dlmm.js";
import { getOnChainTokenBalance } from "./tools/wallet.js";
import { getEffectivePositionSettings } from "./manager-settings.js";
import { getTrackedPosition, updateFlipsState } from "./state.js";
import { recordInternalTransactions } from "./wallet-activity.js";
import { notifyFlips } from "./telegram.js";
import { log } from "./logger.js";

const SOL_MINT = config.tokens.SOL;

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function getRangeProgress(position) {
  const active = numberOrNull(position?.active_bin);
  const lower = numberOrNull(position?.lower_bin);
  const upper = numberOrNull(position?.upper_bin);
  if (active == null || lower == null || upper == null || upper <= lower) return null;
  return Math.max(0, Math.min(100, ((active - lower) / (upper - lower)) * 100));
}

function effective(position) {
  return getEffectivePositionSettings(position?.position);
}

export function getFlipsStatus(position) {
  const tracked = getTrackedPosition(position?.position);
  const settings = effective(position);
  const rangeProgress = getRangeProgress(position);
  const intervalMs = Number(settings.flips?.intervalHours || 5) * 60 * 60 * 1000;
  const lastTimer = tracked?.flips_last_time_trigger_at || tracked?.deployed_at;
  const nextTimerAt = lastTimer ? new Date(new Date(lastTimer).getTime() + intervalMs) : null;
  return {
    enabled: settings.strategy === "flips" && settings.flips?.enabled === true,
    rangeProgress,
    rangeTriggerPct: settings.flips?.rangeTriggerPct ?? 50,
    rangeTriggered: !!tracked?.flips_range_triggered_at,
    intervalHours: settings.flips?.intervalHours ?? 5,
    nextTimerAt,
    pendingAdd: tracked?.flips_pending_add || null,
    retries: tracked?.flips_retry_count || 0,
    maxRetries: settings.flips?.maxRetries ?? 3,
  };
}

export function evaluateFlipsTrigger(position) {
  if (!position?.position || position.in_range !== true) return null;
  const tracked = getTrackedPosition(position.position);
  const status = getFlipsStatus(position);
  if (!status.enabled || !tracked || tracked.closed) return null;

  if (status.pendingAdd && status.retries < status.maxRetries) {
    return { type: "retry", reason: `Retry pending KNT/token add (${status.retries + 1}/${status.maxRetries})` };
  }

  // A previous range attempt may have been marked before the SDK failed while
  // reading pool metadata. It was not a completed FLIPS action, so re-baseline
  // it instead of treating the failed attempt as a successful one.
  if (
    tracked.flips_range_triggered_at &&
    !tracked.flips_last_action_at &&
    !tracked.flips_pending_add &&
    tracked.flips_last_claim_token_amount == null
  ) {
    updateFlipsState(position.position, {
      flips_range_triggered_at: null,
      flips_range_baseline_progress: status.rangeProgress,
      flips_range_baseline_at: new Date().toISOString(),
    });
    return null;
  }

  // Manual positions are baselined on first observation. This prevents a
  // position already near the top of its range from triggering FLIPS
  // immediately after the bot adopts it.
  if (status.rangeProgress != null && tracked.flips_range_baseline_progress == null) {
    updateFlipsState(position.position, {
      flips_range_baseline_progress: status.rangeProgress,
      flips_range_baseline_at: new Date().toISOString(),
    });
    return null;
  }

  // Range percentage starts near 100% and decreases toward 0% as the active
  // bin moves from the upper side toward the lower side. Trigger only when it
  // crosses below the configured threshold (e.g. 50.1% -> 49.9%).
  if (!status.rangeTriggered && status.rangeProgress != null && status.rangeProgress < status.rangeTriggerPct) {
    if (Number(tracked.flips_range_baseline_progress) < Number(status.rangeTriggerPct)) return null;
    return {
      type: "range",
      reason: `FLIPS range trigger: ${status.rangeProgress.toFixed(1)}% < ${status.rangeTriggerPct}%`,
    };
  }

  const lastTimer = tracked.flips_last_time_trigger_at || tracked.deployed_at;
  const elapsed = lastTimer ? Date.now() - new Date(lastTimer).getTime() : 0;
  if (lastTimer && elapsed >= Number(status.intervalHours) * 60 * 60 * 1000) {
    return {
      type: "time",
      reason: `FLIPS time trigger: ${status.intervalHours}h interval reached`,
    };
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function addWithRetry({ position, mint, amount, trigger, settings }) {
  const maxRetries = Math.max(1, Number(settings.flips?.maxRetries || 3));
  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    updateFlipsState(position.position, { flips_retry_count: attempt });
    try {
      const result = await addTokenLiquidityToExistingPosition({
        position_address: position.position,
        token_mint: mint,
        amount,
        slippageBps: config.management.closeSlippageBps,
      });
      if (result?.success) {
        updateFlipsState(position.position, {
          flips_pending_add: null,
          flips_retry_count: 0,
          flips_last_action_at: new Date().toISOString(),
          flips_last_action_type: trigger,
          flips_last_added_token_amount: amount,
        });
        return { ...result, attempt };
      }
      lastError = result?.error || "Add liquidity returned unsuccessful result";
    } catch (error) {
      lastError = error.message;
    }
    if (attempt < maxRetries) await sleep(Math.min(15_000, 1_000 * (2 ** (attempt - 1))));
  }

  updateFlipsState(position.position, {
    flips_pending_add: { mint, amount, trigger, failed_at: new Date().toISOString() },
    flips_retry_count: maxRetries,
  });
  return { success: false, error: lastError || "Add liquidity failed", attempts: maxRetries, recovery_required: true };
}

export async function executeBotFlips(position, trigger) {
  const settings = effective(position);
  if (!settings.flips?.enabled || settings.strategy !== "flips") {
    return { success: false, skipped: true, error: "FLIPS is not active for this position" };
  }

  const tracked = getTrackedPosition(position.position);
  if (!tracked) return { success: false, error: "Tracked position metadata is missing" };

  const triggerType = trigger?.type || "time";
  const triggerReason = trigger?.reason || `FLIPS ${triggerType} trigger`;
  if (triggerType === "range" && !tracked.flips_range_triggered_at) {
    updateFlipsState(position.position, { flips_range_triggered_at: new Date().toISOString() });
  }
  if (triggerType === "time") {
    updateFlipsState(position.position, { flips_last_time_trigger_at: new Date().toISOString() });
  }

  const pending = tracked.flips_pending_add;
  if (pending?.mint && Number(pending.amount) > 0) {
    const result = await addWithRetry({ position, mint: pending.mint, amount: Number(pending.amount), trigger: pending.trigger || triggerType, settings });
    await notifyFlips({ position, trigger: triggerType, triggerReason, claim: null, add: result, retry: true });
    return result;
  }

  await notifyFlips({
    position,
    trigger: triggerType,
    triggerReason,
    phase: "triggered",
  });

  let mints;
  try {
    mints = await getExistingPositionMints({ position_address: position.position });
  } catch (error) {
    const result = { success: false, error: `Could not read position mints: ${error.message}` };
    await notifyFlips({ position, trigger: triggerType, triggerReason, claim: null, add: result });
    return result;
  }
  const tokenMint = mints.tokenXMint === SOL_MINT ? mints.tokenYMint : mints.tokenXMint;
  if (!tokenMint || tokenMint === SOL_MINT) {
    const result = { success: false, error: "No non-SOL fee token found" };
    await notifyFlips({ position, trigger: triggerType, triggerReason, claim: null, add: result });
    return result;
  }

  let before = null;
  try {
    before = await getOnChainTokenBalance(tokenMint);
  } catch (error) {
    const result = { success: false, error: `Pre-claim token balance unavailable: ${error.message}` };
    await notifyFlips({ position, trigger: triggerType, triggerReason, claim: null, add: result });
    return result;
  }

  const claim = await claimFees({ position_address: position.position });
  if (claim?.txs?.length) recordInternalTransactions(claim.txs, "bot_flips_claim", { position: position.position, trigger: triggerType });
  if (!claim?.success || claim?.dry_run) {
    const result = claim?.dry_run
      ? { success: true, dry_run: true, skipped: true, reason: "DRY RUN — claim/add not sent" }
      : { success: false, error: claim?.error || "FLIPS claim failed" };
    await notifyFlips({ position, trigger: triggerType, triggerReason, claim, add: result });
    return result;
  }

  let after;
  try {
    after = await getOnChainTokenBalance(tokenMint);
  } catch (error) {
    const result = { success: false, error: `Post-claim token balance unavailable: ${error.message}`, claim_succeeded: true };
    await notifyFlips({ position, trigger: triggerType, triggerReason, claim, add: result });
    return result;
  }
  const claimedAmount = Math.max(0, Number(after) - Number(before));
  updateFlipsState(position.position, { flips_last_claim_token_amount: claimedAmount });
  if (!(claimedAmount > 0)) {
    const result = { success: true, skipped: true, reason: "Claim completed; no non-SOL token received" };
    updateFlipsState(position.position, { flips_last_action_at: new Date().toISOString(), flips_last_action_type: triggerType });
    await notifyFlips({ position, trigger: triggerType, triggerReason, claim, add: result });
    return result;
  }

  const result = await addWithRetry({ position, mint: tokenMint, amount: claimedAmount, trigger: triggerType, settings });
  await notifyFlips({ position, trigger: triggerType, triggerReason, claim, add: result, claimedAmount });
  log(result.success ? "flips" : "flips_error", `${position.position.slice(0, 8)} ${triggerType}: ${result.success ? "completed" : result.error}`);
  return { ...result, claim, claimed_amount: claimedAmount, token_mint: tokenMint };
}

