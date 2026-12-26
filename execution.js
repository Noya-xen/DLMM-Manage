import { config } from "./config.js";
import { closePosition, claimFees, getMyPositions } from "./tools/dlmm.js";
import { getOnChainTokenBalance, swapToken } from "./tools/wallet.js";
import { getTrackedPosition, isCurrentPnl } from "./state.js";
import { notifyClose } from "./telegram.js";
import { enqueueSwapRecovery } from "./swap-recovery-queue.js";
import { recordInternalTransactions } from "./wallet-activity.js";
import { log } from "./logger.js";

const SOL_MINT = config.tokens.SOL;
const closeLocks = new Set();

function isDryRun() {
  return process.env.DRY_RUN === "true";
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function swapExactToSol({ inputMint, amount, position, pool, pair, reason, slippageBps }) {
  if (!inputMint || inputMint === SOL_MINT || !(amount > 0)) {
    return { success: true, skipped: true, reason: "No token amount to swap", remaining_balance: 0 };
  }
  if (isDryRun()) {
    return { success: true, dry_run: true, would_swap: { input_mint: inputMint, output_mint: SOL_MINT, amount } };
  }

  let lastError = null;
  const txs = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const result = await swapToken({
        input_mint: inputMint,
        output_mint: SOL_MINT,
        amount,
        slippageBps,
      });
      if (result?.success) {
        if (result.tx) txs.push(result.tx);
        recordInternalTransactions(result.txs || (result.tx ? [result.tx] : []), "bot_exit_swap", {
          position,
          pool,
          pair,
          reason,
        });
        return { ...result, success: true, txs };
      }
      lastError = result?.error || "Swap returned unsuccessful result";
    } catch (error) {
      lastError = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 1_000 * attempt)));
  }
  return { success: false, error: lastError || "Swap failed", txs, remaining_balance: amount };
}

async function executeExitSwap({ position, closeResult, beforeBalance, reason }) {
  const baseMint = closeResult?.base_mint || position?.base_mint || getTrackedPosition(position.position)?.base_mint;
  if (!baseMint || baseMint === SOL_MINT) return { success: true, skipped: true, reason: "SOL-only position" };

  let afterBalance = null;
  try {
    afterBalance = await getOnChainTokenBalance(baseMint);
  } catch (error) {
    enqueueSwapRecovery({
      position: position.position,
      pool: closeResult?.pool || position.pool,
      pool_name: closeResult?.pool_name || position.pair,
      base_mint: baseMint,
      reason,
      error: `Post-close balance check failed: ${error.message}`,
      delay_ms: 60_000,
    });
    return { success: false, error: error.message, recovery_queued: true };
  }

  const live = await getMyPositions({ force: true, silent: true }).catch(() => null);
  const otherOpenSameMint = (live?.positions || []).some((entry) =>
    entry.position !== position.position && entry.base_mint === baseMint,
  );
  const previousBalance = numberOrNull(beforeBalance) ?? 0;
  if (otherOpenSameMint && beforeBalance == null) {
    return {
      success: true,
      skipped: true,
      attribution_unavailable: true,
      reason: "Swap skipped: same-mint position remains open and pre-close token balance was unavailable",
      remaining_balance: afterBalance,
    };
  }
  const amount = otherOpenSameMint
    ? Math.max(0, Number(afterBalance) - previousBalance)
    : Number(afterBalance);
  const swapMode = otherOpenSameMint ? "position_delta" : "final_token_balance";

  if (!(amount > 0)) {
    return { success: true, skipped: true, reason: "No residual token found", remaining_balance: afterBalance };
  }

  const swap = await swapExactToSol({
    inputMint: baseMint,
    amount,
    position: position.position,
    pool: closeResult?.pool || position.pool,
    pair: closeResult?.pool_name || position.pair,
    reason,
    slippageBps: config.management.closeSlippageBps,
  });
  if (swap.success) return { ...swap, amount, swap_mode: swapMode, other_open_same_mint: otherOpenSameMint };

  enqueueSwapRecovery({
    position: position.position,
    pool: closeResult?.pool || position.pool,
    pool_name: closeResult?.pool_name || position.pair,
    base_mint: baseMint,
    amount,
    swap_mode: swapMode,
    reason,
    error: swap.error,
    delay_ms: 60_000,
  });
  return { ...swap, amount, swap_mode: swapMode, recovery_queued: true };
}

function closeMeta(position, result) {
  const tracked = getTrackedPosition(position.position);
  return result?.close_meta || {
    durationMinutes: tracked?.deployed_at
      ? Math.max(0, Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60_000))
      : position.age_minutes ?? null,
    inRange: position.in_range,
    minutesOor: position.minutes_out_of_range,
    feeTvl: position.fee_per_tvl_24h,
  };
}

async function notifyBotClose(position, result, swap, reason) {
  const closePair = result?.pool_name || position.pair || position.position.slice(0, 8);
  await notifyClose({
    position: position.position,
    pair: closePair,
    pnlValue: result?.pnl_display_value ?? result?.pnl_sol ?? result?.pnl_usd ?? position.pnl_usd ?? 0,
    pnlPct: result?.pnl_display_pct ?? result?.pnl_sol_pct ?? result?.pnl_pct ?? position.pnl_pct ?? 0,
    pnlUnit: result?.pnl_display_unit || (config.management.solMode ? "SOL" : "USD"),
    reason,
    autoSwap: swap,
    meta: result?.close_meta || closeMeta(position, result),
    cooldowns: [],
    performanceEvent: null,
  }).catch((error) => log("telegram_error", `Close notification failed: ${error.message}`));
}

export async function executeBotClose(position, reason, signal = null) {
  const address = position?.position;
  if (!address || closeLocks.has(address)) return { success: false, error: "Position close already in progress" };
  closeLocks.add(address);
  let beforeBalance = null;
  try {
    const baseMint = position.base_mint || getTrackedPosition(address)?.base_mint;
    if (baseMint && baseMint !== SOL_MINT) beforeBalance = await getOnChainTokenBalance(baseMint).catch(() => null);
    // The copied SDK close path has its own legacy full-balance swap. Disable
    // it so this manager can apply the position-aware duplicate-token policy
    // and keep Telegram/manual-close behavior unambiguous.
    const profitExit = signal === "TAKE_PROFIT" || signal === "TRAILING_TP";
    const expectedShares = profitExit ? getTrackedPosition(address)?.pnl_liquidity?.anchor?.shares : null;
    if (profitExit && (!expectedShares || !isCurrentPnl(position))) {
      return { success: false, pnl_deferred: true, reason: "Menunggu verifikasi PnL terbaru" };
    }
    const result = await closePosition({ position_address: address, reason, skip_swap: true, expectedShares });
    if (result?.pnl_deferred) {
      if (result.claim_txs?.length) recordInternalTransactions(result.claim_txs, "bot_claim", { position: address });
      return result;
    }
    if (result?.dry_run) {
      await notifyBotClose(position, result, { success: true, dry_run: true }, reason);
      return result;
    }
    if (!result?.success) {
      await notifyBotClose(position, result, { success: false, error: result?.error || "Close failed" }, reason);
      return result;
    }
    recordInternalTransactions(result.close_txs || result.txs || [], "bot_close", { position: address, reason });
    const swap = await executeExitSwap({ position, closeResult: result, beforeBalance, reason });
    await notifyBotClose(position, result, swap, reason);
    return { ...result, auto_swap: swap };
  } finally {
    closeLocks.delete(address);
  }
}

export async function executeBotClaim(position) {
  const address = position?.position;
  if (!address) return { success: false, error: "Missing position address" };
  const result = await claimFees({ position_address: address });
  if (result?.txs?.length) recordInternalTransactions(result.txs, "bot_claim", { position: address });
  return result;
}

export function isCloseInProgress(positionAddress) {
  return closeLocks.has(positionAddress);
}
