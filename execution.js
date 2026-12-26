import { config } from "./config.js";
import { closePosition, claimFees, getCloseCandidates } from "./tools/dlmm.js";
import { exitSwapAmount, getExitTokenBalance, swapToken, withExitMint } from "./tools/wallet.js";
import { getTrackedPosition, isCurrentPnl } from "./state.js";
import { startCloseProgress } from "./telegram.js";
import { enqueueSwapRecovery } from "./swap-recovery-queue.js";
import { log } from "./logger.js";

const SOL_MINT = config.tokens.SOL;
const closeLocks = new Set();

function isDryRun() {
  return process.env.DRY_RUN === "true";
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readSettledBalance(mint, close) {
  let failure;
  for (const delay of [0, 150, 350, 700, 1300, 2000]) {
    if (delay) await sleep(delay);
    try {
      const balance = await getExitTokenBalance(mint, close.close_slot);
      if (!close.expects_token || BigInt(balance.raw) > BigInt(close.before_raw ?? "0")) return balance;
      failure = new Error("Waiting for the withdrawn tokens");
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

async function swapExactToSol({ inputMint, amount, amount_raw, slippageBps, close, protectExisting }) {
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
      // A previous order may have landed despite an HTTP error. Never
      // spend a sibling's balance to repeat a withdrawal already swapped.
      if (attempt > 1) {
        const current = await getExitTokenBalance(inputMint, close.close_slot);
        const available = exitSwapAmount(current, protectExisting ? close.before_raw : "0");
        if (BigInt(available.amount_raw) < BigInt(amount_raw)) {
          lastError = "Balance changed after swap attempt. Recheck required.";
          break;
        }
      }
      const result = await swapToken({
        input_mint: inputMint,
        output_mint: SOL_MINT,
        amount,
        amount_raw,
        slippageBps,
      });
      if (result?.success) {
        if (result.tx) txs.push(result.tx);
        return { ...result, success: true, txs };
      }
      lastError = result?.error || "Swap returned unsuccessful result";
    } catch (error) {
      lastError = error.message;
    }
    if (attempt < 5) await sleep(1_000 * attempt);
  }
  return { success: false, error: lastError || "Swap failed", txs, remaining_balance: amount };
}

async function executeExitSwap(position, close, reason) {
  // Only sell the side mint validated against the pool being closed.
  const mint = close.base_mint;
  if (!mint || mint === SOL_MINT) return { success: true, skipped: true, reason: "No verified SOL pair" };

  let timeout;
  const siblingCheck = Promise.race([
    getCloseCandidates(close.close_slot),
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Position lookup timed out")), 1500);
    }),
  ]).finally(() => clearTimeout(timeout));
  const [balance, siblings] = await Promise.allSettled([readSettledBalance(mint, close), siblingCheck]);
  // If enumeration fails, protect existing tokens as if another position was open.
  const protectExisting = siblings.status === "rejected" || siblings.value.some(p =>
    p.position !== position.position && (p.pool === close.pool || p.base_mint === mint || !p.base_mint || p.base_mint === SOL_MINT),
  );
  if (protectExisting && close.before_raw == null) {
    return { success: false, attribution_unavailable: true, error: "Saldo awal tidak tersedia. Swap dihentikan untuk melindungi token posisi lain." };
  }
  const swapMode = protectExisting ? "position_delta" : "final_token_balance";
  const recovery = {
    position: position.position, pool: close.pool, pool_name: close.pool_name,
    base_mint: mint, swap_mode: swapMode, reason, delay_ms: 60_000,
    before_raw: close.before_raw, close_slot: close.close_slot,
  };
  if (balance.status === "rejected") {
    const error = balance.reason?.message || "Balance check failed";
    enqueueSwapRecovery({ ...recovery, error });
    return { success: false, error, recovery_queued: true };
  }
  const { amount, amount_raw } = exitSwapAmount(balance.value, protectExisting ? close.before_raw : "0");
  if (!(amount > 0)) return { success: true, skipped: true, reason: "No residual token found" };
  const swap = await swapExactToSol({
    inputMint: mint, amount, amount_raw, slippageBps: config.management.closeSlippageBps, close, protectExisting,
  });
  if (!swap.success) enqueueSwapRecovery({ ...recovery, amount, amount_raw, error: swap.error });
  return { ...swap, amount, swap_mode: swapMode, recovery_queued: !swap.success, other_open_same_mint: protectExisting };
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

const pendingReports = new Set();

export async function drainCloseReports() {
  await Promise.allSettled([...pendingReports]);
}

function trackReport(promise) {
  const report = promise.catch(error => log("telegram_error", `Close report failed: ${error.message}`));
  pendingReports.add(report);
  report.finally(() => pendingReports.delete(report));
}

async function reportBotClose(position, close, swap, reason, progress, timing) {
  const timer = setTimeout(() => {
    const status = swap.recovery_queued ? "🔁 Swap masuk antrean recovery"
      : !swap.success ? "❌ Swap gagal" : swap.skipped ? "Tidak ada swap" : "✅ Swap ke SOL selesai";
    progress.update("🟢 CLOSED", `${status} • ${timing.total}s\n⏳ Menunggu PnL Meteora…`);
  }, 1200);
  let result;
  try {
    result = close.settlement ? await close.settlement : close;
  } finally {
    clearTimeout(timer);
  }
  const pair = close.pool_name || position.pair || position.position.slice(0, 8);
  await progress.finish({
    position: position.position,
    pair: position.display_index ? `#${position.display_index} ${pair}` : pair,
    pnlValue: result.pnl_display_value ?? result.pnl_sol ?? result.pnl_usd ?? position.pnl_usd ?? 0,
    pnlPct: result.pnl_display_pct ?? result.pnl_sol_pct ?? result.pnl_pct ?? position.pnl_pct ?? 0,
    pnlUnit: result.pnl_display_unit || (config.management.solMode ? "SOL" : "USD"),
    estimated: result.pnl_estimated ?? !result.pnl_display_unit,
    reason, autoSwap: swap, meta: closeMeta(position, result), timing,
  });
}

async function runClose(position, reason, signal, messageId, started) {
  const address = position.position;
  const tracked = getTrackedPosition(address);
  if (tracked?.closed) return { success: false, already_closed: true, error: "Posisi sudah ditutup." };
  const profitExit = signal === "TAKE_PROFIT" || signal === "TRAILING_TP";
  const expectedShares = profitExit ? tracked?.pnl_liquidity?.anchor?.shares : null;
  if (profitExit && (!expectedShares || !isCurrentPnl(position))) {
    return { success: false, pnl_deferred: true, reason: "Menunggu verifikasi PnL terbaru" };
  }
  if (isDryRun()) return { dry_run: true, success: false, error: "DRY RUN — posisi tidak ditutup." };

  const progress = startCloseProgress(position, reason, messageId);
  const elapsed = () => ((performance.now() - started) / 1000).toFixed(2);
  let confirmed = false;
  try {
    const close = await closePosition({
      position_address: address, reason, skip_swap: true, expectedShares, snapshot: position,
    });
    if (close.already_closed || !close.success) {
      const status = close.already_closed ? "ℹ️ ALREADY CLOSED" : close.pnl_deferred ? "⏸ CLOSE DEFERRED"
        : close.close_submitted ? "⏳ CLOSE PENDING" : "❌ CLOSE FAILED";
      const error = close.already_closed ? "Posisi sudah ditutup. Tidak ada swap." : close.error || close.reason || "Close gagal";
      trackReport(progress.update(status, error, true));
      return { ...close, success: false, error, progress: true };
    }

    confirmed = true;
    const closeTime = elapsed();
    log("close", `${address.slice(0, 8)} confirmed in ${closeTime}s`);
    const detail = close.claim_and_close ? "✅ Liquidity & fee diproses" : "✅ Akun kosong ditutup";
    progress.update("🟢 CLOSED", `${detail} • ${closeTime}s\n⏳ Memeriksa saldo untuk swap ke SOL…`);
    const swap = await executeExitSwap(position, close, reason);
    const timing = { close: closeTime, total: elapsed() };
    log("close", `${address.slice(0, 8)} exit processed in ${timing.total}s, swap=${swap.skipped ? "skipped" : swap.success ? "ok" : "failed"}`);
    trackReport(reportBotClose(position, close, swap, reason, progress, timing));
    const { settlement, ...result } = close;
    return { ...result, auto_swap: swap, timing, progress: true };
  } catch (error) {
    const status = confirmed ? "⚠️ CLOSED • SWAP ERROR" : "❌ CLOSE FAILED";
    log("close_error", `${status}: ${error.message}`);
    trackReport(progress.update(status, error.message, true));
    return { success: confirmed, error: error.message, progress: true,
      ...(confirmed ? { auto_swap: { success: false, error: error.message } } : {}) };
  }
}

export async function executeBotClose(position, reason, signal = null, { messageId = null, started = performance.now() } = {}) {
  const address = position?.position;
  if (!address || closeLocks.has(address)) return { success: false, error: "Position close already in progress" };
  closeLocks.add(address);
  try {
    const mint = position.base_mint || getTrackedPosition(address)?.base_mint || position.pool || address;
    return await withExitMint(mint, () => runClose(position, reason, signal, messageId, started));
  } finally {
    closeLocks.delete(address);
  }
}

export async function executeBotClaim(position) {
  const address = position?.position;
  if (!address) return { success: false, error: "Missing position address" };
  return claimFees({ position_address: address });
}

export function isCloseInProgress(positionAddress) {
  return closeLocks.has(positionAddress);
}
