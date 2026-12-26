import { config } from "./config.js";
import { exitSwapAmount, getExitTokenBalance, swapToken, withExitMint } from "./tools/wallet.js";
import {
  completeSwapRecovery,
  getDueSwapRecoveries,
  getSwapRecoveryQueue,
  recordSwapRecoveryFailure,
} from "./swap-recovery-queue.js";
import { log } from "./logger.js";

export async function runSwapRecovery({ limit = 5 } = {}) {
  if (process.env.DRY_RUN === "true") return { skipped: true, reason: "dry-run" };
  const jobs = getDueSwapRecoveries({ limit });
  const result = { checked: 0, completed: 0, pending: 0, failed: 0 };
  for (const job of jobs) {
    try {
      await withExitMint(job.base_mint, async () => {
        // A concurrent /recovery or timer may have already finished this job.
        const current = getSwapRecoveryQueue().pending[job.id];
        if (!current || current.updated_at !== job.updated_at || process.env.DRY_RUN === "true") return;
        result.checked++;
        const balance = await getExitTokenBalance(job.base_mint, job.close_slot);
        const deltaOnly = job.swap_mode === "position_delta";
        // Older queue entries stored only the human-readable amount.
        const cap = job.amount_raw ?? (deltaOnly && job.amount > 0
          ? BigInt(Math.floor(job.amount * 10 ** balance.decimals)).toString() : null);
        if (deltaOnly && job.before_raw == null && cap == null) throw new Error("Missing attributable recovery amount");
        const { amount, amount_raw } = exitSwapAmount(balance, deltaOnly ? job.before_raw ?? "0" : "0", cap);
        if (!(amount > 0)) {
          completeSwapRecovery(job.id, { skipped: true, reason: "No attributable token amount" });
          result.completed++;
          return;
        }
        const swap = await swapToken({
          input_mint: job.base_mint,
          output_mint: config.tokens.SOL,
          amount,
          amount_raw,
          slippageBps: config.management.closeSlippageBps,
        });
        if (!swap?.success) throw new Error(swap?.error || "Recovery swap failed");
        completeSwapRecovery(job.id, { success: true, amount, tx: swap.tx || null });
        result.completed++;
      });
    } catch (error) {
      recordSwapRecoveryFailure(job.id, {
        base_mint: job.base_mint,
        error: error.message,
        retry_delay_ms: 60_000,
      });
      result.pending++;
      result.failed++;
      log("swap_recovery_warn", `Recovery failed for ${job.id}: ${error.message}`);
    }
  }
  return result;
}
