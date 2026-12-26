/**
 * Persistent agent state — stored in state.json.
 *
 * Tracks position metadata that isn't available on-chain:
 * - When a position was deployed
 * - Strategy and bin config used
 * - When it first went out of range
 * - Actions taken (claims, rebalances)
 */

import path from "path";
import { fileURLToPath } from "url";
import { log } from "./logger.js";
import { loadRecoverableJson, saveJsonAtomic } from "./json-store.js";
import { nextLiquidityState } from "./liquidity-guard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, "state.json");

const MAX_RECENT_EVENTS = 20;
const MAX_INSTRUCTION_LENGTH = 280;

function trailingProfitFloorPct(mgmtConfig = {}) {
  const configured = Number(mgmtConfig.trailingProfitFloorPct);
  return Number.isFinite(configured) ? Math.max(0, configured) : 0;
}

function sanitizeStoredText(text, maxLen = MAX_INSTRUCTION_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() {
  const state = loadRecoverableJson(
    STATE_FILE,
    () => ({ positions: {}, recentEvents: [], lastUpdated: null }),
    { label: "state.json", log: (message) => log("state_recovery", message) },
  );
  let changed = false;
  if (!state.positions || typeof state.positions !== "object" || Array.isArray(state.positions)) {
    state.positions = {};
    changed = true;
  }
  if (!Array.isArray(state.recentEvents)) {
    state.recentEvents = [];
    changed = true;
  }
  if (!Object.prototype.hasOwnProperty.call(state, "lastUpdated")) {
    state.lastUpdated = null;
    changed = true;
  }
  if (changed) saveJsonAtomic(STATE_FILE, state);
  return state;
}

function save(state) {
  try {
    state.lastUpdated = new Date().toISOString();
    saveJsonAtomic(STATE_FILE, state);
  } catch (err) {
    log("state_error", `Failed to write state.json: ${err.message}`);
    throw err;
  }
}

// ─── Position Registry ─────────────────────────────────────────

/**
 * Record a newly deployed position.
 */
export function trackPosition({
  position,
  pool,
  pool_name,
  strategy,
  bin_range = {},
  amount_sol,
  amount_x = 0,
  active_bin,
  bin_step,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  initial_tvl = null,
  initial_mcap = null,
  initial_volume = null,
  range_policy = null,
  signal_snapshot = null,
  base_mint = null,
  deployed_at = null,
  origin = "bot",
  event_action = "deploy",
}) {
  const state = load();
  state.positions[position] = {
    position,
    pool,
    pool_name,
    base_mint,
    strategy,
    bin_range,
    amount_sol,
    amount_x,
    active_bin_at_deploy: active_bin,
    bin_step,
    volatility,
    fee_tvl_ratio,
    initial_fee_tvl_24h: fee_tvl_ratio,
    organic_score,
    initial_value_usd,
    initial_tvl: initial_tvl || null,
    initial_mcap: initial_mcap || null,
    initial_volume: initial_volume || null,
    range_policy: range_policy || null,
    signal_snapshot: signal_snapshot || null,
    deployed_at: deployed_at || new Date().toISOString(),
    origin,
    manual_adopted: origin === "manual",
    out_of_range_since: null,
    out_of_range_side: null,
    last_in_range_pnl_pct: null,
    oor_left_start_pnl_pct: null,
    oor_left_start_baseline_pnl_pct: null,
    total_out_of_range_minutes: 0,
    missing_from_chain_count: 0,
    last_claim_at: null,
    total_fees_claimed_usd: 0,
    rebalance_count: 0,
    flips_range_triggered_at: null,
    flips_range_baseline_progress: null,
    flips_range_baseline_at: null,
    flips_last_time_trigger_at: null,
    flips_last_action_at: null,
    flips_last_action_type: null,
    flips_last_claim_token_amount: null,
    flips_last_added_token_amount: null,
    flips_pending_add: null,
    flips_retry_count: 0,
    closed: false,
    closed_at: null,
    notes: [],
    peak_pnl_pct: 0,
    pending_peak_pnl_pct: null,
    pending_peak_started_at: null,
    pending_trailing_current_pnl_pct: null,
    pending_trailing_peak_pnl_pct: null,
    pending_trailing_drop_pct: null,
    pending_trailing_started_at: null,
    confirmed_trailing_exit_reason: null,
    confirmed_trailing_exit_until: null,
    trailing_active: false,
    deep_range_profit_guard_eligible_since: null,
    deep_range_profit_guard_candidate_peak_pct: null,
    deep_range_profit_guard_armed: false,
    deep_range_profit_guard_armed_at: null,
    deep_range_profit_guard_armed_notified: false,
    deep_range_profit_guard_peak_pnl_pct: null,
    deep_range_profit_guard_depth_pct: null,
    deep_range_profit_guard_yield_pct: null,
  };
  pushEvent(state, { action: event_action, position, pool_name: pool_name || pool, origin });
  save(state);
  log("state", `${origin === "manual" ? "Adopted manual" : "Tracked new"} position: ${position} in pool ${pool}`);
}

/**
 * Mark a position as out of range (sets timestamp on first detection).
 */
export function markOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (!pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    save(state);
    log("state", `Position ${position_address} marked out of range`);
  }
}

/**
 * Mark a position as back in range (clears OOR timestamp).
 */
export function markInRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (pos.out_of_range_since) {
    pos.total_out_of_range_minutes = (pos.total_out_of_range_minutes || 0) +
      Math.max(0, Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000));
    pos.out_of_range_since = null;
    save(state);
    log("state", `Position ${position_address} back in range`);
  }
}

/**
 * How many minutes has a position been out of range?
 * Returns 0 if currently in range.
 */
export function minutesOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !pos.out_of_range_since) return 0;
  const ms = Date.now() - new Date(pos.out_of_range_since).getTime();
  return Math.floor(ms / 60000);
}

export function totalMinutesOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return 0;
  const current = pos.out_of_range_since
    ? Math.max(0, Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000))
    : 0;
  return Math.max(0, pos.total_out_of_range_minutes || 0) + current;
}

/**
 * Record a fee claim event.
 */
export function recordClaim(position_address, fees_usd) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  pos.last_claim_at = new Date().toISOString();
  pos.total_fees_claimed_usd = (pos.total_fees_claimed_usd || 0) + (fees_usd || 0);
  pos.notes.push(`Claimed ~$${fees_usd?.toFixed(2) || "?"} fees at ${pos.last_claim_at}`);
  save(state);
}

export function updateFlipsState(position_address, patch = {}) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;
  Object.assign(pos, patch);
  save(state);
  return true;
}

// Called once per newly acquired snapshot, before it can reach either exit
// worker. Persist the hold so a restart cannot turn a stale deposit into PnL.
export function observePositionLiquidity(address, sample, now = Date.now()) {
  const state = load();
  const pos = state.positions[address];
  if (!pos || pos.closed) return { pnl_sync_reason: "Posisi belum terverifikasi", pnl_pct_suspicious: true };
  const previous = pos.pnl_liquidity;
  const next = nextLiquidityState(previous, sample, now);
  if (next !== previous) {
    // Older state files have no share baseline. A historical deposit increase
    // or withdrawal means an old peak may belong to a different capital base.
    if (!previous?.anchor && next.anchor) {
      const initial = finiteNumber(sample.unit === "sol" ? pos.amount_sol : pos.initial_value_usd);
      if (sample.withdrawals > 0 || (initial > 0 && sample.deposits > initial)) {
        next.capitalChanged = true;
      }
    }
    if (next.reason) {
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_started_at = null;
      pos.pending_peak_confirm_count = 0;
      pos.pending_trailing_current_pnl_pct = null;
      pos.pending_trailing_peak_pnl_pct = null;
      pos.pending_trailing_drop_pct = null;
      pos.pending_trailing_started_at = null;
      pos.confirmed_trailing_exit_reason = null;
      pos.confirmed_trailing_exit_until = null;
    } else if (previous?.capitalChanged) {
      // A new capital base can dilute the percentage without a trading loss.
      // Let confirmPeak establish a new peak from a validated observation.
      pos.peak_pnl_pct = 0;
      pos.trailing_active = false;
    }
    pos.pnl_liquidity = next;
    save(state);
    if (next.reason !== previous?.reason) {
      log("pnl_sync", `${address.slice(0, 8)}: ${next.reason || "PnL siap digunakan"}`);
    }
  }
  return { pnl_revision: next.revision, pnl_sync_reason: next.reason, pnl_pct_suspicious: !!next.reason };
}

export function isCurrentPnl(position) {
  if (position?.pnl_pct_suspicious || position?.pnl_sync_reason || finiteNumber(position?.pnl_pct) == null) return false;
  const tracked = getTrackedPosition(position.position);
  const guard = tracked?.pnl_liquidity;
  return !!tracked && !tracked.closed && !guard?.reason && guard?.revision === position.pnl_revision;
}

/**
 * Append to the recent events log (shown in every prompt).
 */
function pushEvent(state, event) {
  if (!state.recentEvents) state.recentEvents = [];
  state.recentEvents.push({ ts: new Date().toISOString(), ...event });
  if (state.recentEvents.length > MAX_RECENT_EVENTS) {
    state.recentEvents = state.recentEvents.slice(-MAX_RECENT_EVENTS);
  }
}

/**
 * Mark a position as closed.
 */
export function recordClose(position_address, reason) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  if (pos.closed) return false;
  if (pos.out_of_range_since) {
    pos.total_out_of_range_minutes = (pos.total_out_of_range_minutes || 0) +
      Math.max(0, Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000));
    pos.out_of_range_since = null;
  }
  pos.closed = true;
  pos.closed_at = new Date().toISOString();
  pos.close_reason = reason;
  delete pos.close_submitted_at;
  delete pos.close_submitted_reason;
  delete pos.close_submitted_txs;
  delete pos.close_submitted_base_mint;
  pos.notes.push(`Closed at ${pos.closed_at}: ${reason}`);
  pushEvent(state, { action: "close", position: position_address, pool_name: pos.pool_name || pos.pool, reason });
  save(state);
  log("state", `Position ${position_address} marked closed: ${reason}`);
  return true;
}

/**
 * Keep a confirmed close transaction visible while RPC account verification
 * catches up. This prevents a later position scan from mislabelling our own
 * close as an external/manual disappearance.
 */
export function recordCloseSubmitted(position_address, {
  reason = null,
  txs = [],
  base_mint = null,
} = {}) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;
  pos.close_submitted_at = new Date().toISOString();
  pos.close_submitted_reason = reason || null;
  pos.close_submitted_txs = Array.isArray(txs) ? txs.filter(Boolean) : [];
  pos.close_submitted_base_mint = base_mint || pos.base_mint || null;
  pos.notes.push(`Close submitted at ${pos.close_submitted_at}; awaiting on-chain verification`);
  save(state);
  log("state", `Position ${position_address} close transaction confirmed; awaiting account verification`);
  return true;
}

/**
 * Finalize a close that was already submitted by this bot but could not be
 * verified immediately because the RPC endpoint was temporarily unavailable.
 */
export function finalizeSubmittedClose(position_address, reason) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !pos.close_submitted_at) return false;
  const submittedAt = pos.close_submitted_at;
  pos.closed = true;
  pos.closed_at = submittedAt;
  pos.close_reason = reason || pos.close_submitted_reason || "Automated close confirmed on-chain";
  pos.notes.push(`Close confirmed on-chain at ${new Date().toISOString()}: ${pos.close_reason}`);
  delete pos.close_submitted_at;
  delete pos.close_submitted_reason;
  delete pos.close_submitted_txs;
  delete pos.close_submitted_base_mint;
  pushEvent(state, {
    action: "close",
    position: position_address,
    pool_name: pos.pool_name || pos.pool,
    reason: pos.close_reason,
  });
  save(state);
  log("state", `Position ${position_address} submitted close finalized: ${pos.close_reason}`);
  return true;
}

export function classifyGhostClose(position_address, reason) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !pos.closed || pos.close_reason !== "ghost_close") return false;
  pos.close_reason = reason || "Position no longer found on-chain; close source unknown";
  pos.notes.push(`Ghost close classified at ${new Date().toISOString()}: ${pos.close_reason}`);
  pushEvent(state, {
    action: "close_classified",
    position: position_address,
    pool_name: pos.pool_name || pos.pool,
    reason: pos.close_reason,
  });
  save(state);
  log("state", `Position ${position_address} ghost close classified: ${pos.close_reason}`);
  return true;
}

export function recordReopen(position_address, reason) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  if (!pos.closed) return true;
  const previousClosedAt = pos.closed_at || null;
  pos.closed = false;
  pos.closed_at = null;
  pos.close_reason = null;
  pos.missing_from_chain_count = 0;
  delete pos.close_submitted_at;
  delete pos.close_submitted_reason;
  delete pos.close_submitted_txs;
  delete pos.close_submitted_base_mint;
  pos.notes.push(
    `Reopened at ${new Date().toISOString()}: ${reason}` +
    (previousClosedAt ? ` (previous closed_at ${previousClosedAt})` : ""),
  );
  pushEvent(state, {
    action: "reopen",
    position: position_address,
    pool_name: pos.pool_name || pos.pool,
    reason,
  });
  save(state);
  log("state", `Position ${position_address} restored to open: ${reason}`);
  return true;
}

/**
 * Record a rebalance (close + redeploy).
 */
export function recordRebalance(old_position, new_position) {
  const state = load();
  const old = state.positions[old_position];
  if (old) {
    old.closed = true;
    old.closed_at = new Date().toISOString();
    old.notes.push(`Rebalanced into ${new_position} at ${old.closed_at}`);
  }
  const newPos = state.positions[new_position];
  if (newPos) {
    newPos.rebalance_count = (old?.rebalance_count || 0) + 1;
    newPos.notes.push(`Rebalanced from ${old_position}`);
  }
  save(state);
}

/**
 * Set a persistent instruction for a position (e.g. "hold until 5% profit").
 * Overwrites any previous instruction. Pass null to clear.
 */
export function setPositionInstruction(position_address, instruction) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  pos.instruction = sanitizeStoredText(instruction);
  save(state);
  log("state", `Position ${position_address} instruction set: ${pos.instruction}`);
  return true;
}

export function queuePeakConfirmation(position_address, candidatePnlPct, options = {}) {
  if (candidatePnlPct == null) return false;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  if (candidatePnlPct <= currentPeak) return false;

  if (options.immediate) {
    pos.peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_started_at = null;
    save(state);
    log("state", `Position ${position_address} peak PnL accepted at ${candidatePnlPct.toFixed(2)}% from relay poll`);
    return true;
  }

  const changed =
    pos.pending_peak_pnl_pct == null ||
    candidatePnlPct > pos.pending_peak_pnl_pct;

  if (!changed) return false;

  pos.pending_peak_pnl_pct = candidatePnlPct;
  pos.pending_peak_started_at = new Date().toISOString();
  save(state);
  log("state", `Position ${position_address} peak candidate ${candidatePnlPct.toFixed(2)}% queued for 15s confirmation`);
  return true;
}

export function resolvePendingPeak(position_address, currentPnlPct, toleranceRatio = 0.85) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed || pos.pending_peak_pnl_pct == null) return { confirmed: false, pending: false };

  const pendingPeak = pos.pending_peak_pnl_pct;
  pos.pending_peak_pnl_pct = null;
  pos.pending_peak_started_at = null;

  if (currentPnlPct != null && currentPnlPct >= pendingPeak * toleranceRatio) {
    pos.peak_pnl_pct = Math.max(pos.peak_pnl_pct ?? 0, pendingPeak, currentPnlPct);
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}% after recheck`);
    return { confirmed: true, peak: pos.peak_pnl_pct };
  }

  save(state);
  log("state", `Position ${position_address} rejected pending peak ${pendingPeak.toFixed(2)}% after 15s recheck (current: ${currentPnlPct ?? "?"}%)`);
  return { confirmed: false, rejected: true, pendingPeak };
}

export function queueTrailingDropConfirmation(position_address, peakPnlPct, currentPnlPct, trailingDropPct, minProfitPct = 0) {
  const floor = Math.max(0, Number.isFinite(Number(minProfitPct)) ? Number(minProfitPct) : 0);
  if (
    !Number.isFinite(Number(peakPnlPct)) ||
    !Number.isFinite(Number(currentPnlPct)) ||
    !Number.isFinite(Number(trailingDropPct)) ||
    Number(currentPnlPct) < floor
  ) return false;
  peakPnlPct = Number(peakPnlPct);
  currentPnlPct = Number(currentPnlPct);
  trailingDropPct = Number(trailingDropPct);
  const dropFromPeak = peakPnlPct - currentPnlPct;
  if (dropFromPeak < trailingDropPct) return false;

  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const changed =
    pos.pending_trailing_current_pnl_pct == null ||
    currentPnlPct < pos.pending_trailing_current_pnl_pct ||
    dropFromPeak > (pos.pending_trailing_drop_pct ?? -Infinity);

  if (!changed) return false;

  pos.pending_trailing_peak_pnl_pct = peakPnlPct;
  pos.pending_trailing_current_pnl_pct = currentPnlPct;
  pos.pending_trailing_drop_pct = dropFromPeak;
  pos.pending_trailing_started_at = new Date().toISOString();
  save(state);
  log("state", `Position ${position_address} trailing drop candidate queued: peak ${peakPnlPct.toFixed(2)}% -> current ${currentPnlPct.toFixed(2)}%`);
  return true;
}

export function resolvePendingTrailingDrop(position_address, currentPnlPct, trailingDropPct, tolerancePct = 1.0, minProfitPct = 0) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed || pos.pending_trailing_current_pnl_pct == null || pos.pending_trailing_peak_pnl_pct == null) {
    return { confirmed: false, pending: false };
  }

  const pendingCurrent = pos.pending_trailing_current_pnl_pct;
  const pendingPeak = pos.pending_trailing_peak_pnl_pct;
  const pendingDrop = pos.pending_trailing_drop_pct ?? (pendingPeak - pendingCurrent);
  const floor = Math.max(0, Number.isFinite(Number(minProfitPct)) ? Number(minProfitPct) : 0);
  const currentPnl = Number(currentPnlPct);

  pos.pending_trailing_current_pnl_pct = null;
  pos.pending_trailing_peak_pnl_pct = null;
  pos.pending_trailing_drop_pct = null;
  pos.pending_trailing_started_at = null;

  const stillNearCrash = Number.isFinite(currentPnl) && currentPnl <= pendingCurrent + tolerancePct;
  const stillDroppedEnough = Number.isFinite(currentPnl) && (pendingPeak - currentPnl) >= trailingDropPct;
  const stillProfitable = Number.isFinite(currentPnl) && currentPnl >= floor;

  if (stillNearCrash && stillDroppedEnough && stillProfitable) {
    const reason = `Trailing TP: peak ${pendingPeak.toFixed(2)}% → current ${currentPnl.toFixed(2)}% (dropped ${(pendingPeak - currentPnl).toFixed(2)}% >= ${trailingDropPct}%)`;
    pos.confirmed_trailing_exit_reason = reason;
    pos.confirmed_trailing_exit_until = new Date(Date.now() + 30_000).toISOString();
    save(state);
    log("state", `Position ${position_address} trailing drop confirmed after recheck: pending drop ${pendingDrop.toFixed(2)}%, current ${currentPnl.toFixed(2)}%`);
    return { confirmed: true, reason };
  }

  save(state);
  log("state", `Position ${position_address} rejected trailing drop after 15s recheck (pending current: ${pendingCurrent.toFixed(2)}%, current: ${currentPnlPct ?? "?"}%, profit floor: ${floor}%)`);
  return { confirmed: false, rejected: true };
}

/**
 * Confirm a new peak after N consecutive poll ticks. This replaces the old fixed
 * timer recheck for the fast RPC poller while leaving the timer functions above
 * available for compatibility.
 */
export function confirmPeak(position_address, candidatePnlPct, confirmTicks = 2) {
  if (candidatePnlPct == null) return false;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  if (candidatePnlPct <= currentPeak) {
    if (pos.pending_peak_pnl_pct != null || pos.pending_peak_confirm_count) {
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_started_at = null;
      pos.pending_peak_confirm_count = 0;
      save(state);
    }
    return false;
  }

  if (pos.pending_peak_pnl_pct != null && candidatePnlPct >= pos.pending_peak_pnl_pct) {
    pos.pending_peak_confirm_count = (pos.pending_peak_confirm_count ?? 1) + 1;
    pos.pending_peak_pnl_pct = candidatePnlPct;
  } else {
    pos.pending_peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_confirm_count = 1;
    pos.pending_peak_started_at = new Date().toISOString();
  }

  if (pos.pending_peak_confirm_count >= Math.max(1, Number(confirmTicks) || 1)) {
    pos.peak_pnl_pct = Math.max(currentPeak, pos.pending_peak_pnl_pct);
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_started_at = null;
    pos.pending_peak_confirm_count = 0;
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}% (${confirmTicks} ticks)`);
    return true;
  }

  save(state);
  return false;
}

/**
 * Confirm an exit signal after N consecutive matching poll ticks.
 */
export function registerExitSignal(position_address, signal, confirmTicks = 2, reason = null) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return { fire: false, action: null, count: 0 };

  if (!signal) {
    if (pos.pending_exit_action != null || pos.pending_exit_count) {
      pos.pending_exit_action = null;
      pos.pending_exit_count = 0;
      pos.pending_exit_started_at = null;
      save(state);
    }
    return { fire: false, action: null, count: 0 };
  }

  if (pos.pending_exit_action === signal) {
    pos.pending_exit_count = (pos.pending_exit_count ?? 1) + 1;
  } else {
    pos.pending_exit_action = signal;
    pos.pending_exit_count = 1;
    pos.pending_exit_started_at = new Date().toISOString();
  }
  pos.last_exit_action = signal;
  pos.last_exit_reason = reason || signal;
  pos.last_exit_signal_at = new Date().toISOString();

  const count = pos.pending_exit_count;
  const fire = count >= Math.max(1, Number(confirmTicks) || 1);
  if (fire) {
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
  }
  save(state);
  if (fire) log("state", `Position ${position_address} exit signal "${signal}" confirmed (${confirmTicks} ticks)`);
  return { fire, action: signal, count };
}

/**
 * Stop-loss exits prioritize capital protection over multi-tick noise filtering.
 * Other exits keep the normal confirmation count configured for the PnL poller.
 */
export function getExitSignalConfirmTicks(signal, defaultTicks = 2, stopLossTicks = 1, deepRangeProfitTicks = 1) {
  const normalized = String(signal || "").toUpperCase();
  const isStopLoss = normalized === "STOP_LOSS" || normalized === "EMERGENCY_STOP_LOSS";
  const isDeepRangeProfit = normalized === "DEEP_RANGE_PROFIT_TP";
  const configured = isStopLoss ? stopLossTicks : isDeepRangeProfit ? deepRangeProfitTicks : defaultTicks;
  return Math.max(1, Math.round(Number(configured) || 1));
}

export function isImmediateStopLossSignal(signal) {
  const normalized = String(signal || "").toUpperCase();
  return normalized === "STOP_LOSS" || normalized === "EMERGENCY_STOP_LOSS";
}

export function isUrgentExitSignal(signal) {
  const normalized = String(signal || "").toUpperCase();
  return isImmediateStopLossSignal(normalized) || normalized === "DEEP_RANGE_PROFIT_TP";
}

/**
 * Get all tracked positions (optionally filter open-only).
 */
export function getTrackedPositions(openOnly = false) {
  const state = load();
  const all = Object.values(state.positions);
  return openOnly ? all.filter((p) => !p.closed) : all;
}

/**
 * Get a single tracked position.
 */
export function getTrackedPosition(position_address) {
  const state = load();
  return state.positions[position_address] || null;
}

export function claimDeepRangeProfitGuardArmedNotification(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos?.deep_range_profit_guard_armed || pos.deep_range_profit_guard_armed_notified) return null;
  pos.deep_range_profit_guard_armed_notified = true;
  save(state);
  return {
    pair: pos.pool_name || pos.pool || position_address,
    peak_pnl_pct: pos.deep_range_profit_guard_peak_pnl_pct ?? null,
    depth_pct: pos.deep_range_profit_guard_depth_pct ?? null,
    yield_pct: pos.deep_range_profit_guard_yield_pct ?? null,
  };
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clampPct(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function computeDownsideRangeDepthPct(activeBin, lowerBin, upperBin) {
  const active = finiteNumber(activeBin);
  const lower = finiteNumber(lowerBin);
  const upper = finiteNumber(upperBin);
  if (active == null || lower == null || upper == null || upper <= lower) return null;
  return clampPct(((upper - active) / (upper - lower)) * 100);
}

function detectBearishChartSignal(positionData = {}) {
  const candidates = [
    positionData.chart_trend,
    positionData.indicator_trend,
    positionData.trend,
    positionData.entry_trend,
    positionData.supertrend_direction,
    positionData.supertrendDirection,
    positionData.gmgn_price_action?.trend,
    positionData.gmgn_price_action?.supertrend?.direction,
    positionData.indicator_signal?.trend,
    positionData.indicator_signal?.supertrendDirection,
  ];
  return candidates.some((value) => String(value || "").toLowerCase().includes("bearish"));
}

export function evaluateInRangeDangerGuard(positionData = {}, trackedPosition = null, mgmtConfig = {}) {
  if (!mgmtConfig.inRangeDangerGuardEnabled) return null;
  if (positionData.pnl_pct_suspicious) return null;
  if (positionData.in_range !== true) return null;

  const currentPnlPct = finiteNumber(positionData.pnl_pct);
  const threshold = -Math.abs(finiteNumber(mgmtConfig.inRangeDangerPnlPct) ?? 6);
  if (currentPnlPct == null || currentPnlPct > threshold) return null;

  const ageMinutes = finiteNumber(positionData.age_minutes)
    ?? (trackedPosition?.deployed_at ? Math.floor((Date.now() - new Date(trackedPosition.deployed_at).getTime()) / 60000) : null);
  const minAge = Math.max(0, finiteNumber(mgmtConfig.inRangeDangerMinAgeMinutes) ?? 30);
  if (ageMinutes != null && ageMinutes < minAge) return null;

  const signals = [];

  if (mgmtConfig.inRangeDangerUseChartBearish && detectBearishChartSignal(positionData)) {
    signals.push("chart bearish");
  }

  const initialTvl = finiteNumber(trackedPosition?.initial_tvl);
  const currentTvl = finiteNumber(positionData.current_tvl);
  const tvlDropThreshold = -Math.abs(finiteNumber(mgmtConfig.inRangeDangerTvlDropPct) ?? 20);
  if (initialTvl != null && initialTvl > 0 && currentTvl != null && currentTvl > 0) {
    const tvlChangePct = ((currentTvl - initialTvl) / initialTvl) * 100;
    if (tvlChangePct <= tvlDropThreshold) {
      signals.push(`TVL ${tvlChangePct.toFixed(0)}%`);
    }
  }

  const feePerTvl = finiteNumber(positionData.fee_per_tvl_24h);
  const lowFeeThreshold = finiteNumber(mgmtConfig.inRangeDangerLowFeeTvlPct ?? mgmtConfig.minFeePerTvl24h);
  if (feePerTvl != null && lowFeeThreshold != null && feePerTvl < lowFeeThreshold) {
    signals.push(`low fee ${feePerTvl.toFixed(2)}% < ${lowFeeThreshold}%`);
  }

  const activeBin = finiteNumber(positionData.active_bin);
  const lowerBin = finiteNumber(positionData.lower_bin ?? trackedPosition?.bin_range?.min);
  const upperBin = finiteNumber(positionData.upper_bin ?? trackedPosition?.bin_range?.max);
  const lowerRangePctThreshold = finiteNumber(mgmtConfig.inRangeDangerLowerRangePct);
  if (
    activeBin != null &&
    lowerBin != null &&
    upperBin != null &&
    upperBin > lowerBin &&
    lowerRangePctThreshold != null
  ) {
    const rangePositionPct = ((activeBin - lowerBin) / (upperBin - lowerBin)) * 100;
    if (rangePositionPct <= lowerRangePctThreshold) {
      signals.push(`near lower range ${rangePositionPct.toFixed(0)}%`);
    }
  }

  const needed = Math.max(1, Math.round(finiteNumber(mgmtConfig.inRangeDangerNeedSignals) ?? 2));
  if (signals.length < needed) return null;

  return {
    action: "IN_RANGE_DANGER",
    reason: `In-range danger: PnL ${currentPnlPct.toFixed(2)}% <= ${threshold}%; signals ${signals.slice(0, 4).join(", ")} (${signals.length}/${needed})`,
    signals,
    current_pnl_pct: currentPnlPct,
    threshold_pct: threshold,
  };
}

export function evaluateDeepRangeLowYieldProfitGuard(positionData = {}, trackedPosition = null, mgmtConfig = {}) {
  if (!mgmtConfig.deepRangeLowYieldProfitGuardEnabled || !trackedPosition) {
    return { changed: false, armedNow: false, exit: null };
  }
  if (positionData.pnl_pct_suspicious) {
    return { changed: false, armedNow: false, exit: null };
  }

  const currentPnlPct = finiteNumber(positionData.pnl_pct);
  if (currentPnlPct == null) return { changed: false, armedNow: false, exit: null };

  const activeBin = finiteNumber(positionData.active_bin);
  const lowerBin = finiteNumber(positionData.lower_bin ?? trackedPosition.bin_range?.min);
  const upperBin = finiteNumber(positionData.upper_bin ?? trackedPosition.bin_range?.max);
  const depthPct = computeDownsideRangeDepthPct(activeBin, lowerBin, upperBin);
  const yieldPct = finiteNumber(positionData.fee_per_tvl_24h);
  const ageMinutes = finiteNumber(positionData.age_minutes)
    ?? (trackedPosition.deployed_at
      ? Math.floor((Date.now() - new Date(trackedPosition.deployed_at).getTime()) / 60000)
      : null);
  const depthThreshold = Math.max(0, Math.min(100, finiteNumber(mgmtConfig.deepRangeLowYieldProfitGuardDepthPct) ?? 50));
  const maxYieldPct = Math.max(0, finiteNumber(mgmtConfig.deepRangeLowYieldProfitGuardMaxYieldPct) ?? 30);
  const minAgeMinutes = Math.max(0, finiteNumber(mgmtConfig.deepRangeLowYieldProfitGuardMinAgeMinutes) ?? 30);
  const activationPnlPct = Math.max(0.01, finiteNumber(mgmtConfig.deepRangeLowYieldProfitGuardActivationPnlPct) ?? 1);
  const trailingDropPct = Math.max(0.01, finiteNumber(mgmtConfig.deepRangeLowYieldProfitGuardTrailingDropPct) ?? 0.5);
  const profitFloorPct = Math.max(0, Math.min(
    activationPnlPct - 0.01,
    finiteNumber(mgmtConfig.deepRangeLowYieldProfitGuardProfitFloorPct) ?? 0.25,
  ));
  let changed = false;
  let armedNow = false;

  if (!trackedPosition.deep_range_profit_guard_armed) {
    const eligible =
      positionData.in_range === true &&
      depthPct != null &&
      depthPct >= depthThreshold &&
      yieldPct != null &&
      yieldPct < maxYieldPct &&
      (ageMinutes == null || ageMinutes >= minAgeMinutes);

    if (!eligible) {
      if (
        trackedPosition.deep_range_profit_guard_eligible_since != null ||
        trackedPosition.deep_range_profit_guard_candidate_peak_pct != null
      ) {
        trackedPosition.deep_range_profit_guard_eligible_since = null;
        trackedPosition.deep_range_profit_guard_candidate_peak_pct = null;
        changed = true;
      }
      return { changed, armedNow, exit: null };
    }

    if (!trackedPosition.deep_range_profit_guard_eligible_since) {
      trackedPosition.deep_range_profit_guard_eligible_since = new Date().toISOString();
      trackedPosition.deep_range_profit_guard_candidate_peak_pct = currentPnlPct;
      changed = true;
    } else if (
      trackedPosition.deep_range_profit_guard_candidate_peak_pct == null ||
      currentPnlPct > trackedPosition.deep_range_profit_guard_candidate_peak_pct
    ) {
      trackedPosition.deep_range_profit_guard_candidate_peak_pct = currentPnlPct;
      changed = true;
    }

    const candidatePeak = finiteNumber(trackedPosition.deep_range_profit_guard_candidate_peak_pct) ?? currentPnlPct;
    if (candidatePeak < activationPnlPct || currentPnlPct <= profitFloorPct) {
      return { changed, armedNow, exit: null };
    }

    trackedPosition.deep_range_profit_guard_armed = true;
    trackedPosition.deep_range_profit_guard_armed_at = new Date().toISOString();
    trackedPosition.deep_range_profit_guard_peak_pnl_pct = candidatePeak;
    trackedPosition.deep_range_profit_guard_depth_pct = depthPct;
    trackedPosition.deep_range_profit_guard_yield_pct = yieldPct;
    if (mgmtConfig.deepRangeLowYieldProfitGuardApplyCooldown !== false) {
      trackedPosition.low_yield_deep_range_triggered = true;
      trackedPosition.low_yield_deep_range_triggered_at = trackedPosition.low_yield_deep_range_triggered_at || new Date().toISOString();
      trackedPosition.low_yield_deep_range_yield_pct = yieldPct;
      trackedPosition.low_yield_deep_range_depth_pct = depthPct;
    }
    changed = true;
    armedNow = true;
  }

  const previousPeak = finiteNumber(trackedPosition.deep_range_profit_guard_peak_pnl_pct) ?? currentPnlPct;
  const peakPnlPct = Math.max(previousPeak, currentPnlPct);
  if (peakPnlPct !== previousPeak) {
    trackedPosition.deep_range_profit_guard_peak_pnl_pct = peakPnlPct;
    changed = true;
  }

  const cooldownLabel = mgmtConfig.deepRangeLowYieldProfitGuardApplyCooldown !== false
    ? "Low-yield deep range profit guard"
    : "Deep-range profit guard";
  const detail = `depth ${Number(trackedPosition.deep_range_profit_guard_depth_pct ?? depthPct).toFixed(1)}%, yield ${Number(trackedPosition.deep_range_profit_guard_yield_pct ?? yieldPct).toFixed(2)}%`;
  if (currentPnlPct <= profitFloorPct) {
    return {
      changed,
      armedNow,
      exit: {
        action: "DEEP_RANGE_PROFIT_TP",
        reason: `${cooldownLabel}: profit floor ${currentPnlPct.toFixed(2)}% <= ${profitFloorPct.toFixed(2)}% after peak ${peakPnlPct.toFixed(2)}%; ${detail}`,
        peak_pnl_pct: peakPnlPct,
        current_pnl_pct: currentPnlPct,
      },
    };
  }

  const dropFromPeakPct = peakPnlPct - currentPnlPct;
  if (dropFromPeakPct >= trailingDropPct) {
    return {
      changed,
      armedNow,
      exit: {
        action: "DEEP_RANGE_PROFIT_TP",
        reason: `${cooldownLabel}: peak ${peakPnlPct.toFixed(2)}% -> current ${currentPnlPct.toFixed(2)}% (dropped ${dropFromPeakPct.toFixed(2)}% >= ${trailingDropPct}%); ${detail}`,
        peak_pnl_pct: peakPnlPct,
        current_pnl_pct: currentPnlPct,
        drop_from_peak_pct: dropFromPeakPct,
      },
    };
  }

  return { changed, armedNow, exit: null };
}

/**
 * Summarize state for the agent system prompt.
 */
export function getStateSummary() {
  const state = load();
  const open = Object.values(state.positions).filter((p) => !p.closed);
  const closed = Object.values(state.positions).filter((p) => p.closed);
  const totalFeesClaimed = Object.values(state.positions)
    .reduce((sum, p) => sum + (p.total_fees_claimed_usd || 0), 0);

  return {
    open_positions: open.length,
    closed_positions: closed.length,
    total_fees_claimed_usd: Math.round(totalFeesClaimed * 100) / 100,
    positions: open.map((p) => ({
      position: p.position,
      pool: p.pool,
      strategy: p.strategy,
      deployed_at: p.deployed_at,
      out_of_range_since: p.out_of_range_since,
      minutes_out_of_range: minutesOutOfRange(p.position),
      total_fees_claimed_usd: p.total_fees_claimed_usd,
      initial_fee_tvl_24h: p.initial_fee_tvl_24h,
      rebalance_count: p.rebalance_count,
      instruction: p.instruction || null,
    })),
    last_updated: state.lastUpdated,
    recent_events: (state.recentEvents || []).slice(-10),
  };
}

/**
 * Check all exit conditions for a position (trailing TP, stop loss, OOR, low yield).
 * Updates peak_pnl_pct, trailing_active, and OOR state.
 * @param {string} position_address
 * @param {object} positionData - fields from getMyPositions: pnl_pct, in_range, fee_per_tvl_24h
 * @param {object} mgmtConfig
 * Returns { action, reason } or null if no exit needed.
 */
export function updatePnlAndCheckExits(position_address, positionData, mgmtConfig) {
  const { pnl_pct: currentPnlPct, pnl_pct_suspicious, in_range, fee_per_tvl_24h } = positionData;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return null;
  const activeBin = positionData.active_bin;
  const lowerBin = positionData.lower_bin ?? pos.bin_range?.min ?? null;
  const upperBin = positionData.upper_bin ?? pos.bin_range?.max ?? null;
  const isBelowRange =
    activeBin != null &&
    lowerBin != null &&
    Number(activeBin) < Number(lowerBin);
  const isAboveRange =
    activeBin != null &&
    upperBin != null &&
    Number(activeBin) > Number(upperBin);
  const oorSide = isBelowRange ? "left" : isAboveRange ? "right" : in_range === false ? "unknown" : null;
  const stopLossMode = mgmtConfig.stopLossMode || "oor_left";
  const trailingFloorPct = trailingProfitFloorPct(mgmtConfig);
  const useOorLeftStopLoss = stopLossMode === "oor_left";
  const useImmediateOorDumpStopLoss =
    useOorLeftStopLoss && mgmtConfig.oorDumpImmediateStopLossEnabled === true;
  const normalStopLossThreshold = mgmtConfig.stopLossPct == null
    ? null
    : -Math.abs(Number(mgmtConfig.stopLossPct));
  const oorLeftStopLossThreshold = (mgmtConfig.oorDumpStopLossPct ?? mgmtConfig.oorLeftStopLossPct) == null
    ? null
    : -Math.abs(Number(mgmtConfig.oorDumpStopLossPct ?? mgmtConfig.oorLeftStopLossPct));
  const rangeDepthPct = computeDownsideRangeDepthPct(activeBin, lowerBin, upperBin);

  if (pos.confirmed_trailing_exit_until) {
    if (new Date(pos.confirmed_trailing_exit_until).getTime() > Date.now() && pos.confirmed_trailing_exit_reason) {
      const reason = pos.confirmed_trailing_exit_reason;
      pos.confirmed_trailing_exit_reason = null;
      pos.confirmed_trailing_exit_until = null;
      save(state);
      if (!pnl_pct_suspicious && Number.isFinite(Number(currentPnlPct)) && Number(currentPnlPct) >= trailingFloorPct) {
        return { action: "TRAILING_TP", reason, confirmed_recheck: true };
      }
      log("state", `Position ${position_address} stale trailing exit discarded: current PnL ${currentPnlPct ?? "?"}% is below profit floor ${trailingFloorPct}%`);
    }
    pos.confirmed_trailing_exit_reason = null;
    pos.confirmed_trailing_exit_until = null;
  }

  let changed = false;

  pos.last_observed_at = new Date().toISOString();
  pos.last_pnl_pct = !pnl_pct_suspicious && currentPnlPct != null && Number.isFinite(Number(currentPnlPct))
    ? Number(currentPnlPct)
    : pos.last_pnl_pct ?? null;
  if (!pnl_pct_suspicious) pos.last_pnl_usd = finiteNumber(positionData.pnl_usd ?? positionData.pnl_true_usd);
  pos.last_pnl_pct_suspicious = !!pnl_pct_suspicious;
  pos.last_in_range = in_range ?? null;
  pos.last_active_bin = activeBin ?? null;
  pos.last_range_depth_pct = rangeDepthPct;
  if (rangeDepthPct != null) {
    pos.max_range_depth_pct = Math.max(Number(pos.max_range_depth_pct ?? 0), rangeDepthPct);
  }
  pos.last_total_value_usd = finiteNumber(positionData.total_value_usd);
  pos.last_unclaimed_fees_usd = finiteNumber(positionData.unclaimed_fees_usd);
  pos.last_fee_per_tvl_24h = finiteNumber(fee_per_tvl_24h);
  pos.last_age_minutes = finiteNumber(positionData.age_minutes);
  changed = true;

  if (!pnl_pct_suspicious && currentPnlPct != null && Number.isFinite(Number(currentPnlPct)) && in_range === true) {
    pos.last_in_range_pnl_pct = Number(currentPnlPct);
    changed = true;
  }

  // Activate trailing TP once trigger threshold is reached
  if (!pnl_pct_suspicious && mgmtConfig.trailingTakeProfit && !pos.trailing_active && (pos.peak_pnl_pct ?? 0) >= mgmtConfig.trailingTriggerPct) {
    pos.trailing_active = true;
    changed = true;
    log("state", `Position ${position_address} trailing TP activated (confirmed peak: ${pos.peak_pnl_pct}%)`);
  }

  // Update OOR state
  if (in_range === false && !pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    pos.out_of_range_side = oorSide;
    if (oorSide === "left") {
      pos.oor_left_start_pnl_pct = !pnl_pct_suspicious && currentPnlPct != null ? Number(currentPnlPct) : null;
      pos.oor_left_start_baseline_pnl_pct = pos.last_in_range_pnl_pct ?? pos.oor_left_start_pnl_pct;
    }
    changed = true;
    log("state", `Position ${position_address} marked out of range${oorSide ? ` (${oorSide})` : ""}`);
  } else if (in_range === false && pos.out_of_range_since && oorSide && pos.out_of_range_side !== oorSide) {
    pos.out_of_range_side = oorSide;
    if (oorSide === "left" && pos.oor_left_start_baseline_pnl_pct == null) {
      pos.oor_left_start_pnl_pct = !pnl_pct_suspicious && currentPnlPct != null ? Number(currentPnlPct) : null;
      pos.oor_left_start_baseline_pnl_pct = pos.last_in_range_pnl_pct ?? pos.oor_left_start_pnl_pct;
    }
    changed = true;
  } else if (in_range === true && pos.out_of_range_since) {
    pos.total_out_of_range_minutes = (pos.total_out_of_range_minutes || 0) +
      Math.max(0, Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000));
    pos.out_of_range_since = null;
    pos.out_of_range_side = null;
    pos.oor_left_start_pnl_pct = null;
    pos.oor_left_start_baseline_pnl_pct = null;
    changed = true;
    log("state", `Position ${position_address} back in range`);
  }

  if (changed) save(state);

  // ── Stop loss ──────────────────────────────────────────────────────
  if (
    !useOorLeftStopLoss &&
    !pnl_pct_suspicious &&
    currentPnlPct != null &&
    Number.isFinite(normalStopLossThreshold) &&
    currentPnlPct <= normalStopLossThreshold
  ) {
    return {
      action: "STOP_LOSS",
      reason: `Stop loss: PnL ${currentPnlPct.toFixed(2)}% <= ${normalStopLossThreshold}%`,
    };
  }

  if (
    useOorLeftStopLoss &&
    !pnl_pct_suspicious &&
    currentPnlPct != null &&
    isBelowRange &&
    pos.out_of_range_since
  ) {
    if (useImmediateOorDumpStopLoss) {
      return {
        action: "STOP_LOSS",
        reason: `OOR-dump immediate stop loss: price left range (active bin ${activeBin} < lower bin ${lowerBin}); current PnL ${currentPnlPct.toFixed(2)}%`,
      };
    }

    const baseline = Number.isFinite(Number(pos.oor_left_start_baseline_pnl_pct))
      ? Number(pos.oor_left_start_baseline_pnl_pct)
      : Number(currentPnlPct);
    const trigger = baseline + oorLeftStopLossThreshold;
    if (currentPnlPct <= trigger) {
      return {
        action: "STOP_LOSS",
        reason: `OOR-dump stop loss: baseline ${baseline.toFixed(2)}% + ${oorLeftStopLossThreshold}% => ${trigger.toFixed(2)}%; current ${currentPnlPct.toFixed(2)}%`,
      };
    }
    log("state", `OOR-dump SL armed for ${position_address}: current ${Number(currentPnlPct).toFixed(2)}%, trigger ${trigger.toFixed(2)}%`);
  }

  if (
    useOorLeftStopLoss &&
    !pnl_pct_suspicious &&
    currentPnlPct != null &&
    mgmtConfig.emergencyPnlStopLossPct != null &&
    Number.isFinite(Number(mgmtConfig.emergencyPnlStopLossPct)) &&
    currentPnlPct <= -Math.abs(Number(mgmtConfig.emergencyPnlStopLossPct))
  ) {
    return {
      action: "EMERGENCY_STOP_LOSS",
      reason: `Emergency PnL stop loss: PnL ${currentPnlPct.toFixed(2)}% <= ${-Math.abs(Number(mgmtConfig.emergencyPnlStopLossPct))}%`,
    };
  }

  const deepRangeProfitGuard = evaluateDeepRangeLowYieldProfitGuard(positionData, pos, mgmtConfig);
  if (deepRangeProfitGuard.changed) save(state);
  if (deepRangeProfitGuard.armedNow) {
    log(
      "state",
      `Deep-range low-yield profit guard armed for ${position_address}: peak ${Number(pos.deep_range_profit_guard_peak_pnl_pct).toFixed(2)}%, depth ${Number(pos.deep_range_profit_guard_depth_pct).toFixed(1)}%, yield ${Number(pos.deep_range_profit_guard_yield_pct).toFixed(2)}%`,
    );
  }
  if (deepRangeProfitGuard.exit) return deepRangeProfitGuard.exit;

  // ── Whale Exit (TVL Drop Guard) ───────────────────────────────────────
  const dangerGuard = evaluateInRangeDangerGuard(positionData, pos, mgmtConfig);
  if (dangerGuard) return dangerGuard;

  if (
    mgmtConfig.lowYieldDeepRangeGuardEnabled &&
    rangeDepthPct != null &&
    fee_per_tvl_24h != null
  ) {
    const triggerPct = finiteNumber(mgmtConfig.lowYieldDeepRangeTriggerPct) ?? 70;
    const maxYieldPct = finiteNumber(mgmtConfig.lowYieldDeepRangeMaxYieldPct) ?? 50;
    const minAge = Math.max(0, finiteNumber(mgmtConfig.lowYieldDeepRangeMinAgeMinutes) ?? 0);
    const ageMinutes = finiteNumber(positionData.age_minutes)
      ?? (pos.deployed_at ? Math.floor((Date.now() - new Date(pos.deployed_at).getTime()) / 60000) : null);
    if (
      rangeDepthPct >= triggerPct &&
      Number(fee_per_tvl_24h) < maxYieldPct &&
      (ageMinutes == null || ageMinutes >= minAge)
    ) {
      const firstTriggered = pos.low_yield_deep_range_triggered !== true;
      pos.low_yield_deep_range_triggered = true;
      pos.low_yield_deep_range_triggered_at = pos.low_yield_deep_range_triggered_at || new Date().toISOString();
      pos.low_yield_deep_range_yield_pct = Number(fee_per_tvl_24h);
      pos.low_yield_deep_range_depth_pct = rangeDepthPct;
      save(state);
      if (firstTriggered) {
        log("state", `Low-yield deep range marked for ${position_address}: range depth ${rangeDepthPct.toFixed(1)}% >= ${triggerPct}%, yield ${Number(fee_per_tvl_24h).toFixed(2)}% < ${maxYieldPct}%`);
      }
    }
  }

  if (mgmtConfig.whaleExitEnabled && pos.initial_tvl != null && pos.initial_tvl > 0) {
    const currentTvl = positionData.current_tvl;
    const ageMinutes = positionData.age_minutes ?? (pos.deployed_at ? Math.floor((Date.now() - new Date(pos.deployed_at).getTime()) / 60000) : null);
    const minAge = mgmtConfig.whaleExitMinAgeMinutes ?? 10;
    if (currentTvl != null && currentTvl > 0 && ageMinutes != null && ageMinutes >= minAge) {
      const tvlChangePct = ((currentTvl - pos.initial_tvl) / pos.initial_tvl) * 100;
      const threshold = mgmtConfig.whaleExitTvlDropPct ?? -30;
      if (tvlChangePct <= threshold) {
        const initialTvlK = (pos.initial_tvl / 1000).toFixed(0);
        const currentTvlK = (currentTvl / 1000).toFixed(0);
        return {
          action: "WHALE_EXIT",
          reason: `Whale exit: TVL ${tvlChangePct.toFixed(0)}% since entry ($${initialTvlK}k→$${currentTvlK}k)`,
        };
      }
    }
  }

  // ── Trailing TP ────────────────────────────────────────────────
  if (
    !pnl_pct_suspicious &&
    pos.trailing_active &&
    Number.isFinite(Number(currentPnlPct)) &&
    Number(currentPnlPct) >= trailingFloorPct
  ) {
    const dropFromPeak = pos.peak_pnl_pct - Number(currentPnlPct);
    if (dropFromPeak >= mgmtConfig.trailingDropPct) {
      return {
        action: "TRAILING_TP",
        reason: `Trailing TP: peak ${pos.peak_pnl_pct.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${mgmtConfig.trailingDropPct}%)`,
        needs_confirmation: true,
        peak_pnl_pct: pos.peak_pnl_pct,
        current_pnl_pct: currentPnlPct,
        drop_from_peak_pct: dropFromPeak,
      };
    }
  }

  // ── Out of range too long ──────────────────────────────────────
  if (pos.out_of_range_since) {
    const minutesOOR = Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000);
    const waitLimit = pos.out_of_range_side === "left"
      ? (mgmtConfig.outOfRangeDumpWaitMinutes ?? mgmtConfig.outOfRangeLeftWaitMinutes ?? mgmtConfig.outOfRangeWaitMinutes)
      : pos.out_of_range_side === "right"
        ? (mgmtConfig.outOfRangePumpWaitMinutes ?? mgmtConfig.outOfRangeRightWaitMinutes ?? mgmtConfig.outOfRangeWaitMinutes)
        : mgmtConfig.outOfRangeWaitMinutes;
    if (minutesOOR >= waitLimit) {
      return {
        action: "OUT_OF_RANGE",
        reason: `Out of range ${pos.out_of_range_side || "unknown"} for ${minutesOOR}m (limit: ${waitLimit}m)`,
      };
    }
  }

  // ── Low yield (only after position has had time to accumulate fees) ───
  const { age_minutes } = positionData;
  const minAgeForYieldCheck = mgmtConfig.minAgeBeforeYieldCheck ?? 60;
  const deepRangeProfitGuardOwnsLowYieldExit =
    mgmtConfig.deepRangeLowYieldProfitGuardEnabled &&
    (pos.deep_range_profit_guard_eligible_since || pos.deep_range_profit_guard_armed);
  if (
    !deepRangeProfitGuardOwnsLowYieldExit &&
    fee_per_tvl_24h != null &&
    mgmtConfig.minFeePerTvl24h != null &&
    fee_per_tvl_24h < mgmtConfig.minFeePerTvl24h &&
    (age_minutes == null || age_minutes >= minAgeForYieldCheck)
  ) {
    return {
      action: "LOW_YIELD",
      reason: `Low yield: fee/TVL ${fee_per_tvl_24h.toFixed(2)}% < min ${mgmtConfig.minFeePerTvl24h}% (age: ${age_minutes ?? "?"}m)`,
    };
  }

  return null;
}

// ─── Briefing Tracking ─────────────────────────────────────────

/**
 * Get the date (YYYY-MM-DD UTC) when the last briefing was sent.
 */
export function getLastBriefingDate() {
  const state = load();
  return state._lastBriefingDate || null;
}

function jakartaDateKey(date = new Date()) {
  const jakarta = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  return jakarta.toISOString().slice(0, 10);
}

/**
 * Record that the briefing was sent today.
 */
export function setLastBriefingDate() {
  const state = load();
  state._lastBriefingDate = jakartaDateKey();
  save(state);
}

/**
 * Reconcile local state with actual on-chain positions.
 * Marks any local open positions as closed if they are not in the on-chain list.
 * Also records a ghost-close entry in pool-memory so cooldowns still apply.
 */
const SYNC_GRACE_MS = 5 * 60_000; // don't auto-close positions deployed < 5 min ago
const MISSING_CONFIRMATIONS_REQUIRED = 3;

export function syncOpenPositions(active_addresses, { onGhostClose } = {}) {
  const state = load();
  const activeSet = new Set(active_addresses);
  let changed = false;
  const ghostClosed = [];

  for (const posId in state.positions) {
    const pos = state.positions[posId];
    if (pos.closed) continue;
    if (activeSet.has(posId)) {
      if (pos.missing_from_chain_count) {
        pos.missing_from_chain_count = 0;
        changed = true;
      }
      continue;
    }

    // Grace period: newly deployed positions may not be indexed yet
    const deployedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
    if (Date.now() - deployedAt < SYNC_GRACE_MS) {
      log("state", `Position ${posId} not on-chain yet — within grace period, skipping auto-close`);
      continue;
    }

    pos.missing_from_chain_count = (pos.missing_from_chain_count || 0) + 1;
    changed = true;
    if (pos.missing_from_chain_count < MISSING_CONFIRMATIONS_REQUIRED) {
      log("state", `Position ${posId} missing from on-chain data (${pos.missing_from_chain_count}/${MISSING_CONFIRMATIONS_REQUIRED}); waiting for confirmation`);
      continue;
    }

    if (pos.out_of_range_since) {
      pos.total_out_of_range_minutes = (pos.total_out_of_range_minutes || 0) +
        Math.max(0, Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000));
      pos.out_of_range_since = null;
    }
    pos.closed = true;
    pos.closed_at = new Date().toISOString();
    pos.close_reason = "ghost_close";
    pos.notes.push(`Auto-closed during state sync (not found on-chain)`);
    changed = true;
    log("state", `Position ${posId} auto-closed (missing from on-chain data)`);

    // Collect ghost-close data for pool-memory recording
    ghostClosed.push({
      position: posId,
      pool: pos.pool,
      pool_name: pos.pool_name || null,
      base_mint: pos.base_mint || null,
      strategy: pos.strategy || null,
      bin_range: pos.bin_range || null,
      bin_step: pos.bin_step || null,
      volatility: pos.volatility ?? null,
      fee_tvl_ratio: pos.fee_tvl_ratio || null,
      organic_score: pos.organic_score || null,
      amount_sol: pos.amount_sol || null,
      initial_value_usd: pos.initial_value_usd || null,
      total_fees_claimed_usd: pos.total_fees_claimed_usd || 0,
      total_out_of_range_minutes: pos.total_out_of_range_minutes || 0,
      deployed_at: pos.deployed_at || null,
      close_submitted_at: pos.close_submitted_at || null,
      close_submitted_reason: pos.close_submitted_reason || null,
      close_submitted_txs: pos.close_submitted_txs || [],
      close_submitted_base_mint: pos.close_submitted_base_mint || null,
      last_exit_action: pos.last_exit_action || null,
      last_exit_reason: pos.last_exit_reason || null,
      last_exit_signal_at: pos.last_exit_signal_at || null,
      pending_exit_action: pos.pending_exit_action || null,
      pending_exit_count: pos.pending_exit_count || 0,
      pending_exit_started_at: pos.pending_exit_started_at || null,
      last_observed_at: pos.last_observed_at || null,
      last_pnl_pct: pos.last_pnl_pct ?? null,
      last_pnl_usd: pos.last_pnl_usd ?? null,
      last_pnl_pct_suspicious: !!pos.last_pnl_pct_suspicious,
      last_in_range: pos.last_in_range ?? null,
      last_active_bin: pos.last_active_bin ?? null,
      last_range_depth_pct: pos.last_range_depth_pct ?? null,
      max_range_depth_pct: pos.max_range_depth_pct ?? null,
      last_total_value_usd: pos.last_total_value_usd ?? null,
      last_unclaimed_fees_usd: pos.last_unclaimed_fees_usd ?? null,
      last_fee_per_tvl_24h: pos.last_fee_per_tvl_24h ?? null,
      last_age_minutes: pos.last_age_minutes ?? null,
      last_in_range_pnl_pct: pos.last_in_range_pnl_pct ?? null,
      peak_pnl_pct: pos.peak_pnl_pct ?? null,
      trailing_active: !!pos.trailing_active,
      oor_left_start_baseline_pnl_pct: pos.oor_left_start_baseline_pnl_pct ?? null,
      out_of_range_side: pos.out_of_range_side || null,
      low_yield_deep_range_triggered: !!pos.low_yield_deep_range_triggered,
      low_yield_deep_range_triggered_at: pos.low_yield_deep_range_triggered_at || null,
      low_yield_deep_range_yield_pct: pos.low_yield_deep_range_yield_pct ?? null,
      low_yield_deep_range_depth_pct: pos.low_yield_deep_range_depth_pct ?? null,
      deep_range_profit_guard_eligible_since: pos.deep_range_profit_guard_eligible_since || null,
      deep_range_profit_guard_candidate_peak_pct: pos.deep_range_profit_guard_candidate_peak_pct ?? null,
      deep_range_profit_guard_armed: !!pos.deep_range_profit_guard_armed,
      deep_range_profit_guard_armed_at: pos.deep_range_profit_guard_armed_at || null,
      deep_range_profit_guard_armed_notified: !!pos.deep_range_profit_guard_armed_notified,
      deep_range_profit_guard_peak_pnl_pct: pos.deep_range_profit_guard_peak_pnl_pct ?? null,
      deep_range_profit_guard_depth_pct: pos.deep_range_profit_guard_depth_pct ?? null,
      deep_range_profit_guard_yield_pct: pos.deep_range_profit_guard_yield_pct ?? null,
    });
  }

  if (changed) save(state);

  // Fire ghost-close callbacks AFTER saving state
  if (ghostClosed.length > 0 && typeof onGhostClose === "function") {
    for (const entry of ghostClosed) {
      try {
        onGhostClose(entry);
      } catch (e) {
        log("state_warn", `onGhostClose callback failed for ${entry.position?.slice(0, 8)}: ${e.message}`);
      }
    }
  }

  return ghostClosed;
}
