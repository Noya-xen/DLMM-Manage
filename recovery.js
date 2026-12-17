import { config } from "./config.js";
import { getOnChainTokenBalance, swapToken } from "./tools/wallet.js";
import {
  completeSwapRecovery,
  getDueSwapRecoveries,
  recordSwapRecoveryFailure,
} from "./swap-recovery-queue.js";
import { recordInternalTransactions } from "./wallet-activity.js";
import { log } from "./logger.js";

export async function runSwapRecovery({ limit = 5 } = {}) {
  if (process.env.DRY_RUN === "true") return { skipped: true, reason: "dry-run" };
  const jobs = getDueSwapRecoveries({ limit });
  const result = { checked: 0, completed: 0, pending: 0, failed: 0 };
  for (const job of jobs) {
    result.checked++;
    try {
      const balance = await getOnChainTokenBalance(job.base_mint);
      if (!(balance > 0)) {
        completeSwapRecovery(job.id, { skipped: true, reason: "No residual token balance" });
        result.completed++;
        continue;
      }
      const amount = job.swap_mode === "position_delta" && Number(job.amount) > 0
        ? Math.min(Number(job.amount), Number(balance))
        : Number(balance);
      if (!(amount > 0)) {
        completeSwapRecovery(job.id, { skipped: true, reason: "No attributable token amount" });
        result.completed++;
        continue;
      }
      const swap = await swapToken({
        input_mint: job.base_mint,
        output_mint: config.tokens.SOL,
        amount,
        slippageBps: config.management.closeSlippageBps,
      });
      if (!swap?.success) throw new Error(swap?.error || "Recovery swap failed");
      recordInternalTransactions(swap.txs || (swap.tx ? [swap.tx] : []), "bot_exit_swap_recovery", {
        position: job.position,
        reason: job.reason,
      });
      completeSwapRecovery(job.id, { success: true, amount, tx: swap.tx || null });
      result.completed++;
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
