import fs from "fs";
import { createRequire } from "module";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import { getWallet, rpcUrl } from "../credentials.js";
import { config, computeDeployAmount } from "../config.js";
import { log } from "../logger.js";
import {
  trackPosition,
  markOutOfRange,
  markInRange,
  recordClaim,
  recordClose,
  recordCloseSubmitted,
  finalizeSubmittedClose,
  classifyGhostClose,
  recordReopen,
  getTrackedPosition,
  getTrackedPositions,
  minutesOutOfRange,
  totalMinutesOutOfRange,
  syncOpenPositions,
} from "../state.js";
import { recordPerformance } from "../lessons.js";
// Manager-only compatibility stubs. Deploy is not exposed by this runtime;
// cooldown and blacklist decisions are intentionally absent.
const isBaseMintOnCooldown = () => false;
const isPoolOnCooldown = () => false;
import { getExitTokenBalance, normalizeMint, swapToken, swapWalletTokenToSolWithRetry } from "./wallet.js";
import { appendDecision } from "../decision-log.js";
import { getAndClearStagedSignals } from "../signal-tracker.js";
import { computePositions, isClosedPnlSuspicious, readFeeTvl24h } from "./pnl.js";
import { positionShares } from "../liquidity-guard.js";
import { notifyClose } from "../telegram.js";
import { enqueueSwapRecovery } from "../swap-recovery-queue.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";

export function getVerifiedSolPairBaseMint(pool, storedMint, context) {
  const nativeMint = config.tokens?.SOL || SOL_MINT;
  const tokenXMint = pool?.lbPair?.tokenXMint?.toString?.() || null;
  const tokenYMint = pool?.lbPair?.tokenYMint?.toString?.() || null;
  const verifiedMint = tokenXMint === nativeMint
    ? tokenYMint
    : tokenYMint === nativeMint
      ? tokenXMint
      : null;

  if (!verifiedMint || verifiedMint === nativeMint) {
    log("swap_guard", `${context}: pool is not a verifiable SOL pair; automatic token swap disabled`);
    return null;
  }
  if (storedMint && storedMint !== verifiedMint) {
    log("swap_guard", `${context}: ignored stored mint ${storedMint.slice(0, 8)}; on-chain pool mint is ${verifiedMint.slice(0, 8)}`);
  }
  return verifiedMint;
}

export async function isVerifiedTrackedDlmmBaseMint(mint) {
  const normalizedMint = normalizeMint(mint);
  if (!normalizedMint || normalizedMint === (config.tokens?.SOL || SOL_MINT)) return false;

  const candidates = getTrackedPositions(false).filter(
    (position) => position?.pool && normalizeMint(position.base_mint) === normalizedMint,
  );
  for (const position of candidates) {
    try {
      const pool = await getPool(position.pool);
      if (getVerifiedSolPairBaseMint(pool, position.base_mint, "manual swap guard") === normalizedMint) {
        return true;
      }
    } catch (error) {
      log("swap_guard", `Could not verify pool ${position.pool?.slice(0, 8)} for manual swap: ${error.message}`);
    }
  }
  return false;
}

export async function getVerifiedBaseMintForPool(poolAddress, storedMint = null) {
  if (!poolAddress) return null;
  const pool = await getPool(poolAddress);
  return getVerifiedSolPairBaseMint(pool, storedMint, "persistent swap recovery");
}

// ─── Lazy SDK loader ───────────────────────────────────────────
// @meteora-ag/dlmm → @coral-xyz/anchor uses CJS directory imports
// that break in ESM on Node 24. Dynamic import defers loading until
// an actual on-chain call is needed (never triggered in dry-run).
let _DLMM = null;
let _StrategyType = null;
let _getBinIdFromPrice = null;
let _getPriceOfBinByBinId = null;
let _getBinArrayKeysCoverage = null;
let _getBinArrayIndexesCoverage = null;
let _deriveBinArrayBitmapExtension = null;
let _isOverflowDefaultBinArrayBitmap = null;
let _BIN_ARRAY_FEE = null;
let _BIN_ARRAY_BITMAP_FEE = null;
const require = createRequire(import.meta.url);

async function getDLMM() {
  if (!_DLMM) {
    let mod;
    try {
      // The CJS build avoids the directory-import bug in the SDK's ESM build
      // under Node 22/24 (anchor/dist/cjs/utils/bytes).
      mod = require("@meteora-ag/dlmm");
    } catch (cjsError) {
      log("sdk_warn", `DLMM CJS load failed; trying ESM build: ${cjsError.message}`);
      mod = await import("@meteora-ag/dlmm");
    }
    _DLMM = mod.default || mod;
    _StrategyType = mod.StrategyType;
    _getBinIdFromPrice = _DLMM.getBinIdFromPrice || mod.getBinIdFromPrice;
    _getPriceOfBinByBinId = _DLMM.getPriceOfBinByBinId || mod.getPriceOfBinByBinId;
    _getBinArrayKeysCoverage = _DLMM.getBinArrayKeysCoverage || mod.getBinArrayKeysCoverage;
    _getBinArrayIndexesCoverage = _DLMM.getBinArrayIndexesCoverage || mod.getBinArrayIndexesCoverage;
    _deriveBinArrayBitmapExtension = _DLMM.deriveBinArrayBitmapExtension || mod.deriveBinArrayBitmapExtension;
    _isOverflowDefaultBinArrayBitmap = _DLMM.isOverflowDefaultBinArrayBitmap || mod.isOverflowDefaultBinArrayBitmap;
    _BIN_ARRAY_FEE = _DLMM.BIN_ARRAY_FEE || mod.BIN_ARRAY_FEE;
    _BIN_ARRAY_BITMAP_FEE = _DLMM.BIN_ARRAY_BITMAP_FEE || mod.BIN_ARRAY_BITMAP_FEE;
  }
  return {
    DLMM: _DLMM,
    StrategyType: _StrategyType,
    getBinIdFromPrice: _getBinIdFromPrice,
    getPriceOfBinByBinId: _getPriceOfBinByBinId,
    getBinArrayKeysCoverage: _getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage: _getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension: _deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap: _isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE: _BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE: _BIN_ARRAY_BITMAP_FEE,
  };
}

let _connection = null;

function getConnection() {
  if (!_connection) {
    _connection = new Connection(rpcUrl, "confirmed");
  }
  return _connection;
}

function getMeridianApiBase() {
  return String(config.api.url || "https://api.agentmeridian.xyz/api").replace(/\/+$/, "");
}

function getMeridianHeaders() {
  return { "Content-Type": "application/json" };
}

function shouldUseLpAgentRelay() {
  return !!config.api.lpAgentRelayEnabled;
}

function shouldUseLpAgentRelayForDeploy() {
  return false;
}

async function meridianJson(pathname, options = {}) {
  const { retry, ...fetchOptions } = options;
  if (!retry) {
    return meridianJsonOnce(pathname, fetchOptions);
  }

  const maxElapsedMs = Number(retry.maxElapsedMs || 30_000);
  const maxAttempts = Number(retry.maxAttempts || 10);
  const startedAt = Date.now();
  let attempt = 0;
  let lastError = null;

  while (Date.now() - startedAt < maxElapsedMs && attempt < maxAttempts) {
    const elapsedMs = Date.now() - startedAt;
    const remainingMs = Math.max(1, maxElapsedMs - elapsedMs);
    try {
      return await meridianJsonOnce(
        pathname,
        fetchOptions,
        Math.min(Number(retry.perAttemptTimeoutMs || 10_000), remainingMs),
      );
    } catch (error) {
      lastError = error;
      if (!isRetryableMeridianError(error) || attempt >= maxAttempts - 1) {
        throw error;
      }
      const waitMs = Math.min(meridianRetryDelayMs(error, attempt), Math.max(0, remainingMs - 1));
      if (waitMs <= 0) break;
      await sleep(waitMs);
      attempt += 1;
    }
  }

  throw lastError || new Error(`${pathname} retry budget exhausted`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableMeridianStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function isRetryableMeridianError(error) {
  if (isRetryableMeridianStatus(Number(error?.status || 0))) return true;
  const name = String(error?.name || "");
  const message = String(error?.message || "").toLowerCase();
  return name === "AbortError" ||
    message.includes("aborted") ||
    message.includes("fetch failed") ||
    message.includes("network");
}

function meridianRetryDelayMs(error, attempt) {
  const retryAfter = Number(error?.retryAfter);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, 10_000);
  }
  return Math.min(500 * 2 ** attempt, 5_000);
}

async function meridianFetchWithTimeout(url, options, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetch(url, options);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal;
  const abortFromParent = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", abortFromParent, { once: true });
  }

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", abortFromParent);
  }
}

async function meridianJsonOnce(pathname, options = {}, timeoutMs = null) {
  const res = await meridianFetchWithTimeout(`${getMeridianApiBase()}${pathname}`, options, timeoutMs);
  const text = await res.text().catch(() => "");
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text };
  }
  if (!res.ok) {
    const error = new Error(payload?.error || `${pathname} ${res.status}`);
    error.status = res.status;
    error.payload = payload;
    error.retryAfter = res.headers.get("retry-after");
    throw error;
  }
  return payload;
}

function signSerializedTransaction(serialized, wallet) {
  const bytes = Buffer.from(serialized, "base64");
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    versioned.sign([wallet]);
    return Buffer.from(versioned.serialize()).toString("base64");
  } catch {
    const legacy = Transaction.from(bytes);
    legacy.partialSign(wallet);
    return legacy
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
  }
}

function signSerializedTransactions(serializedTxs, wallet) {
  return (serializedTxs || [])
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .map((entry) => signSerializedTransaction(entry, wallet));
}

function normalizeExecutionSignatures(result) {
  const signatures = [];
  const seen = new Set();
  for (const value of []
    .concat(result?.signatures || [])
    .concat(result?.result?.txHashes || [])
    .concat(result?.result?.signatures || [])
    .concat(result?.result?.signature ? [result.result.signature] : [])) {
    if (typeof value !== "string" || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    signatures.push(value);
  }
  return signatures;
}

const METEORA_INIT_BIN_ARRAY_DISCRIMINATOR = Buffer.from([35, 86, 19, 185, 78, 212, 75, 211]).toString("hex");
const METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR = Buffer.from([47, 157, 226, 180, 12, 240, 33, 71]).toString("hex");

function getDlmmProgramId() {
  return new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
}

function formatSolFee(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "unknown";
}

async function assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId) {
  const {
    getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE,
  } = await getDLMM();

  if (!getBinArrayKeysCoverage || !getBinArrayIndexesCoverage) {
    throw new Error("Cannot verify Meteora bin-array initialization risk; refusing deploy.");
  }

  const programId = getDlmmProgramId();
  const poolPubkey = new PublicKey(pool.pubkey?.toString?.() || pool.lbPair?.publicKey?.toString?.() || pool.lbPair?.pubkey?.toString?.());
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const keys = getBinArrayKeysCoverage(lower, upper, poolPubkey, programId);
  const accounts = await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const missing = accounts
    .map((account, index) => account ? null : {
      index: indexes[index]?.toString?.() ?? String(index),
      address: keys[index].toString(),
    })
    .filter(Boolean);

  if (missing.length > 0) {
    const totalFee = missing.length * Number(BIN_ARRAY_FEE ?? 0.07143744);
    const sample = missing.slice(0, 3).map((entry) => `${entry.index}:${entry.address.slice(0, 8)}`).join(", ");
    throw new Error(
      `Deploy skipped: selected range requires ${missing.length} missing Meteora bin-array initialization(s) ` +
      `(~${formatSolFee(totalFee)} SOL non-refundable pool rent; ${formatSolFee(BIN_ARRAY_FEE ?? 0.07143744)} SOL each). ` +
      `Missing indexes: ${sample}${missing.length > 3 ? ", ..." : ""}. Pick an already-initialized range/pool.`,
    );
  }

  if (deriveBinArrayBitmapExtension && isOverflowDefaultBinArrayBitmap) {
    const needsBitmapExtension = indexes.some((index) => isOverflowDefaultBinArrayBitmap(index));
    if (needsBitmapExtension) {
      const [bitmapExtension] = deriveBinArrayBitmapExtension(poolPubkey, programId);
      const account = await getConnection().getAccountInfo(bitmapExtension, "confirmed");
      if (!account) {
        throw new Error(
          `Deploy skipped: selected range requires Meteora bin-array bitmap extension initialization ` +
          `(~${formatSolFee(BIN_ARRAY_BITMAP_FEE ?? 0.01180416)} SOL non-refundable pool rent). Pick a closer initialized range/pool.`,
        );
      }
    }
  }
}

function assertNoInitializeBinArrayInstructions(serializedTxs) {
  const offenders = [];
  for (const serialized of serializedTxs || []) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;
    for (const discriminator of getDlmmInstructionDiscriminators(serialized)) {
      if (discriminator === METEORA_INIT_BIN_ARRAY_DISCRIMINATOR) {
        offenders.push("initializeBinArray");
      } else if (discriminator === METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR) {
        offenders.push("initializeBinArrayBitmapExtension");
      }
    }
  }
  if (offenders.length > 0) {
    throw new Error(
      `Deploy skipped: generated transaction includes Meteora ${[...new Set(offenders)].join(" / ")} ` +
      "instruction(s), which would charge non-refundable pool initialization rent.",
    );
  }
}

function getDlmmInstructionDiscriminators(serialized) {
  const bytes = Buffer.from(serialized, "base64");
  const dlmmProgramId = getDlmmProgramId().toString();
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    return versioned.message.compiledInstructions
      .map((ix) => {
        const programId = versioned.message.staticAccountKeys[ix.programIdIndex]?.toString();
        if (programId !== dlmmProgramId) return null;
        return Buffer.from(ix.data || []).subarray(0, 8).toString("hex");
      })
      .filter(Boolean);
  } catch {
    const legacy = Transaction.from(bytes);
    return legacy.instructions
      .map((ix) => ix.programId.toString() === dlmmProgramId ? Buffer.from(ix.data || []).subarray(0, 8).toString("hex") : null)
      .filter(Boolean);
  }
}

// ─── Pool Cache ────────────────────────────────────────────────
const poolCache = new Map();
const poolMetadataCache = new Map();

async function getPool(poolAddress) {
  const key = poolAddress.toString();
  if (!poolCache.has(key)) {
    const { DLMM } = await getDLMM();
    const pool = await DLMM.create(getConnection(), new PublicKey(poolAddress));
    poolCache.set(key, pool);
  }
  return poolCache.get(key);
}

const poolCacheTimer = setInterval(() => poolCache.clear(), 5 * 60 * 1000);
const poolMetadataCacheTimer = setInterval(() => poolMetadataCache.clear(), 15 * 60 * 1000);
poolCacheTimer.unref?.();
poolMetadataCacheTimer.unref?.();

function cleanDisplayPair(value) {
  const text = String(value || "").trim().replace(/\s+/g, "");
  if (!text || text === "?" || /^unknown$/i.test(text) || /^n\/a$/i.test(text)) return null;
  if (text.includes("?")) return null;
  return text.replace("/", "-");
}

function pairFromMetadata(poolMeta) {
  const metaName = cleanDisplayPair(poolMeta?.name);
  if (metaName) return metaName;
  const tokenX = String(poolMeta?.token_x_symbol || "").trim();
  const tokenY = String(poolMeta?.token_y_symbol || "SOL").trim();
  return tokenX && tokenX !== "?" ? `${tokenX}-${tokenY || "SOL"}` : null;
}

function resolvePoolDisplayName({ tracked = null, poolMeta = null, snapshot = null, poolAddress = null, positionAddress = null } = {}) {
  return cleanDisplayPair(tracked?.pool_name) ||
    cleanDisplayPair(snapshot?.pair) ||
    pairFromMetadata(poolMeta) ||
    (poolAddress ? `${String(poolAddress).slice(0, 8)}-SOL` : null) ||
    (positionAddress ? String(positionAddress).slice(0, 8) : "UNKNOWN");
}

async function resolvePoolDisplayNameAsync({ tracked = null, snapshot = null, poolAddress = null, positionAddress = null } = {}) {
  const immediate = resolvePoolDisplayName({ tracked, snapshot, poolAddress: null, positionAddress: null });
  if (immediate) return immediate;
  const poolMeta = poolAddress ? await getPoolMetadata(poolAddress).catch(() => null) : null;
  return resolvePoolDisplayName({ tracked, poolMeta, snapshot, poolAddress, positionAddress });
}

function buildCloseNotificationMeta({ tracked = null, snapshot = null, positionAddress = null, minutesHeld = null } = {}) {
  const deployedAt = tracked?.deployed_at ? new Date(tracked.deployed_at).getTime() : null;
  const hasExplicitDuration = minutesHeld != null && Number.isFinite(Number(minutesHeld));
  const durationMinutes = hasExplicitDuration
    ? Number(minutesHeld)
    : deployedAt
      ? Math.max(0, Math.floor((Date.now() - deployedAt) / 60000))
      : snapshot?.age_minutes ?? null;
  const minutesOor = positionAddress ? totalMinutesOutOfRange(positionAddress) : (snapshot?.minutes_out_of_range ?? 0);
  const rangePct = durationMinutes && durationMinutes > 0
    ? Math.max(0, Math.min(100, ((durationMinutes - (minutesOor || 0)) / durationMinutes) * 100))
    : (snapshot?.in_range === true ? 100 : null);
  return {
    durationMinutes,
    rangePct,
    inRange: snapshot?.in_range ?? null,
    minutesOor,
    volatility: tracked?.volatility ?? snapshot?.volatility ?? null,
    binStep: tracked?.bin_step ?? snapshot?.bin_step ?? null,
    feeTvl: snapshot?.fee_per_tvl_24h ?? tracked?.fee_tvl_ratio ?? tracked?.initial_fee_tvl_24h ?? null,
  };
}

function buildCloseSnapshotMetrics(snapshot = null) {
  const pnlUsd = Number(snapshot?.pnl_true_usd ?? snapshot?.pnl_usd ?? 0);
  const pnlPct = Number(snapshot?.pnl_pct ?? 0);
  const pnlSol = config.management.solMode ? Number(snapshot?.pnl_usd ?? 0) : null;
  const pnlSolPct = config.management.solMode ? pnlPct : null;
  return {
    pnl_usd: Number.isFinite(pnlUsd) ? pnlUsd : 0,
    pnl_pct: Number.isFinite(pnlPct) ? pnlPct : 0,
    pnl_sol: Number.isFinite(pnlSol) ? pnlSol : null,
    pnl_sol_pct: Number.isFinite(pnlSolPct) ? pnlSolPct : null,
    pnl_display_value: config.management.solMode
      ? (Number.isFinite(pnlSol) ? pnlSol : 0)
      : (Number.isFinite(pnlUsd) ? pnlUsd : 0),
    pnl_display_pct: Number.isFinite(pnlPct) ? pnlPct : 0,
    pnl_display_unit: config.management.solMode ? "SOL" : "USD",
  };
}

function recentTimestamp(value, maxAgeMs = 15 * 60_000) {
  const ts = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ts) && Date.now() - ts <= maxAgeMs;
}

function deriveGhostCloseReason(entry = {}, snapshot = null) {
  if (entry.close_submitted_at) {
    return entry.close_submitted_reason || "Automated close confirmed on-chain";
  }

  if (entry.last_exit_reason && recentTimestamp(entry.last_exit_signal_at)) {
    return entry.last_exit_reason;
  }

  const action = entry.pending_exit_action || entry.last_exit_action || null;
  const currentPnl = Number(snapshot?.pnl_pct ?? entry.last_pnl_pct);
  const peakPnl = Number(entry.peak_pnl_pct);
  if (action === "TRAILING_TP" && Number.isFinite(currentPnl) && Number.isFinite(peakPnl)) {
    const drop = peakPnl - currentPnl;
    return `Trailing TP: peak ${peakPnl.toFixed(2)}% -> current ${currentPnl.toFixed(2)}% (position closed before confirmation completed; dropped ${drop.toFixed(2)}%)`;
  }

  if (action === "STOP_LOSS") {
    const baseline = Number(entry.oor_left_start_baseline_pnl_pct);
    if (Number.isFinite(currentPnl) && entry.out_of_range_side === "left" && Number.isFinite(baseline)) {
      return `OOR-dump stop loss: baseline ${baseline.toFixed(2)}%; current ${currentPnl.toFixed(2)}% (position closed before confirmation completed)`;
    }
    if (Number.isFinite(currentPnl)) {
      return `Stop loss: PnL ${currentPnl.toFixed(2)}% (position closed before confirmation completed)`;
    }
    return "Stop loss: position closed before confirmation completed";
  }

  if (action && String(action).startsWith("RULE_")) {
    return `Rule exit ${String(action).replace(/^RULE_/, "")}: position closed before confirmation completed`;
  }

  return "Position no longer found on-chain; close source unknown";
}

async function getPoolMetadata(poolAddress) {
  const key = String(poolAddress);
  if (poolMetadataCache.has(key)) {
    return poolMetadataCache.get(key);
  }

  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${key}`);
    if (!res.ok) {
      throw new Error(`Pool metadata API ${res.status}`);
    }

    const data = await res.json();
    const tokenX = data?.token_x?.symbol || null;
    const tokenY = data?.token_y?.symbol || null;
    const pair = data?.name || (tokenX && tokenY ? `${tokenX}-${tokenY}` : null);
    const meta = {
      address: data?.address || key,
      name: pair,
      token_x_symbol: tokenX,
      token_y_symbol: tokenY,
    };
    poolMetadataCache.set(key, meta);
    return meta;
  } catch (error) {
    log("pool_meta_warn", `Pool metadata lookup failed for ${key.slice(0, 8)}: ${error.message}`);
    const fallback = { address: key, name: null, token_x_symbol: null, token_y_symbol: null };
    poolMetadataCache.set(key, fallback);
    return fallback;
  }
}

// ─── Get Active Bin ────────────────────────────────────────────
export async function getActiveBin({ pool_address }) {
  pool_address = normalizeMint(pool_address);
  const pool = await getPool(pool_address);
  const activeBin = await pool.getActiveBin();

  return {
    binId: activeBin.binId,
    price: pool.fromPricePerLamport(Number(activeBin.price)),
    pricePerLamport: activeBin.price.toString(),
  };
}

// ─── Deploy Position ───────────────────────────────────────────
export async function deployPosition({
  pool_address,
  amount_sol, // legacy: will be used as amount_y if amount_y is not provided
  amount_x,
  amount_y,
  strategy,
  bins_below,
  bins_above,
  downside_pct,
  upside_pct,
  // optional pool metadata for learning (passed by agent when available)
  pool_name,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  initial_tvl,
  initial_mcap,
  initial_volume,
  range_policy,
}) {
  pool_address = normalizeMint(pool_address);
  const activeStrategy = config.strategy.strategy;
  let activeBinsBelow = bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;

  // Guard: clamp bins_below to prevent LLM hallucinations
  const minBins = config.strategy.minBinsBelow ?? 35;
  const maxBins = config.strategy.maxBinsBelow ?? minBins;
  activeBinsBelow = Math.max(minBins, Math.min(maxBins, activeBinsBelow));

  let activeBinsAbove = bins_above ?? 0;

  if (isPoolOnCooldown(pool_address)) {
    log("deploy", `Pool ${pool_address.slice(0, 8)} is on cooldown — skipping`);
    return { success: false, error: "Pool on cooldown — was recently closed with a cooldown reason. Try a different pool." };
  }

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  if (isBaseMintOnCooldown(baseMint)) {
    log("deploy", `Base mint ${baseMint.slice(0, 8)} is on cooldown — skipping deploy for pool ${pool_address.slice(0, 8)}`);
    return { success: false, error: "Token on cooldown — recently closed out-of-range too many times. Try a different token." };
  }

  const activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());

  if (downside_pct != null || upside_pct != null) {
    const downsidePct = Math.max(0, Number(downside_pct ?? 0));
    const upsidePct = Math.max(0, Number(upside_pct ?? 0));

    if (!Number.isFinite(downsidePct) || !Number.isFinite(upsidePct)) {
      throw new Error("downside_pct and upside_pct must be valid numbers.");
    }
    if (downsidePct >= 100) {
      throw new Error("downside_pct must be less than 100.");
    }

    const lowerTargetPrice = activePrice * (1 - downsidePct / 100);
    const upperTargetPrice = activePrice * (1 + upsidePct / 100);
    const lowerBinId = getBinIdFromPrice(lowerTargetPrice, actualBinStep, true);
    const upperBinId = getBinIdFromPrice(upperTargetPrice, actualBinStep, false);

    activeBinsBelow = Math.max(0, activeBin.binId - lowerBinId);
    activeBinsAbove = Math.max(0, upperBinId - activeBin.binId);

    // Meteora DLMM hard limit is 70 bins per position (maxBinId - minBinId <= 69)
    if (activeBinsBelow + activeBinsAbove > 69) {
      log("deploy_warn", `Percentage range requires ${activeBinsBelow + activeBinsAbove} bins, which exceeds Meteora's hard limit of 69 bins. Capping to 69.`);
      if (activeBinsAbove === 0) {
        activeBinsBelow = 69;
      } else {
        const scale = 69 / (activeBinsBelow + activeBinsAbove);
        activeBinsBelow = Math.floor(activeBinsBelow * scale);
        activeBinsAbove = 69 - activeBinsBelow;
      }
    }
  }

  if (process.env.DRY_RUN === "true") {
    const totalBins = activeBinsBelow + activeBinsAbove;
    return {
      dry_run: true,
      would_deploy: {
        pool_address,
        strategy: activeStrategy,
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        amount_x: amount_x || 0,
        amount_y: amount_y || amount_sol || 0,
        wide_range: totalBins > 69,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  const strategyMap = {
    spot: StrategyType.Spot,
    curve: StrategyType.Curve,
    bid_ask: StrategyType.BidAsk,
  };

  const strategyType = strategyMap[activeStrategy];
  if (strategyType === undefined) {
    throw new Error(`Invalid strategy: ${activeStrategy}. Use spot, curve, or bid_ask.`);
  }

  // Calculate amounts
  // If no explicit SOL amount is provided, fall back to the configured dynamic deploy size.
  const fallbackAmountY =
    amount_y == null && amount_sol == null
      ? await (async () => {
          const walletBalance = await getWalletBalances();
          if (!Number.isFinite(Number(walletBalance.sol))) {
            throw new Error(`Wallet balance unavailable: ${walletBalance.error || "RPC query failed"}`);
          }
          return computeDeployAmount(walletBalance.sol);
        })()
      : 0;
  const finalAmountY = amount_y ?? amount_sol ?? fallbackAmountY;
  const finalAmountX = amount_x ?? 0;
  const isSingleSidedSol = finalAmountX <= 0 && finalAmountY > 0;
  if (isSingleSidedSol && (Number(bins_above ?? 0) > 0 || Number(upside_pct ?? 0) > 0)) {
    throw new Error(
      "Single-side SOL deploy cannot use bins_above or upside_pct. Use amount_y with bins_below only; the upper bin is the SDK active bin.",
    );
  }
  if (isSingleSidedSol) {
    activeBinsAbove = 0;
  }
  const totalBins = activeBinsBelow + activeBinsAbove;
  const isWideRange = totalBins > 69;
  const minBinId = activeBin.binId - activeBinsBelow;
  const maxBinId = isSingleSidedSol ? activeBin.binId : activeBin.binId + activeBinsAbove;

  if (minBinId > maxBinId) {
    throw new Error(`Invalid bin range: ${minBinId} -> ${maxBinId}`);
  }
  if (isSingleSidedSol && maxBinId !== activeBin.binId) {
    throw new Error(
      `Single-side SOL deploy must end at the SDK active bin. Expected ${activeBin.binId}, got ${maxBinId}.`,
    );
  }

  await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);

  const minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  const maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  const downsideCoveragePct = activePrice > 0 ? ((activePrice - minPrice) / activePrice) * 100 : null;
  const upsideCoveragePct = activePrice > 0 ? ((maxPrice - activePrice) / activePrice) * 100 : null;
  const totalWidthPct = minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 100 : null;

  // Read base fee directly from pool — baseFactor * binStep / 10^6 gives fee in %
  const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
  const actualBaseFee = base_fee ?? (baseFactor > 0 ? parseFloat((baseFactor * actualBinStep / 1e6 * 100).toFixed(4)) : null);

  const totalYLamports = new BN(Math.floor(finalAmountY * 1e9));
  // For X, we assume it's also 9 decimals for now, or we'd need to fetch mint decimals.
  // Most Meteora pools base tokens are 6 or 9. To be safe, we should fetch.
  let totalXLamports = new BN(0);
  if (finalAmountX > 0) {
    const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint));
    const decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    totalXLamports = new BN(Math.floor(finalAmountX * Math.pow(10, decimals)));
  }

  if (shouldUseLpAgentRelayForDeploy()) {
    try {
      const wallet = getWallet();
      log(
        "deploy",
        `Relay deploy via Agent Meridian: ${pool_address} activeBin ${activeBin.binId} bins ${minBinId}->${maxBinId} amountY=${finalAmountY}`,
      );
      const order = await meridianJson("/execution/zap-in/order", {
        method: "POST",
        headers: getMeridianHeaders(),
        body: JSON.stringify({
          agentId: config.hiveMind.agentId || "agent-local",
          idempotencyKey: `deploy:${pool_address}:${minBinId}:${maxBinId}:${finalAmountY}:${finalAmountX}`,
          poolId: pool_address,
          owner: wallet.publicKey.toString(),
          strategy: activeStrategy === "spot" ? "Spot" : "BidAsk",
          inputSOL: finalAmountY,
          amountY: finalAmountY,
          amountX: finalAmountX,
          percentX: finalAmountX > 0 && finalAmountY > 0 ? 0.5 : 0,
          fromBinId: minBinId,
          toBinId: maxBinId,
          slippageBps: 500,
          provider: "JUPITER_ULTRA",
        }),
      });

      const addLiquidityUnsigned = order?.order?.transactions?.addLiquidity || [];
      const swapUnsigned = order?.order?.transactions?.swap || [];
      if (addLiquidityUnsigned.length + swapUnsigned.length === 0) {
        throw new Error("LPAgent order returned no transactions. Check the pool address, deploy amount, and selected range.");
      }
      assertNoInitializeBinArrayInstructions(addLiquidityUnsigned);

      const addLiquidity = signSerializedTransactions(addLiquidityUnsigned, wallet);
      const swap = signSerializedTransactions(swapUnsigned, wallet);
      const submit = await meridianJson("/execution/zap-in/submit", {
        method: "POST",
        headers: getMeridianHeaders(),
        body: JSON.stringify({
          requestId: order.requestId,
          lastValidBlockHeight: order?.order?.lastValidBlockHeight,
          transactions: {
            addLiquidity,
            swap,
          },
          meta: {
            pool: pool_address,
            strategy: activeStrategy,
          },
        }),
      });

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;
      const refreshed = await getMyPositions({ force: true, silent: true }).catch(() => null);
      const matching = refreshed?.positions?.find(
        (position) => position.pool === pool_address && position.lower_bin === minBinId && position.upper_bin === maxBinId,
      ) || refreshed?.positions?.find((position) => position.pool === pool_address);

      const positionAddress = matching?.position || null;
      if (positionAddress) {
        trackPosition({
          position: positionAddress,
          pool: pool_address,
          pool_name,
          base_mint: baseMint || null,
          strategy: activeStrategy,
          bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
          bin_step,
          volatility,
          fee_tvl_ratio,
          organic_score,
          amount_sol: finalAmountY,
          amount_x: finalAmountX,
          active_bin: activeBin.binId,
          initial_value_usd,
          initial_tvl: initial_tvl || null,
          initial_mcap: initial_mcap || null,
          initial_volume: initial_volume || null,
          range_policy: range_policy || null,
          signal_snapshot: getAndClearStagedSignals(pool_address, baseMint),
        });
      }

      appendDecision({
        type: "deploy",
        actor: "SCREENER",
        pool: pool_address,
        pool_name,
        position: positionAddress,
        summary: `Relay deployed ${finalAmountY} SOL with ${activeStrategy}`,
        reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
        risks: [
          volatility != null ? `volatility ${volatility}` : null,
          fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
        ].filter(Boolean),
        metrics: {
          amount_sol: finalAmountY,
          strategy: activeStrategy,
          active_bin: activeBin.binId,
          min_bin: minBinId,
          max_bin: maxBinId,
          downside_pct: downside_pct ?? downsideCoveragePct,
          upside_pct: upside_pct ?? upsideCoveragePct,
        },
      });

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: positionAddress,
        pool: pool_address,
        pool_name,
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
        price_range: { min: minPrice, max: maxPrice },
        range_coverage: {
          downside_pct: downsideCoveragePct,
          upside_pct: upsideCoveragePct,
          width_pct: totalWidthPct,
          active_price: activePrice,
        },
        bin_step: actualBinStep,
        base_fee: actualBaseFee,
        market: {
          fee_tvl_ratio,
          volatility,
          organic_score,
          initial_tvl,
          initial_mcap,
          initial_volume,
        },
        fee_tvl_ratio,
        volatility,
        organic_score,
        initial_tvl,
        initial_mcap,
        initial_volume,
        strategy: activeStrategy,
        wide_range: isWideRange,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        txs: normalizeExecutionSignatures(submit),
      };
    } catch (error) {
      log("deploy_error", `Relay deploy failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  const wallet = getWallet();
  const newPosition = Keypair.generate();

  log("deploy", `Pool: ${pool_address}`);
  log("deploy", `Strategy: ${activeStrategy}, Bins: ${minBinId} to ${maxBinId} (${totalBins} bins${isWideRange ? " — WIDE RANGE" : ""})`);
  log("deploy", `Amount: ${finalAmountX} X, ${finalAmountY} Y`);
  log("deploy", `Position: ${newPosition.publicKey.toString()}`);

  try {
    const txHashes = [];

    if (isWideRange) {
      // ── Wide Range Path (>69 bins) ─────────────────────────────────
      // Solana limits inner instruction realloc to 10240 bytes, so we can't create
      // a large position in a single initializePosition ix.
      // Solution: createExtendedEmptyPosition (returns Transaction | Transaction[]),
      //           then addLiquidityByStrategyChunkable (returns Transaction[]).

      // Phase 1: Create empty position (may be multiple txs)
      const createTxs = await pool.createExtendedEmptyPosition(
        minBinId,
        maxBinId,
        newPosition.publicKey,
        wallet.publicKey,
      );
      const createTxArray = Array.isArray(createTxs) ? createTxs : [createTxs];
      for (let i = 0; i < createTxArray.length; i++) {
        const signers = i === 0 ? [wallet, newPosition] : [wallet];
        const txHash = await sendAndConfirmTransaction(getConnection(), createTxArray[i], signers);
        txHashes.push(txHash);
        log("deploy", `Create tx ${i + 1}/${createTxArray.length}: ${txHash}`);
      }

      // Phase 2: Add liquidity (may be multiple txs)
      const addTxs = await pool.addLiquidityByStrategyChunkable({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { minBinId, maxBinId, strategyType },
        slippage: 10, // 10%
      });
      const addTxArray = Array.isArray(addTxs) ? addTxs : [addTxs];
      for (let i = 0; i < addTxArray.length; i++) {
        const txHash = await sendAndConfirmTransaction(getConnection(), addTxArray[i], [wallet]);
        txHashes.push(txHash);
        log("deploy", `Add liquidity tx ${i + 1}/${addTxArray.length}: ${txHash}`);
      }
    } else {
      // ── Standard Path (≤69 bins) ─────────────────────────────────
      const tx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { maxBinId, minBinId, strategyType },
        slippage: 1000, // 10% in bps
      });
      const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet, newPosition]);
      txHashes.push(txHash);
    }

    log("deploy", `SUCCESS — ${txHashes.length} tx(s): ${txHashes[0]}`);

    _positionsCacheAt = 0;
    trackPosition({
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      base_mint: pool.lbPair?.tokenXMint?.toString() || baseMint || null,
      strategy: activeStrategy,
      bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
      bin_step,
      volatility,
      fee_tvl_ratio,
      organic_score,
      amount_sol: finalAmountY,
      amount_x: finalAmountX,
      active_bin: activeBin.binId,
      initial_value_usd,
      initial_tvl: initial_tvl || null,
      initial_mcap: initial_mcap || null,
      initial_volume: initial_volume || null,
      range_policy: range_policy || null,
      signal_snapshot: getAndClearStagedSignals(pool_address, pool.lbPair?.tokenXMint?.toString() || baseMint),
    });

    appendDecision({
      type: "deploy",
      actor: "SCREENER",
      pool: pool_address,
      pool_name,
      position: newPosition.publicKey.toString(),
      summary: `Deployed ${finalAmountY} SOL with ${activeStrategy}`,
      reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
      risks: [
        volatility != null ? `volatility ${volatility}` : null,
        fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
      ].filter(Boolean),
      metrics: {
        amount_sol: finalAmountY,
        strategy: activeStrategy,
        active_bin: activeBin.binId,
        min_bin: minBinId,
        max_bin: maxBinId,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
      },
    });

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
      price_range: { min: minPrice, max: maxPrice },
      range_coverage: {
        downside_pct: downsideCoveragePct,
        upside_pct: upsideCoveragePct,
        width_pct: totalWidthPct,
        active_price: activePrice,
      },
      bin_step: actualBinStep,
      base_fee: actualBaseFee,
      market: {
        fee_tvl_ratio,
        volatility,
        organic_score,
        initial_tvl,
        initial_mcap,
        initial_volume,
      },
      fee_tvl_ratio,
      volatility,
      organic_score,
      initial_tvl,
      initial_mcap,
      initial_volume,
      strategy: activeStrategy,
      wide_range: isWideRange,
      amount_x: finalAmountX,
      amount_y: finalAmountY,
      txs: txHashes,
    };
  } catch (error) {
    log("deploy_error", error.message);
    return { success: false, error: error.message };
  }
}

const POSITIONS_CACHE_TTL = 5 * 60_000; // 5 minutes

let _positionsCache = null;
let _positionsCacheAt = 0;
let _positionsInflight = null; // deduplicates concurrent calls
// Tracks positions intentionally closed by close_position — bypass ghost-close protection for 5 min
const _intentionallyClosedPositions = new Map(); // positionAddress → closedAtMs
const _closingPositions = new Map(); // positionAddress → closeStartedAtMs
const INTENTIONAL_CLOSE_TTL = 5 * 60_000;
let _consecutiveEmptyApiCount = 0; // tracks how many times API returned 0 consecutively
const GHOST_CLOSE_MAX_CONSECUTIVE = 5; // allow sync after this many consecutive 0-position API responses

// Owner-filtered position addresses only. No quotes, PnL or price API calls.
export async function getCloseCandidates(minSlot = 0) {
  const sdk = require("@meteora-ag/dlmm");
  const wallet = getWallet().publicKey;
  const accounts = await getConnection().getProgramAccounts(
    new PublicKey(sdk.LBCLMM_PROGRAM_IDS["mainnet-beta"]), {
      commitment: "confirmed",
      ...(minSlot ? { minContextSlot: minSlot } : {}),
      filters: [sdk.positionV2Filter(), sdk.positionOwnerFilter(wallet)],
      dataSlice: { offset: 8, length: 32 },
    },
  );
  const tracked = new Map(getTrackedPositions(true).map(p => [p.position, p]));
  const cached = new Map((_positionsCache?.positions || []).map(p => [p.position, p]));
  return accounts.map(({ pubkey, account }) => {
    const position = pubkey.toBase58();
    const pool = new PublicKey(account.data).toBase58();
    const known = tracked.get(position);
    const snapshot = cached.get(position);
    return {
      ...snapshot, position, pool,
      pair: snapshot?.pair || known?.pool_name || position.slice(0, 8),
      base_mint: snapshot?.base_mint || known?.base_mint || null,
      needs_refresh: !known || known.pool !== pool || !snapshot,
    };
  });
}

// Fetch current TVL for a pool (used by whale exit guard)
const _poolTvlCache = new Map();
const POOL_TVL_CACHE_TTL_MS = 30_000;
async function fetchPoolTvl(poolAddress) {
  const cached = _poolTvlCache.get(poolAddress);
  if (cached && Date.now() - cached.at < POOL_TVL_CACHE_TTL_MS) return cached.value;
  try {
    const discoveryBase = "https://pool-discovery-api.datapi.meteora.ag";
    const url = `${discoveryBase}/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=5m`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = await res.json();
    const poolData = data?.data?.[0];
    const tvl = parseFloat(poolData?.active_tvl ?? poolData?.tvl ?? poolData?.liquidity ?? 0);
    const value = tvl > 0 ? tvl : null;
    _poolTvlCache.set(poolAddress, { at: Date.now(), value });
    return value;
  } catch {
    return null;
  }
}

// ─── Fetch DLMM PnL API for all positions in a pool ────────────
async function fetchDlmmPnlForPool(poolAddress, walletAddress) {
  const url = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${walletAddress}&status=open&pageSize=100&page=1`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      log("pnl_api", `HTTP ${res.status} for pool ${poolAddress.slice(0, 8)}`);
      return {};
    }
    const data = await res.json();
    const positions = data.positions || data.data || [];
    if (positions.length === 0) {
      log("pnl_api", `No positions returned for pool ${poolAddress.slice(0, 8)} — keys: ${Object.keys(data).join(", ")}`);
    }
    const byAddress = {};
    for (const p of positions) {
      const addr = p.positionAddress || p.address || p.position;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("pnl_api", `Fetch error for pool ${poolAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

// ─── Get Position PnL (Meteora API) ─────────────────────────────
export async function getPositionPnl({ pool_address, position_address }) {
  pool_address = normalizeMint(pool_address);
  position_address = normalizeMint(position_address);
  const walletAddress = getWallet().publicKey.toString();
  if (config.pnl.source === "rpc") {
    try {
      const payload = await getMyPositions({ force: true, silent: true });
      const position = payload?.positions?.find((entry) => entry.position === position_address);
      if (position) {
        return {
          pnl_usd: position.pnl_usd,
          pnl_pct: position.pnl_pct,
          pnl_pct_suspicious: position.pnl_pct_suspicious,
          current_value_usd: position.total_value_usd,
          unclaimed_fee_usd: position.unclaimed_fees_usd,
          all_time_fees_usd: position.collected_fees_usd,
          fee_per_tvl_24h: position.fee_per_tvl_24h,
          in_range: position.in_range,
          lower_bin: position.lower_bin,
          upper_bin: position.upper_bin,
          active_bin: position.active_bin,
          age_minutes: position.age_minutes,
          source: payload.source,
        };
      }
    } catch (error) {
      log("pnl_warn", `RPC PnL lookup failed; falling back to legacy position path: ${error.message}`);
    }
  }
  if (config.pnl.source !== "rpc" && shouldUseLpAgentRelay()) {
    try {
      const payload = await fetchOpenPositionsFromMeridian({
        walletAddress,
        agentId: config.hiveMind.agentId || "agent-local",
      });
      const p = payload?.positions?.find((position) => position.position === position_address);
      if (p) {
        return {
          pnl_usd: p.pnl_usd,
          pnl_pct: p.pnl_pct,
          current_value_usd: p.total_value_usd,
          unclaimed_fee_usd: p.unclaimed_fees_usd,
          all_time_fees_usd: p.collected_fees_usd,
          fee_per_tvl_24h: p.fee_per_tvl_24h,
          in_range: p.in_range,
          lower_bin: p.lower_bin,
          upper_bin: p.upper_bin,
          active_bin: p.active_bin,
          age_minutes: p.age_minutes,
          request_id: payload?.requestId || null,
        };
      }
      log("pnl_warn", "Relay positions API did not include requested position; falling back to Meteora PnL path");
    } catch (error) {
      log("pnl_warn", `Relay PnL lookup failed; falling back to Meteora PnL path: ${error.message}`);
    }
  }
  try {
    const byAddress = await fetchDlmmPnlForPool(pool_address, walletAddress);
    const p = byAddress[position_address];
    if (!p) return { error: "Position not found in PnL API" };

    const unclaimedUsd    = parseFloat(p.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(p.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0);
    const currentValueUsd = parseFloat(p.unrealizedPnl?.balances || 0);
    return {
      pnl_usd:           Math.round((p.pnlUsd ?? 0) * 100) / 100,
      pnl_pct:           Math.round((p.pnlPctChange ?? 0) * 100) / 100,
      current_value_usd: Math.round(currentValueUsd * 100) / 100,
      unclaimed_fee_usd: Math.round(unclaimedUsd * 100) / 100,
      all_time_fees_usd: Math.round(parseFloat(p.allTimeFees?.total?.usd || 0) * 100) / 100,
      fee_per_tvl_24h:   readFeeTvl24h(p) != null
        ? Math.round(readFeeTvl24h(p) * 100) / 100
        : null,
      in_range:    !p.isOutOfRange,
      lower_bin:   p.lowerBinId      ?? null,
      upper_bin:   p.upperBinId      ?? null,
      active_bin:  p.poolActiveBinId ?? null,
      age_minutes: p.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
    };
  } catch (error) {
    log("pnl_error", error.message);
    return { error: error.message };
  }
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function normalizeRelayPosition(position) {
  if (!position || typeof position !== "object") return position;
  if (!config.management.solMode) return position;

  const totalValueNative = position.total_value_native ?? position.total_value_usd;
  const unclaimedFeesNative = position.unclaimed_fees_native ?? position.unclaimed_fees_usd;
  const collectedFeesNative = position.collected_fees_native ?? position.collected_fees_usd;
  const pnlNative = position.pnl_native ?? position.pnl_usd;
  const derivedPnlPct = position.pnl_pct_derived_native ?? position.pnl_pct_derived;

  return {
    ...position,
    total_value_usd: totalValueNative,
    unclaimed_fees_usd: unclaimedFeesNative,
    collected_fees_usd: collectedFeesNative,
    pnl_usd: pnlNative,
    pnl_pct_derived: derivedPnlPct,
  };
}

function deriveOpenPnlPct(binData, solMode = false) {
  if (!binData) return null;

  const deposit = solMode
    ? safeNum(binData.allTimeDeposits?.total?.sol)
    : safeNum(binData.allTimeDeposits?.total?.usd);
  if (deposit <= 0) return null;

  const balances = solMode
    ? safeNum(binData.unrealizedPnl?.balancesSol)
    : safeNum(binData.unrealizedPnl?.balances);
  const unclaimedFees = solMode
    ? safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
    : safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd);
  const withdrawals = solMode
    ? safeNum(binData.allTimeWithdrawals?.total?.sol)
    : safeNum(binData.allTimeWithdrawals?.total?.usd);
  const fees = solMode
    ? safeNum(binData.allTimeFees?.total?.sol)
    : safeNum(binData.allTimeFees?.total?.usd);

  const pnl = balances + unclaimedFees + withdrawals + fees - deposit;
  return (pnl / deposit) * 100;
}

function deriveLpAgentPnlPct(lpData, solMode = false) {
  if (!lpData) return null;
  const deposit = solMode ? safeNum(lpData.inputNative) : safeNum(lpData.inputValue);
  if (deposit <= 0) return null;

  const currentValue = solMode ? safeNum(lpData.valueNative) : safeNum(lpData.value);
  const unclaimedFees = solMode ? safeNum(lpData.unCollectedFeeNative) : safeNum(lpData.unCollectedFee);
  const pnl = currentValue + unclaimedFees - deposit;
  return (pnl / deposit) * 100;
}

async function fetchRawOpenPositionsFromMeridian({ walletAddress, agentId }) {
  const search = new URLSearchParams({
    owner: walletAddress,
    agentId: agentId || "agent-local",
  });
  const payload = await meridianJson(`/positions/open/raw?${search.toString()}`, {
    retry: {
      maxElapsedMs: 30_000,
      perAttemptTimeoutMs: 30_000,
    },
  });
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const byPosition = {};
  for (const row of rows) {
    const addr = row?.position || row?.id || row?.tokenId;
    if (addr) byPosition[addr] = row;
  }
  return {
    ...payload,
    data: rows,
    byPosition,
  };
}

// ─── Get My Positions ──────────────────────────────────────────
function handleRpcGhostClose(entry) {
  if (!entry.pool || !entry.position) return;
  void (async () => {
    const verification = await getPositionAccountCloseStatus(entry.position);
    if (!verification.known) {
      const detail = `account verification unavailable: ${verification.error || "unknown RPC error"}`;
      // Keep a submitted close pending instead of changing it into an external
      // close. A retry will finalize it once the RPC endpoint recovers.
      log("positions_warn", `Deferring ghost-close finalization for ${entry.position.slice(0, 8)}: ${detail}`);
      setTimeout(() => handleRpcGhostClose(entry), 15_000);
      return;
    }
    if (!verification.closed) {
      const detail = "position account still exists on-chain";
      recordReopen(entry.position, `ghost-close rejected; ${detail}`);
      log("positions_warn", `Rejected ghost-close for ${entry.position.slice(0, 8)}: ${detail}`);
      return;
    }

    const snapshot = _positionsCache?.positions?.find((position) => position.position === entry.position) || null;
    const deployedAt = entry.deployed_at ? new Date(entry.deployed_at).getTime() : null;
    const minutesHeld = deployedAt ? Math.floor((Date.now() - deployedAt) / 60000) : null;
    const fallbackPair = resolvePoolDisplayName({ tracked: entry, snapshot, poolAddress: entry.pool, positionAddress: entry.position });
    const submittedByBot = !!entry.close_submitted_at;
    const reason = submittedByBot
      ? deriveGhostCloseReason(entry, snapshot)
      : "Position closed manually on Meteora";
    const baseMint = entry.close_submitted_base_mint || entry.base_mint || null;

    if (submittedByBot) finalizeSubmittedClose(entry.position, reason);
    else classifyGhostClose(entry.position, reason);
    // A late confirmation must still count once in the daily report.
    try {
      await recordPerformanceFromSnapshot({
        tracked: entry, snapshot, positionAddress: entry.position,
        poolAddress: entry.pool, poolName: fallbackPair, baseMint, reason,
        recordedAt: entry.close_submitted_at || undefined,
      });
    } catch (error) {
      log("performance_warn", `Close performance record failed for ${entry.position.slice(0, 8)}: ${error.message}`);
    }

    // A close performed directly in Meteora is external to this bot. It is
    // recorded and reported, but never closed again and never swapped here.
    const autoSwap = submittedByBot
      ? { success: false, error: "Close baru terverifikasi. Status swap belum diketahui, cek saldo token." }
      : { success: true, skipped: true, manual: true, reason: "Manual Meteora close; no bot action" };

    const pair = await resolvePoolDisplayNameAsync({
      tracked: entry,
      snapshot,
      poolAddress: entry.pool,
      positionAddress: entry.position,
    });
    await notifyClose({
      position: entry.position,
      pair,
      pnlValue: snapshot?.pnl_usd ?? entry.last_pnl_usd ?? 0,
      pnlPct: snapshot?.pnl_pct ?? entry.last_pnl_pct ?? 0,
      estimated: true,
      pnlUnit: config.management.solMode ? "SOL" : "USD",
      reason,
      autoSwap,
      meta: buildCloseNotificationMeta({
        tracked: entry,
        snapshot,
        positionAddress: entry.position,
        minutesHeld,
      }),
    });
  })().catch((error) => {
    log("telegram_error", `Ghost-close finalization failed for ${entry.position.slice(0, 8)}: ${error.message}`);
  });
}

function stalePositions() {
  return {
    ..._positionsCache,
    stale: true,
    positions: _positionsCache.positions.map((position) => ({
      ...position, pnl_pct_suspicious: true, pnl_sync_reason: "Menunggu data posisi terbaru",
    })),
  };
}

export async function getMyPositions({ force = false, silent = false } = {}) {
  if (!force && _positionsCache && Date.now() - _positionsCacheAt < POSITIONS_CACHE_TTL) {
    return _positionsCache;
  }
  if (_positionsInflight) return _positionsInflight;

  let walletAddress;
  try {
    walletAddress = getWallet().publicKey.toString();
  } catch {
    return { wallet: null, total_positions: 0, positions: [], error: "Wallet not configured" };
  }

  _positionsInflight = (async () => { try {
    const verifiedByAddress = new Map();
    if (config.pnl.source === "rpc") {
      try {
        if (!silent) log("positions", "Computing PnL from dedicated RPC...");
        const rpcResult = await computePositions(walletAddress);
        const { getTrackedPositions } = await import("../state.js");
        const trackedOpen = getTrackedPositions(true).filter((position) => {
          const age = Date.now() - new Date(position.deployed_at || 0).getTime();
          return age > 5 * 60_000 && !_closingPositions.has(position.position);
        });
        if (rpcResult.positions.length === 0 && trackedOpen.length > 0) {
          throw new Error(`RPC returned 0 positions while state tracks ${trackedOpen.length}; verifying through legacy path`);
        }
        if (rpcResult.positions.length < trackedOpen.length) {
          // Keep independently verified positions eligible for profit exits
          // while the portfolio API checks any missing accounts.
          for (const position of rpcResult.positions) verifiedByAddress.set(position.position, position);
          throw new Error(`RPC returned only ${rpcResult.positions.length}/${trackedOpen.length} tracked positions; verifying through legacy path`);
        }

        if (config.management.whaleExitEnabled && rpcResult.positions.length > 0) {
          const tvlResults = await Promise.allSettled(
            rpcResult.positions.map((position) => fetchPoolTvl(position.pool)),
          );
          rpcResult.positions.forEach((position, index) => {
            const result = tvlResults[index];
            position.current_tvl = result.status === "fulfilled" ? result.value : null;
          });
        }

        syncOpenPositions([...rpcResult.positions.map((position) => position.position), ..._closingPositions.keys()], {
          onGhostClose: handleRpcGhostClose,
        });
        _consecutiveEmptyApiCount = 0;
        _positionsCache = rpcResult;
        _positionsCacheAt = Date.now();
        return rpcResult;
      } catch (error) {
        log("positions_warn", `RPC PnL path failed; falling back to custom legacy path: ${error.message}`);
      }
    }

    let relayLpAgentByPosition = null;
    let relayRequestId = null;
    if (config.pnl.source !== "rpc" && shouldUseLpAgentRelay()) {
      try {
        if (!silent) log("positions", "Fetching raw LPAgent open positions via Agent Meridian relay...");
        const result = await fetchRawOpenPositionsFromMeridian({
          walletAddress,
          agentId: config.hiveMind.agentId || "agent-local",
        });
        relayLpAgentByPosition = result.byPosition || {};
        relayRequestId = result.requestId || result.request_id || null;
      } catch (error) {
        log("positions_warn", `Agent Meridian raw relay failed: ${error.message}`);
      }
    }

    // Portfolio API discovers open pools/positions for this wallet.
    // Detailed range data stays on Meteora PnL API; value/PnL can be overridden by LPAgent below.
    if (!silent) log("positions", "Fetching portfolio via Meteora portfolio API...");
    const portfolioUrl = `https://dlmm.datapi.meteora.ag/portfolio/open?user=${walletAddress}`;
    const res = await fetch(portfolioUrl);
    if (!res.ok) throw new Error(`Portfolio API ${res.status}: ${await res.text().catch(() => "")}`);
    const portfolio = await res.json();

    const pools = portfolio.pools || [];
    log("positions", `Found ${pools.length} pool(s) with open positions`);

    // Fetch bin data (lowerBinId, upperBinId, poolActiveBinId) for all pools in parallel
    // Needed for rules 3 & 4 (active_bin vs upper_bin comparison)
    const binDataByPool = {};
    const pnlMaps = await Promise.all(pools.map(pool => fetchDlmmPnlForPool(pool.poolAddress, walletAddress)));
    pools.forEach((pool, i) => { binDataByPool[pool.poolAddress] = pnlMaps[i]; });
    const lpAgentByPosition = relayLpAgentByPosition || {};

    // Fetch current pool TVL for whale exit guard (lightweight, parallel)
    const poolTvlMap = {};
    if (config.management.whaleExitEnabled && pools.length > 0) {
      const tvlFetches = await Promise.allSettled(
        pools.map(pool => fetchPoolTvl(pool.poolAddress))
      );
      pools.forEach((pool, i) => {
        const result = tvlFetches[i];
        if (result.status === "fulfilled" && result.value != null) {
          poolTvlMap[pool.poolAddress] = result.value;
        }
      });
    }

    const positions = [];
    for (const pool of pools) {
      for (const positionAddress of (pool.listPositions || [])) {
        const verified = verifiedByAddress.get(positionAddress);
        if (verified) {
          positions.push(verified);
          continue;
        }
        let tracked = getTrackedPosition(positionAddress);
        const isOOR = pool.outOfRange || pool.positionsOutOfRange?.includes(positionAddress);

        if (isOOR) markOutOfRange(positionAddress);
        else markInRange(positionAddress);

        // Bin data: from supplemental PnL call (OOR) or tracked state (in-range)
        const binData = binDataByPool[pool.poolAddress]?.[positionAddress];
        const feePerTvl24h = readFeeTvl24h(pool) ?? readFeeTvl24h(binData);
        if (!binData) {
          log("positions_warn", `PnL API missing data for ${positionAddress.slice(0, 8)} in pool ${pool.poolAddress.slice(0, 8)} — using portfolio only for open-position discovery`);
        }
        const lowerBin  = binData?.lowerBinId      ?? tracked?.bin_range?.min ?? null;
        const upperBin  = binData?.upperBinId      ?? tracked?.bin_range?.max ?? null;
        const activeBin = binData?.poolActiveBinId ?? tracked?.bin_range?.active ?? null;

        if (
          !tracked &&
          config.runtime?.manualPositionAdoptionEnabled &&
          lowerBin != null &&
          upperBin != null
        ) {
          const pair = resolvePoolDisplayName({
            tracked: null,
            snapshot: { pair: pool.tokenX && pool.tokenY ? `${pool.tokenX}-${pool.tokenY}` : null },
            poolAddress: pool.poolAddress,
            positionAddress,
          });
          const depositSol = Number(binData?.allTimeDeposits?.total?.sol || 0);
          const depositUsd = Number(binData?.allTimeDeposits?.total?.usd || 0);
          const createdAt = binData?.createdAt
            ? new Date(Number(binData.createdAt) * 1000).toISOString()
            : null;
          trackPosition({
            position: positionAddress,
            pool: pool.poolAddress,
            pool_name: pair,
            base_mint: pool.tokenXMint || null,
            strategy: "manual",
            bin_range: { min: lowerBin, max: upperBin, active: activeBin },
            amount_sol: depositSol > 0 ? depositSol : null,
            amount_x: 0,
            active_bin: activeBin,
            bin_step: pool.binStep ?? pool.lbPair?.binStep ?? null,
            volatility: null,
            fee_tvl_ratio: feePerTvl24h,
            organic_score: null,
            initial_value_usd: depositUsd > 0 ? depositUsd : null,
            initial_tvl: poolTvlMap[pool.poolAddress] ?? null,
            initial_mcap: null,
            initial_volume: null,
            range_policy: "manual_adopted",
            signal_snapshot: null,
            deployed_at: createdAt,
            origin: "manual",
            event_action: "adopt",
          });
          tracked = getTrackedPosition(positionAddress);
        }
        const lpData = lpAgentByPosition[positionAddress] || null;

        const ageFromState = tracked?.deployed_at
          ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
          : null;
        const reportedPnlPct = lpData
          ? parseFloat(config.management.solMode ? (lpData.pnl?.percentNative || 0) : (lpData.pnl?.percent || 0))
          : binData
            ? parseFloat(config.management.solMode ? (binData.pnlSolPctChange || 0) : (binData.pnlPctChange || 0))
            : null;
        const derivedPnlPct = lpData
          ? deriveLpAgentPnlPct(lpData, config.management.solMode)
          : binData
            ? deriveOpenPnlPct(binData, config.management.solMode)
            : null;
        const pnlPctDiff = reportedPnlPct != null && derivedPnlPct != null
          ? Math.abs(reportedPnlPct - derivedPnlPct)
          : null;
        // Both reported and derived PnL here come from the same indexer.
        // Without a matching RPC share snapshot neither can verify a capital change.
        if (pnlPctDiff != null && pnlPctDiff > (config.management.pnlSanityMaxDiffPct ?? 5)) {
          log("positions_warn", `PnL pct diff diagnostic for ${positionAddress.slice(0, 8)}: reported=${reportedPnlPct.toFixed(2)} derived=${derivedPnlPct.toFixed(2)} diff=${pnlPctDiff.toFixed(2)}`);
        }

        positions.push({
          position:           positionAddress,
          pool:               pool.poolAddress,
          pair:               resolvePoolDisplayName({
            tracked,
            snapshot: { pair: pool.tokenX && pool.tokenY ? `${pool.tokenX}-${pool.tokenY}` : null },
            poolAddress: pool.poolAddress,
            positionAddress,
          }),
          base_mint:          pool.tokenXMint,
          lower_bin:          lowerBin,
          upper_bin:          upperBin,
          active_bin:         activeBin,
          in_range:           binData ? !binData.isOutOfRange : !isOOR,
          unclaimed_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.unCollectedFeeNative)
                  : safeNum(lpData.unCollectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol || 0)
                  : parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)
              ) * 10000) / 10000
            : null,
          total_value_usd:    lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.valueNative)
                  : safeNum(lpData.value)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.balancesSol || 0)
                  : parseFloat(binData.unrealizedPnl?.balances || 0)
              ) * 10000) / 10000
            : null,
          // Always-USD fields for internal accounting and lesson recording.
          total_value_true_usd: lpData
            ? Math.round(safeNum(lpData.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.unrealizedPnl?.balances || 0) * 10000) / 10000
            : null,
          collected_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.collectedFeeNative)
                  : safeNum(lpData.collectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.allTimeFees?.total?.sol || 0) : (binData.allTimeFees?.total?.usd || 0)) * 10000) / 10000
            : null,
          collected_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.collectedFee) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.allTimeFees?.total?.usd || 0) * 10000) / 10000
            : null,
          pnl_usd:            lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.pnl?.valueNative)
                  : safeNum(lpData.pnl?.value)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.pnlSol || 0) : (binData.pnlUsd || 0)) * 10000) / 10000
            : null,
          pnl_true_usd:       lpData
            ? Math.round(safeNum(lpData.pnl?.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.pnlUsd || 0) * 10000) / 10000
            : null,
          pnl_pct:            (lpData || binData)
            ? Math.round(reportedPnlPct * 100) / 100
            : null,
          pnl_pct_derived:    derivedPnlPct != null ? Math.round(derivedPnlPct * 100) / 100 : null,
          pnl_pct_diff:       pnlPctDiff != null ? Math.round(pnlPctDiff * 100) / 100 : null,
          pnl_pct_suspicious: true,
          pnl_sync_reason: "Menunggu verifikasi likuiditas RPC",
          unclaimed_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.unCollectedFee) * 10000) / 10000
            : binData
            ? Math.round((parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) * 10000) / 10000
            : null,
          fee_per_tvl_24h:    feePerTvl24h != null
            ? Math.round(feePerTvl24h * 100) / 100
            : null,
          age_minutes:        binData?.createdAt ? Math.floor((Date.now() - binData.createdAt * 1000) / 60000) : ageFromState,
          minutes_out_of_range: minutesOutOfRange(positionAddress),
          instruction:        tracked?.instruction ?? null,
          current_tvl:        poolTvlMap[pool.poolAddress] ?? null,
        });
      }
    }

    const result = { wallet: walletAddress, total_positions: positions.length, positions };

    // GHOST-CLOSE PROTECTION: Cross-check API result against state.js
    // If the API returns 0 positions but state.js has open positions that have
    // existed for >5min, this is likely an API hiccup — skip sync and keep cache.
    const { getTrackedPositions } = await import("../state.js");
    const stateOpenPositions = getTrackedPositions(true); // openOnly=true
    const stateOpenCount = stateOpenPositions.filter(p => {
      const age = Date.now() - new Date(p.deployed_at || 0).getTime();
      return age > 5 * 60_000; // older than 5 min grace period
    }).length;

    // Clean up expired intentional-close entries
    const nowMs = Date.now();
    for (const [addr, ts] of _intentionallyClosedPositions.entries()) {
      if (nowMs - ts > INTENTIONAL_CLOSE_TTL) _intentionallyClosedPositions.delete(addr);
    }
    for (const [addr, ts] of _closingPositions.entries()) {
      if (nowMs - ts > INTENTIONAL_CLOSE_TTL) _closingPositions.delete(addr);
    }

    if (positions.length === 0 && stateOpenCount > 0) {
      // Check if ALL state open positions were intentionally closed recently
      const allIntentionallyClosed = stateOpenPositions
        .filter(p => {
          const age = Date.now() - new Date(p.deployed_at || 0).getTime();
          return age > 5 * 60_000;
        })
        .every(p => _intentionallyClosedPositions.has(p.position) || _closingPositions.has(p.position));
      const closeVerificationInProgress = _closingPositions.size > 0;

      if (allIntentionallyClosed || closeVerificationInProgress) {
        // Safe to sync — these positions were closed by us, not an API glitch
        log("positions_warn", `API returned 0 positions — all ${stateOpenCount} open position(s) were intentionally closed, allowing sync`);
        _consecutiveEmptyApiCount = 0;
      } else {
        _consecutiveEmptyApiCount++;
        if (_consecutiveEmptyApiCount >= GHOST_CLOSE_MAX_CONSECUTIVE) {
          // API has been consistently returning 0 for multiple cycles. Accept the
          // sync result, but classify the source later after RPC account checks.
          log("positions_warn", `API returned 0 positions for ${_consecutiveEmptyApiCount} consecutive checks — accepting as missing from chain, allowing sync`);
          _consecutiveEmptyApiCount = 0;
          // Fall through to normal sync below
        } else {
          // API returned empty but state.js knows of open positions — suspicious
          log("positions_warn", `API returned 0 positions but state.js has ${stateOpenCount} open position(s) — skipping sync to prevent ghost-close (${_consecutiveEmptyApiCount}/${GHOST_CLOSE_MAX_CONSECUTIVE})`);
          // Return stale cache if we have it, otherwise return the empty result without syncing
          if (_positionsCache && !_positionsCache.error && _positionsCache.positions?.length > 0) {
            log("positions_warn", `Returning stale cache (age: ${Math.round((Date.now() - _positionsCacheAt) / 1000)}s)`);
            return stalePositions();
          }
          // No cache — return empty without syncing state
          return result;
        }
      }
    } else {
      // API returned positions (or state is empty) — reset counter
      _consecutiveEmptyApiCount = 0;
    }

    // Normal case: sync state.js with live API data
    syncOpenPositions([...positions.map((p) => p.position), ..._closingPositions.keys()], {
      onGhostClose: (entry) => {
        return handleRpcGhostClose(entry);

        void (async () => {
          const pair = await resolvePoolDisplayNameAsync({
            tracked: entry,
            snapshot,
            poolAddress: entry.pool,
            positionAddress: entry.position,
          });
          const reason = deriveGhostCloseReason(entry, snapshot);
          return notifyClose({
            position: entry.position,
            pair,
            pnlValue: snapshot?.pnl_usd ?? entry.last_pnl_usd ?? 0,
            pnlPct: snapshot?.pnl_pct ?? entry.last_pnl_pct ?? 0,
            pnlUnit: config.management.solMode ? "SOL" : "USD",
            reason,
            autoSwap: null,
            meta: buildCloseNotificationMeta({
              tracked: entry,
              snapshot,
              positionAddress: entry.position,
              minutesHeld,
            }),
          });
        })().catch((error) => {
          log("telegram_error", `Ghost-close notification crashed for ${fallbackPair}: ${error.message}`);
        });
      },
    });

    _positionsCache = result;
    _positionsCacheAt = Date.now();
    return result;
  } catch (error) {
    log("positions_error", `Portfolio fetch failed: ${error.stack || error.message}`);
    // Return stale cache to prevent ghost-close from API failures
    if (_positionsCache && !_positionsCache.error) {
      log("positions_warn", `Returning stale cache to prevent ghost-close (age: ${Math.round((Date.now() - _positionsCacheAt) / 1000)}s)`);
      return stalePositions();
    }
    return { wallet: walletAddress, total_positions: 0, positions: [], error: error.message };
  } finally {
    _positionsInflight = null;
  }
  })();
  return _positionsInflight;
}

// ─── Get Positions for Any Wallet ─────────────────────────────
export async function getWalletPositions({ wallet_address }) {
  try {
    const DLMM_PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");

    const accounts = await getConnection().getProgramAccounts(DLMM_PROGRAM, {
      filters: [{ memcmp: { offset: 40, bytes: new PublicKey(wallet_address).toBase58() } }],
    });

    if (accounts.length === 0) {
      return { wallet: wallet_address, total_positions: 0, positions: [] };
    }

    const raw = accounts.map((acc) => ({
      position: acc.pubkey.toBase58(),
      pool: new PublicKey(acc.account.data.slice(8, 40)).toBase58(),
    }));

    // Enrich with PnL API
    const uniquePools = [...new Set(raw.map((r) => r.pool))];
    const pnlMaps = await Promise.all(uniquePools.map((pool) => fetchDlmmPnlForPool(pool, wallet_address)));
    const pnlByPool = {};
    uniquePools.forEach((pool, i) => { pnlByPool[pool] = pnlMaps[i]; });

    const positions = raw.map((r) => {
      const p = pnlByPool[r.pool]?.[r.position] || null;

      return {
        position:           r.position,
        pool:               r.pool,
        lower_bin:          p?.lowerBinId      ?? null,
        upper_bin:          p?.upperBinId      ?? null,
        active_bin:         p?.poolActiveBinId ?? null,
        in_range:           p ? !p.isOutOfRange : null,
        unclaimed_fees_usd: Math.round((p ? (parseFloat(p.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(p.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) : 0) * 100) / 100,
        total_value_usd:    Math.round((p ? parseFloat(p.unrealizedPnl?.balances || 0) : 0) * 100) / 100,
        pnl_usd:            Math.round((p?.pnlUsd ?? 0) * 100) / 100,
        pnl_pct:            Math.round((p?.pnlPctChange ?? 0) * 100) / 100,
        age_minutes:        p?.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
      };
    });

    return { wallet: wallet_address, total_positions: positions.length, positions };
  } catch (error) {
    log("wallet_positions_error", error.message);
    return { wallet: wallet_address, total_positions: 0, positions: [], error: error.message };
  }
}

// ─── Search Pools by Query ─────────────────────────────────────
export async function searchPools({ query, limit = 10 }) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return {
    query,
    total: pools.length,
    pools: pools.map((p) => ({
      pool: p.address || p.pool_address,
      name: p.name,
      bin_step: p.bin_step ?? p.dlmm_params?.bin_step,
      fee_pct: p.base_fee_percentage ?? p.fee_pct,
      tvl: p.liquidity,
      volume_24h: p.trade_volume_24h,
      token_x: { symbol: p.mint_x_symbol ?? p.token_x?.symbol, mint: p.mint_x ?? p.token_x?.address },
      token_y: { symbol: p.mint_y_symbol ?? p.token_y?.symbol, mint: p.mint_y ?? p.token_y?.address },
    })),
  };
}

// ─── Claim Fees ────────────────────────────────────────────────
export async function claimFees({ position_address }) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  }

  if (_closingPositions.has(position_address)) {
    return {
      success: false,
      close_in_progress: true,
      position: position_address,
      error: "Position close is already in progress",
    };
  }

  const tracked = getTrackedPosition(position_address);
  if (tracked?.closed) {
    return { success: false, error: "Position already closed — fees were claimed during close" };
  }

  try {
    log("claim", `Claiming fees for position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const beforeClaim = await getPositionPnl({
      pool_address: poolAddress.toString(),
      position_address,
    }).catch(() => null);
    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);
    const baseMint = getVerifiedSolPairBaseMint(pool, tracked?.base_mint, "claim fees");

    const positionData = await pool.getPosition(new PublicKey(position_address));
    const txs = await pool.claimSwapFee({
      owner: wallet.publicKey,
      position: positionData,
    });

    if (!txs || txs.length === 0) {
      return { success: false, error: "No fees to claim — transaction is empty" };
    }

    const txHashes = [];
    for (const tx of txs) {
      const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
      txHashes.push(txHash);
    }
    log("claim", `SUCCESS txs: ${txHashes.join(", ")}`);
    _positionsCacheAt = 0; // invalidate cache after claim
    recordClaim(position_address, beforeClaim?.unclaimed_fee_usd ?? 0);

    return { success: true, position: position_address, txs: txHashes, base_mint: baseMint };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

export async function getExistingPositionMints({ position_address }) {
  const wallet = getWallet();
  const poolAddress = await lookupPoolForPosition(normalizeMint(position_address), wallet.publicKey.toString());
  const pool = await getPool(poolAddress);
  return {
    pool: poolAddress.toString(),
    tokenXMint: pool.lbPair.tokenXMint.toString(),
    tokenYMint: pool.lbPair.tokenYMint.toString(),
  };
}

export async function addTokenLiquidityToExistingPosition({ position_address, token_mint, amount, slippageBps = 500 }) {
  const positionAddress = normalizeMint(position_address);
  if (_closingPositions.has(positionAddress) || getTrackedPosition(positionAddress)?.closed) {
    return { success: false, error: "Position is closing or already closed" };
  }
  const tokenMint = normalizeMint(token_mint);
  const numericAmount = Number(amount);
  if (!positionAddress || !tokenMint || !(numericAmount > 0)) {
    return { success: false, error: "Position, token mint, and positive amount are required" };
  }
  if (tokenMint === SOL_MINT) {
    return { success: false, error: "FLIPS only adds the non-SOL fee token" };
  }
  if (process.env.DRY_RUN === "true") {
    return { success: true, dry_run: true, would_add: { position: positionAddress, token_mint: tokenMint, amount: numericAmount, strategy: "curve" } };
  }

  const wallet = getWallet();
  const poolAddress = await lookupPoolForPosition(positionAddress, wallet.publicKey.toString());
  const pool = await getPool(poolAddress);
  const tokenXMint = pool.lbPair.tokenXMint.toString();
  const tokenYMint = pool.lbPair.tokenYMint.toString();
  const isTokenX = tokenMint === tokenXMint;
  const isTokenY = tokenMint === tokenYMint;
  if (!isTokenX && !isTokenY) throw new Error("Fee token is not part of the position pool");

  const positionData = await pool.getPosition(new PublicKey(positionAddress));
  const processed = positionData?.positionData;
  const minBinId = Number(processed?.lowerBinId);
  const maxBinId = Number(processed?.upperBinId);
  if (!Number.isInteger(minBinId) || !Number.isInteger(maxBinId) || maxBinId < minBinId) {
    throw new Error("Existing position range is unavailable");
  }

  const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(tokenMint));
  const decimals = Number(mintInfo.value?.data?.parsed?.info?.decimals ?? 9);
  const rawAmount = new BN(Math.floor(numericAmount * (10 ** decimals)));
  if (!rawAmount.gt(new BN(0))) return { success: false, error: "Fee amount is below token precision" };

  const { StrategyType } = await getDLMM();
  const tx = await pool.addLiquidityByStrategy({
    positionPubKey: new PublicKey(positionAddress),
    user: wallet.publicKey,
    totalXAmount: isTokenX ? rawAmount : new BN(0),
    totalYAmount: isTokenY ? rawAmount : new BN(0),
    strategy: {
      minBinId,
      maxBinId,
      strategyType: StrategyType.Curve,
      singleSidedX: isTokenX,
    },
    slippage: Math.max(0.1, Number(slippageBps) / 100),
  });
  const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
  _positionsCacheAt = 0;
  return {
    success: true,
    tx: txHash,
    txs: [txHash],
    position: positionAddress,
    token_mint: tokenMint,
    amount: numericAmount,
    range: { min: minBinId, max: maxBinId },
    strategy: "curve",
  };
}

// ─── Close Position ────────────────────────────────────────────
async function recordPerformanceFromSnapshot({ tracked, snapshot, positionAddress, poolAddress, poolName, baseMint, reason, pending = false, recordedAt }) {
  const deployedAt = tracked?.deployed_at || snapshot?.deployed_at || null;
  const deployedAtMs = deployedAt ? new Date(deployedAt).getTime() : Date.now();
  const minutesHeld = Math.max(0, Math.floor((Date.now() - deployedAtMs) / 60000));
  const feesUsd = ((snapshot?.collected_fees_true_usd || 0) + (snapshot?.unclaimed_fees_true_usd || 0)) ||
    tracked?.total_fees_claimed_usd || 0;
  const pnlUsd = snapshot?.pnl_true_usd ?? snapshot?.pnl_usd ?? 0;
  const finalValueUsd = snapshot?.total_value_true_usd ?? snapshot?.total_value_usd ?? 0;
  const initialValueUsd = tracked?.initial_value_usd > 0
    ? tracked.initial_value_usd
    : Math.max(0, finalValueUsd + feesUsd - pnlUsd);
  const minutesOor = totalMinutesOutOfRange(positionAddress);
  const snapshotUsesSol = !!config.management.solMode;
  const pnlSol = snapshotUsesSol ? Number(snapshot?.pnl_usd ?? 0) : null;
  const pnlSolPct = snapshotUsesSol ? Number(snapshot?.pnl_pct ?? 0) : null;
  const feesSol = snapshotUsesSol
    ? Number(snapshot?.collected_fees_usd || 0) + Number(snapshot?.unclaimed_fees_usd || 0)
    : null;
  const finalValueSol = snapshotUsesSol ? Number(snapshot?.total_value_usd ?? 0) : null;
  const initialValueSol = snapshotUsesSol
    ? Math.max(0, finalValueSol + feesSol - pnlSol)
    : null;

  return safelyRecordPerformance({
    position: positionAddress,
    recorded_at: recordedAt,
    pnl_pending: pending,
    pnl_estimated: true,
    pool: poolAddress?.toString?.() || poolAddress,
    pool_name: poolName,
    base_mint: baseMint || tracked?.base_mint || null,
    strategy: tracked?.strategy || null,
    bin_range: tracked?.bin_range || null,
    bin_step: tracked?.bin_step || null,
    volatility: tracked?.volatility ?? null,
    fee_tvl_ratio: tracked?.fee_tvl_ratio ?? null,
    organic_score: tracked?.organic_score ?? null,
    amount_sol: tracked?.amount_sol ?? null,
    deployed_at: deployedAt,
    initial_tvl: tracked?.initial_tvl ?? null,
    initial_mcap: tracked?.initial_mcap ?? null,
    initial_volume: tracked?.initial_volume ?? null,
    fees_earned_usd: feesUsd,
    fees_earned_sol: feesSol,
    final_value_usd: finalValueUsd,
    initial_value_usd: initialValueUsd,
    final_value_sol: finalValueSol,
    initial_value_sol: initialValueSol,
    pnl_sol: pnlSol,
    pnl_sol_pct: pnlSolPct,
    minutes_in_range: Math.max(0, minutesHeld - minutesOor),
    minutes_held: minutesHeld,
    max_range_depth_pct: tracked?.max_range_depth_pct ?? null,
    low_yield_deep_range_triggered: tracked?.low_yield_deep_range_triggered === true,
    low_yield_deep_range_yield_pct: tracked?.low_yield_deep_range_yield_pct ?? null,
    low_yield_deep_range_depth_pct: tracked?.low_yield_deep_range_depth_pct ?? null,
    range_policy: tracked?.range_policy ?? null,
    close_reason: reason,
  }, "snapshot close");
}

async function safelyRecordPerformance(data, context) {
  try {
    return await recordPerformance(data);
  } catch (error) {
    log("close_warn", `Failed to record ${context} performance: ${error.message}`);
    return null;
  }
}

function safelyAppendDecision(data, context) {
  try {
    appendDecision(data);
  } catch (error) {
    log("close_warn", `Failed to append ${context} decision: ${error.message}`);
  }
}

function safelyRecordClose(positionAddress, reason) {
  try {
    return recordClose(positionAddress, reason);
  } catch (error) {
    log("close_warn", `Close succeeded but local state recording failed: ${error.message}`);
    return false;
  }
}

async function getPositionAccountCloseStatus(positionAddress) {
  try {
    const { value: account, context } = await getConnection().getAccountInfoAndContext(
      new PublicKey(positionAddress),
      "confirmed",
    );
    return {
      known: true,
      closed: account == null,
      slot: context.slot,
      owner: account?.owner?.toString?.() || null,
    };
  } catch (error) {
    return { known: false, closed: false, error: error.message };
  }
}

async function verifyPositionAccountClosed(positionAddress, {
  attempts = 4,
  delayMs = 3000,
  label = "Close",
} = {}) {
  let lastStatus = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    lastStatus = await getPositionAccountCloseStatus(positionAddress);
    if (lastStatus.known && lastStatus.closed) {
      return { confirmed: true, attempts: attempt, slot: lastStatus.slot };
    }
    if (lastStatus.known) {
      log("close_warn", `${label}: position account still exists on-chain (attempt ${attempt}/${attempts})`);
    } else {
      log("close_warn", `${label}: position account verification failed (attempt ${attempt}/${attempts}): ${lastStatus.error}`);
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return {
    confirmed: false,
    account_exists: lastStatus?.known === true && lastStatus.closed === false,
    verification_error: lastStatus?.known ? null : lastStatus?.error || "RPC verification unavailable",
  };
}

export async function closePosition({ position_address, reason, skip_swap = false, emergency = false, expectedShares = null, snapshot = null }) {
  position_address = normalizeMint(position_address);
  if (_closingPositions.has(position_address)) {
    return {
      success: false,
      close_in_progress: true,
      position: position_address,
      error: "Position close is already in progress",
    };
  }

  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  }

  let tracked = getTrackedPosition(position_address);
  if (tracked?.closed) {
    const accountStatus = await getPositionAccountCloseStatus(position_address);
    if (accountStatus.known && accountStatus.closed) {
      const cachedSnapshot = _positionsCache?.positions?.find((position) => position.position === position_address) || null;
      const snapshotMetrics = buildCloseSnapshotMetrics(cachedSnapshot);
      const recoveredBaseMint = tracked.pool
        ? await getVerifiedBaseMintForPool(tracked.pool, tracked.base_mint).catch(() => null)
        : null;
      const displayName = await resolvePoolDisplayNameAsync({
        tracked,
        poolAddress: tracked.pool || null,
        positionAddress: position_address,
      });
      return {
        success: true,
        already_closed: true,
        position: position_address,
        pool: tracked.pool || null,
        pool_name: displayName,
        ...snapshotMetrics,
        close_meta: buildCloseNotificationMeta({
          tracked,
          snapshot: cachedSnapshot,
          positionAddress: position_address,
        }),
        base_mint: recoveredBaseMint,
        message: "Position is confirmed closed on-chain",
      };
    }
    if (!accountStatus.known) {
      return {
        success: false,
        retryable: true,
        position: position_address,
        error: `Position is marked closed locally, but on-chain status could not be verified: ${accountStatus.error}`,
      };
    }
    recordReopen(position_address, "position account still exists on-chain after an earlier unverified close");
    tracked = getTrackedPosition(position_address);
    log("close_warn", `Local false-close repaired for ${position_address}; retrying the on-chain close`);
  }
  _closingPositions.set(position_address, Date.now());
  let preCloseSnapshot = snapshot?.position === position_address ? snapshot
    : _positionsCache?.positions?.find((p) => p.position === position_address) ?? null;
  let directAutoSwap = null;

  try {
    log("close", `Closing position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const poolMeta = tracked?.pool_name || preCloseSnapshot?.pair ? null : await getPoolMetadata(poolAddress);
    if (!preCloseSnapshot && !skip_swap) {
      const beforeClose = await getMyPositions({ force: true, silent: true }).catch(() => null);
      preCloseSnapshot = beforeClose?.positions?.find((position) => position.position === position_address) || null;
    }
    const closeDisplayName = resolvePoolDisplayName({
      tracked,
      poolMeta,
      snapshot: preCloseSnapshot,
      poolAddress,
      positionAddress: position_address,
    });
    if (shouldUseLpAgentRelay() && !skip_swap) {
      let relaySubmitted = false;
      let relayBaseMint = null;
      try {
        const pool = await getPool(poolAddress);
        const nativeMint = config.tokens?.SOL || "So11111111111111111111111111111111111111112";
        const tokenXMint = pool.lbPair.tokenXMint.toString();
        const tokenYMint = pool.lbPair.tokenYMint.toString();
        const relayAllowedDebitMints = [
          tokenXMint,
          tokenYMint,
          nativeMint,
        ];
        const livePositions = await getMyPositions({ force: true, silent: true });
        const livePosition = livePositions?.positions?.find((position) => position.position === position_address);
        preCloseSnapshot = livePosition || preCloseSnapshot;
        relayBaseMint = getVerifiedSolPairBaseMint(
          pool,
          livePosition?.base_mint || tracked?.base_mint,
          "relay close",
        );
        const closeFromBinId = livePosition?.lower_bin ?? tracked?.bin_range?.min ?? -887272;
        const closeToBinId = livePosition?.upper_bin ?? tracked?.bin_range?.max ?? 887272;
        const closeOutput = "allToken1";

        // NOTE: /execution/zap-out/quotes endpoint has been removed by creator.
        // Order is now placed directly without a prior quote step.
        const order = await meridianJson("/execution/zap-out/order", {
          method: "POST",
          headers: getMeridianHeaders(),
          body: JSON.stringify({
            agentId: config.hiveMind.agentId || "agent-local",
            idempotencyKey: `close:${position_address}:10000`,
            positionId: position_address,
            owner: wallet.publicKey.toString(),
            bps: 10000,
            slippageBps: emergency
              ? 2500
              : Math.max(50, Math.min(2500, Number(config.management.closeSlippageBps ?? 500))),
            output: closeOutput,
            provider: "OKX",
            type: "meteora",
            fromBinId: closeFromBinId,
            toBinId: closeToBinId,
          }),
        });

        const closeUnsigned = order?.order?.transactions?.close || [];
        const swapUnsigned = order?.order?.transactions?.swap || [];
        if (closeUnsigned.length + swapUnsigned.length === 0) {
          throw new Error("LPAgent close order returned no transactions. Check the position, selected output, and relay order response.");
        }

        const closeSigned = signSerializedTransactions(closeUnsigned, wallet);
        const swapSigned = signSerializedTransactions(swapUnsigned, wallet);

        relaySubmitted = true;
        const submit = await meridianJson("/execution/zap-out/submit", {
          method: "POST",
          headers: getMeridianHeaders(),
          body: JSON.stringify({
            requestId: order.requestId,
            lastValidBlockHeight: order?.order?.lastValidBlockHeight,
            transactions: {
              close: closeSigned,
              swap: swapSigned,
            },
          }),
        });

      const claimTxHashes = [];
      const closeTxHashes = normalizeExecutionSignatures(submit);
      const txHashes = [...claimTxHashes, ...closeTxHashes];
      recordCloseSubmitted(position_address, {
        reason: reason || "agent decision",
        txs: txHashes,
        base_mint: relayBaseMint,
      });

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;

      const relayVerification = await verifyPositionAccountClosed(position_address, {
        attempts: 4,
        delayMs: 3000,
        label: "Relay close",
      });

      if (!relayVerification.confirmed) {
        // A submitted relay request is not proof that the position account closed.
        log("close_error", "Relay close was submitted but the position remains unconfirmed; local state stays open");
        if (relayBaseMint) {
          enqueueSwapRecovery({
            position: position_address,
            pool: poolAddress,
            pool_name: closeDisplayName,
            base_mint: relayBaseMint,
            reason: reason || "agent decision",
            error: relayVerification.verification_error || "Relay close account verification pending",
            delay_ms: 15_000,
          });
        }
        return {
          success: false,
          retryable: true,
          close_submitted: true,
          error: relayVerification.account_exists
            ? "Relay close was submitted, but the position account still exists on-chain. It will be retried."
            : `Relay close was submitted, but on-chain verification failed: ${relayVerification.verification_error}`,
          position: position_address,
          pool: poolAddress,
          close_txs: closeTxHashes,
          txs: txHashes,
          base_mint: relayBaseMint,
        };
      }

      safelyRecordClose(position_address, reason || "agent decision");
      _intentionallyClosedPositions.set(position_address, Date.now());

      if (tracked) {
        const deployedAt = new Date(tracked.deployed_at).getTime();
        const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);
        let minutesOOR = 0;
        if (tracked.out_of_range_since) {
          minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
        }

        let pnlUsd = 0;
        let pnlPct = 0;
        let pnlSol = 0;
        let pnlSolPct = 0;
        let finalValueUsd = 0;
        let initialUsd = 0;
        let feesUsd = tracked.total_fees_claimed_usd || 0;
        let finalValueSol = 0;
        let initialSol = 0;
        let feesSol = 0;
        let solMetricsAvailable = false;
        let closedPnlAccepted = false;
        try {
          const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
          for (let attempt = 0; attempt < 6; attempt++) {
            const res = await fetch(closedUrl);
            if (res.ok) {
              const data = await res.json();
              const posEntry = (data.positions || []).find((entry) => entry.positionAddress === position_address);
              if (posEntry) {
                const nextPnlPct = parseFloat(posEntry.pnlPctChange || 0);
                if (isClosedPnlSuspicious({
                  closedPnlPct: nextPnlPct,
                  snapshotPnlPct: preCloseSnapshot?.pnl_pct,
                  reason,
                })) {
                  log("close_warn", `Rejected unsettled relay PnL for ${position_address.slice(0, 8)} on attempt ${attempt + 1}/6: ${nextPnlPct.toFixed(2)}%`);
                } else {
                  pnlUsd = parseFloat(posEntry.pnlUsd || 0);
                  pnlPct = nextPnlPct;
                  pnlSol = parseFloat(posEntry.pnlSol || 0);
                  pnlSolPct = parseFloat(posEntry.pnlSolPctChange || 0);
                  finalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
                  initialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
                  feesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;
                  finalValueSol = parseFloat(posEntry.allTimeWithdrawals?.total?.sol || 0);
                  initialSol = parseFloat(posEntry.allTimeDeposits?.total?.sol || 0);
                  feesSol = parseFloat(posEntry.allTimeFees?.total?.sol || 0);
                  solMetricsAvailable = initialSol > 0 || finalValueSol > 0 || feesSol > 0;
                  closedPnlAccepted = true;
                  break;
                }
              }
            }
            if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 5000));
          }
        } catch (e) {
          log("close_warn", `Relay closed PnL fetch failed: ${e.message}`);
        }
        if (!closedPnlAccepted && preCloseSnapshot) {
          pnlUsd = preCloseSnapshot.pnl_true_usd ?? preCloseSnapshot.pnl_usd ?? 0;
          pnlPct = preCloseSnapshot.pnl_pct ?? 0;
          feesUsd =
            Number(preCloseSnapshot.collected_fees_true_usd || 0) +
            Number(preCloseSnapshot.unclaimed_fees_true_usd || 0);
          initialUsd = tracked.initial_value_usd || 0;
          finalValueUsd = initialUsd > 0
            ? Math.max(0, initialUsd + pnlUsd - feesUsd)
            : preCloseSnapshot.total_value_true_usd ?? preCloseSnapshot.total_value_usd ?? 0;
          if (config.management.solMode) {
            pnlSol = preCloseSnapshot.pnl_usd ?? 0;
            pnlSolPct = preCloseSnapshot.pnl_pct ?? 0;
            feesSol =
              Number(preCloseSnapshot.collected_fees_usd || 0) +
              Number(preCloseSnapshot.unclaimed_fees_usd || 0);
            finalValueSol = preCloseSnapshot.total_value_usd ?? 0;
            initialSol = Math.max(0, finalValueSol + feesSol - pnlSol);
            solMetricsAvailable = true;
          }
          log("close_warn", `Using pre-close snapshot for relay PnL because closed API data was unavailable or unsettled`);
        }

        const performanceRecord = await safelyRecordPerformance({
          position: position_address,
          pool: poolAddress,
          pool_name: closeDisplayName,
          base_mint: relayBaseMint,
          strategy: tracked.strategy,
          bin_range: tracked.bin_range,
          bin_step: tracked.bin_step || null,
          volatility: tracked.volatility || null,
          fee_tvl_ratio: tracked.fee_tvl_ratio || null,
          organic_score: tracked.organic_score || null,
          amount_sol: tracked.amount_sol,
          deployed_at: tracked.deployed_at,
          initial_tvl: tracked?.initial_tvl ?? null,
          initial_mcap: tracked?.initial_mcap ?? null,
          initial_volume: tracked?.initial_volume ?? null,
          fees_earned_usd: feesUsd,
          fees_earned_sol: solMetricsAvailable ? feesSol : null,
          final_value_usd: finalValueUsd,
          initial_value_usd: initialUsd,
          final_value_sol: solMetricsAvailable ? finalValueSol : null,
          initial_value_sol: solMetricsAvailable ? initialSol : null,
          pnl_sol: solMetricsAvailable ? pnlSol : null,
          pnl_sol_pct: solMetricsAvailable ? pnlSolPct : null,
          minutes_in_range: Math.max(0, minutesHeld - totalMinutesOutOfRange(position_address)),
          minutes_held: minutesHeld,
          max_range_depth_pct: tracked?.max_range_depth_pct ?? null,
          low_yield_deep_range_triggered: tracked?.low_yield_deep_range_triggered === true,
          low_yield_deep_range_yield_pct: tracked?.low_yield_deep_range_yield_pct ?? null,
          low_yield_deep_range_depth_pct: tracked?.low_yield_deep_range_depth_pct ?? null,
          range_policy: tracked?.range_policy ?? null,
          close_reason: reason || "agent decision",
        }, "relay close");

        safelyAppendDecision({
          type: "close",
          actor: "MANAGER",
          pool: poolAddress,
          pool_name: closeDisplayName,
          position: position_address,
          summary: `Relay closed at ${(config.management.solMode ? pnlSolPct : pnlPct).toFixed(2)}% ${config.management.solMode ? "SOL" : "USD"} mode`,
          reason: reason || "agent decision",
          risks: [
            minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
            tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
          ].filter(Boolean),
          metrics: {
            pnl_usd: pnlUsd,
            pnl_pct: pnlPct,
            pnl_sol: pnlSol,
            pnl_sol_pct: pnlSolPct,
            fees_usd: feesUsd,
            minutes_held: minutesHeld,
          },
        }, "relay close");

        return {
          success: true,
          relay: true,
          request_id: order.requestId,
          position: position_address,
          pool: poolAddress,
          pool_name: closeDisplayName,
          claim_txs: claimTxHashes,
          close_txs: closeTxHashes,
          txs: txHashes,
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          pnl_sol: pnlSol,
          pnl_sol_pct: pnlSolPct,
          pnl_display_value: config.management.solMode ? pnlSol : pnlUsd,
          pnl_display_pct: config.management.solMode ? pnlSolPct : pnlPct,
          pnl_display_unit: config.management.solMode ? "SOL" : "USD",
          close_meta: buildCloseNotificationMeta({
            tracked,
            snapshot: preCloseSnapshot,
            positionAddress: position_address,
            minutesHeld,
          }),
          cooldown_summary: performanceRecord?.cooldown_summary || [],
          performance_event: performanceRecord?.performance_event || null,
          base_mint: relayBaseMint,
        };
      }

      safelyAppendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: closeDisplayName,
        position: position_address,
        summary: "Relay closed position",
        reason: reason || "agent decision",
        metrics: {},
      }, "relay close");

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: position_address,
        pool: poolAddress,
        pool_name: closeDisplayName,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        close_meta: buildCloseNotificationMeta({
          tracked,
          snapshot: preCloseSnapshot,
          positionAddress: position_address,
        }),
        base_mint: relayBaseMint,
      };
      } catch (relayError) {
        log("close_warn", `Relay close failed${relaySubmitted ? " after submit" : ""}: ${relayError.message} — falling back to direct SDK close`);
        if (relaySubmitted) {
          const submittedStatus = await getPositionAccountCloseStatus(position_address);
          if (submittedStatus.known && submittedStatus.closed) {
            safelyRecordClose(position_address, reason || "agent decision");
            _intentionallyClosedPositions.set(position_address, Date.now());
            const snapshotMetrics = buildCloseSnapshotMetrics(preCloseSnapshot);
            const deployedAt = tracked?.deployed_at ? new Date(tracked.deployed_at).getTime() : null;
            const minutesHeld = deployedAt ? Math.max(0, Math.floor((Date.now() - deployedAt) / 60000)) : null;
            const performanceRecord = await recordPerformanceFromSnapshot({
              tracked,
              snapshot: preCloseSnapshot,
              positionAddress: position_address,
              poolAddress,
              poolName: closeDisplayName,
              baseMint: relayBaseMint,
              reason: reason || "agent decision",
            });
            return {
              success: true,
              position: position_address,
              pool: poolAddress,
              pool_name: closeDisplayName,
              ...snapshotMetrics,
              close_meta: buildCloseNotificationMeta({
                tracked,
                snapshot: preCloseSnapshot,
                positionAddress: position_address,
                minutesHeld,
              }),
              cooldown_summary: performanceRecord?.cooldown_summary || [],
              performance_event: performanceRecord?.performance_event || null,
              base_mint: relayBaseMint,
              warning: `Relay post-processing failed after the position was confirmed closed: ${relayError.message}`,
            };
          }
          return {
            success: false,
            retryable: true,
            close_submitted: true,
            error: submittedStatus.known
              ? `Relay close submit returned, but the position account still exists on-chain: ${relayError.message}`
              : `Relay close submit returned, but verification is unavailable: ${relayError.message}`,
            position: position_address,
            pool: poolAddress,
            base_mint: relayBaseMint,
          };
        }
        // Fall through to direct SDK close path below
      }
    }

    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);
    const directBaseMint = getVerifiedSolPairBaseMint(pool, tracked?.base_mint, "direct close");

    const positionPubKey = new PublicKey(position_address);
    const [target, beforeBalance] = await Promise.all([
      pool.getPosition(positionPubKey),
      skip_swap && directBaseMint ? getExitTokenBalance(directBaseMint).catch(error => {
        log("close_warn", `Pre-close balance unavailable: ${error.message}`);
        return null;
      }) : null,
    ]);
    const processed = target?.positionData;
    if (target?.publicKey?.toString() !== position_address || processed?.owner?.toString() !== wallet.publicKey.toString()) {
      throw new Error("Position address or owner mismatch");
    }
    const shares = positionShares(processed.positionBinData);
    if (expectedShares && shares !== expectedShares) {
      _positionsCacheAt = 0;
      log("pnl_sync", `${position_address.slice(0, 8)}: liquidity changed or unavailable before close`);
      return { success: false, pnl_deferred: true, reason: "Memeriksa ulang likuiditas posisi" };
    }
    if (shares == null) throw new Error("Cannot verify position liquidity");
    const pending = [processed.feeX, processed.feeY, processed.rewardOne, processed.rewardTwo];
    const hasPending = pending.some(amount => amount != null && !new BN(amount.toString()).isZero());
    const claimAndClose = shares !== "0" || hasPending;
    const tokenIsX = directBaseMint === pool.lbPair.tokenXMint.toString();
    const expectsToken = !!directBaseMint && (
      Number(tokenIsX ? processed.totalXAmount : processed.totalYAmount) > 0 ||
      Number(tokenIsX ? processed.feeX : processed.feeY) > 0
    );
    let closeTx;
    if (claimAndClose) {
      // SDK 1.9.4 includes fee/reward-only bins in the full removal range.
      // It appends claimFee2, claimReward2 and closePositionIfEmpty per chunk.
      log("close", shares !== "0" ? "Removing liquidity, claiming fees and closing" : "Claiming remaining fees/rewards and closing");
      closeTx = await pool.removeLiquidity({
        user: wallet.publicKey,
        position: positionPubKey,
        fromBinId: processed.lowerBinId,
        toBinId: processed.upperBinId,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });
    } else {
      // removeLiquidity requires at least one bin with shares, fees or rewards.
      if (pending.some(value => value == null)) throw new Error("Cannot verify pending fees and rewards");
      closeTx = await pool.closePosition({ owner: wallet.publicKey, position: { publicKey: positionPubKey } });
    }
    const transactions = Array.isArray(closeTx) ? closeTx : [closeTx];
    if (!transactions.length || !transactions.every(Boolean)) throw new Error("SDK returned no close transaction");
    const closeTxHashes = [];
    for (const tx of transactions) {
      closeTxHashes.push(await sendAndConfirmTransaction(getConnection(), tx, [wallet], { commitment: "confirmed" }));
    }
    const txHashes = closeTxHashes;
    const claimTxHashes = [];
    log("close", `Close transactions confirmed: ${txHashes.join(", ")}`);
    try {
      recordCloseSubmitted(position_address, {
        reason: reason || "manager close", txs: txHashes, base_mint: directBaseMint,
      });
    } catch (error) {
      log("close_warn", `Could not persist submission, continuing on-chain verification: ${error.message}`);
    }

    // Verify immediately. Only retry when the RPC has not observed the close.
    _positionsCacheAt = 0;

    const directVerification = await verifyPositionAccountClosed(position_address, {
      attempts: 4,
      delayMs: 3000,
      label: "Direct close",
    });

    if (!directVerification.confirmed) {
      log("close_error", "Direct close transactions returned but the position remains unconfirmed; local state stays open");
      return {
        success: false,
        retryable: true,
        close_submitted: true,
        error: directVerification.account_exists
          ? "Akun posisi masih terdeteksi setelah 4 pemeriksaan. Swap belum dijalankan. Cek kembali posisi."
          : `Close belum terverifikasi. Swap belum dijalankan. Cek kembali posisi. RPC: ${directVerification.verification_error}`,
        position: position_address,
        pool: poolAddress,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        base_mint: directBaseMint,
        auto_swap: directAutoSwap,
      };
    }

    safelyRecordClose(position_address, reason || "manager close");

    if (!skip_swap && directBaseMint) {
      try {
        directAutoSwap = await swapWalletTokenToSolWithRetry({ inputMint: directBaseMint, attempts: 4 });
      } catch (error) {
        log("close_warn", `Auto-swap failed: ${error.message}`);
      }
    }

    // Mark as intentionally closed — bypasses ghost-close protection for 5 min
    _intentionallyClosedPositions.set(position_address, Date.now());
    // Snapshot the position BEFORE removing it from cache — needed for PnL fallback below
    const _preCloseSnapshot = preCloseSnapshot;
    // Remove closed position from in-memory cache immediately so next cycle sees correct state
    if (_positionsCache?.positions) {
      _positionsCache = {
        ..._positionsCache,
        positions: _positionsCache.positions.filter(p => p.position !== position_address),
        total_positions: Math.max(0, (_positionsCache.total_positions ?? 1) - 1),
      };
    }

    // Keep the close timestamp even if the indexer settles after midnight.
    if (tracked) {
      const deployedAt = new Date(tracked.deployed_at).getTime();
      const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);

      let minutesOOR = 0;
      if (tracked.out_of_range_since) {
        minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
      }

      const confirmedAt = new Date().toISOString();
      const settle = async () => {
        // Keep a durable estimate while the authoritative PnL is still indexing.
        // Finalization replaces this same entry rather than counting it twice.
        if (_preCloseSnapshot) {
          await recordPerformanceFromSnapshot({
            tracked, snapshot: _preCloseSnapshot, positionAddress: position_address,
            poolAddress, poolName: closeDisplayName, baseMint: directBaseMint,
            reason, pending: true, recordedAt: confirmedAt,
          });
        }
        // Fetch closed PnL from API — authoritative source after withdrawal settles
        let pnlUsd = 0;
        let pnlPct = 0;
        let pnlSol = 0;
        let pnlSolPct = 0;
        let finalValueUsd = 0;
        let initialUsd = 0;
        let feesUsd = tracked.total_fees_claimed_usd || 0;
        let finalValueSol = 0;
        let initialSol = 0;
        let feesSol = 0;
        let solMetricsAvailable = false;
        try {
          const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
          for (let attempt = 0; attempt < 6; attempt++) {
            const res = await fetch(closedUrl, { signal: AbortSignal.timeout(5_000) });
            if (res.ok) {
              const data = await res.json();
              const posEntry = (data.positions || []).find(p => p.positionAddress === position_address);
              const withdrawn = posEntry?.allTimeWithdrawals?.total;
              const settled = shares === "0" || Number(withdrawn?.sol) > 0 || Number(withdrawn?.usd) > 0;
              if (settled && posEntry?.pnlPctChange != null && (!config.management.solMode || posEntry.pnlSol != null)) {
                const nextPnlUsd = parseFloat(posEntry.pnlUsd || 0);
                const nextPnlPct = parseFloat(posEntry.pnlPctChange || 0);
                const nextPnlSol = parseFloat(posEntry.pnlSol || 0);
                const nextPnlSolPct = parseFloat(posEntry.pnlSolPctChange || 0);
                const nextFinalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
                const nextInitialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
                const nextFeesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;
                const nextFinalValueSol = parseFloat(posEntry.allTimeWithdrawals?.total?.sol || 0);
                const nextInitialSol = parseFloat(posEntry.allTimeDeposits?.total?.sol || 0);
                const nextFeesSol = parseFloat(posEntry.allTimeFees?.total?.sol || 0);

                if (isClosedPnlSuspicious({
                  closedPnlPct: nextPnlPct,
                  snapshotPnlPct: _preCloseSnapshot?.pnl_pct,
                  reason: reason || tracked?.close_reason,
                })) {
                  log("close_warn", `Rejected unsettled closed PnL for ${position_address.slice(0, 8)} on attempt ${attempt + 1}/6: ${nextPnlPct.toFixed(2)}%`);
                } else {
                  pnlUsd        = nextPnlUsd;
                  pnlPct        = nextPnlPct;
                  pnlSol        = nextPnlSol;
                  pnlSolPct     = nextPnlSolPct;
                  finalValueUsd = nextFinalValueUsd;
                  initialUsd    = nextInitialUsd;
                  feesUsd       = nextFeesUsd;
                  finalValueSol = nextFinalValueSol;
                  initialSol    = nextInitialSol;
                  feesSol       = nextFeesSol;
                  solMetricsAvailable = true;
                  log("close", `Closed PnL from API: pnl=${pnlUsd.toFixed(2)} USD (${pnlPct.toFixed(2)}%), withdrawn=${finalValueUsd.toFixed(2)}, deposited=${initialUsd.toFixed(2)}`);
                  break;
                }
              } else {
                log("close_warn", `Position not found in status=closed response (attempt ${attempt + 1}/6) — may still be settling`);
              }
            }
            if (attempt < 5) await new Promise((r) => setTimeout(r, 5000));
          }
        } catch (e) {
          log("close_warn", `Closed PnL fetch failed: ${e.message}`);
        }
        // Fallback to pre-close snapshot if closed API had no data
        const estimated = !solMetricsAvailable;
        if (estimated) {
          const cachedPos = _preCloseSnapshot;
          if (cachedPos) {
            pnlUsd        = cachedPos.pnl_true_usd ?? cachedPos.pnl_usd ?? 0;
            pnlPct        = cachedPos.pnl_pct   ?? 0;
            if (config.management.solMode) {
              pnlSol = cachedPos.pnl_usd ?? 0;
              pnlSolPct = cachedPos.pnl_pct ?? 0;
              feesSol = (cachedPos.collected_fees_usd || 0) + (cachedPos.unclaimed_fees_usd || 0);
              finalValueSol = cachedPos.total_value_usd ?? 0;
              initialSol = Math.max(0, finalValueSol + feesSol - pnlSol);
              solMetricsAvailable = true;
            }
            feesUsd       = (cachedPos.collected_fees_true_usd || 0) + (cachedPos.unclaimed_fees_true_usd || 0);
            initialUsd    = tracked.initial_value_usd || 0;
            if (initialUsd > 0) {
              // Keep fallback internally consistent using USD-only cached metrics.
              finalValueUsd = Math.max(0, initialUsd + pnlUsd - feesUsd);
              pnlPct = (pnlUsd / initialUsd) * 100;
            } else {
              finalValueUsd = cachedPos.total_value_true_usd ?? cachedPos.total_value_usd ?? 0;
              initialUsd = Math.max(0, finalValueUsd + feesUsd - pnlUsd);
            }
            log("close_warn", `Using pre-close snapshot for PnL fallback because closed API has not settled yet`);
          }
        }

        const performanceRecord = await safelyRecordPerformance({
          position: position_address,
          recorded_at: confirmedAt,
          pnl_pending: false,
          pnl_estimated: estimated,
          pool: poolAddress,
          pool_name: closeDisplayName,
          base_mint: directBaseMint,
          strategy: tracked.strategy,
          bin_range: tracked.bin_range,
          bin_step: tracked.bin_step || null,
          volatility: tracked.volatility || null,
          fee_tvl_ratio: tracked.fee_tvl_ratio || null,
          organic_score: tracked.organic_score || null,
          amount_sol: tracked.amount_sol,
          deployed_at: tracked.deployed_at,
          initial_tvl: tracked?.initial_tvl ?? null,
          initial_mcap: tracked?.initial_mcap ?? null,
          initial_volume: tracked?.initial_volume ?? null,
          fees_earned_usd: feesUsd,
          fees_earned_sol: solMetricsAvailable ? feesSol : null,
          final_value_usd: finalValueUsd,
          initial_value_usd: initialUsd,
          final_value_sol: solMetricsAvailable ? finalValueSol : null,
          initial_value_sol: solMetricsAvailable ? initialSol : null,
          pnl_sol: solMetricsAvailable ? pnlSol : null,
          pnl_sol_pct: solMetricsAvailable ? pnlSolPct : null,
          minutes_in_range: Math.max(0, minutesHeld - totalMinutesOutOfRange(position_address)),
          minutes_held: minutesHeld,
          max_range_depth_pct: tracked?.max_range_depth_pct ?? null,
          low_yield_deep_range_triggered: tracked?.low_yield_deep_range_triggered === true,
          low_yield_deep_range_yield_pct: tracked?.low_yield_deep_range_yield_pct ?? null,
          low_yield_deep_range_depth_pct: tracked?.low_yield_deep_range_depth_pct ?? null,
          range_policy: tracked?.range_policy ?? null,
          close_reason: reason || "manager close",
        }, "direct close");

        safelyAppendDecision({
          type: "close",
          actor: "MANAGER",
          pool: poolAddress,
          pool_name: closeDisplayName,
          position: position_address,
          summary: `Closed at ${pnlPct.toFixed(2)}%`,
          reason: reason || "agent decision",
          risks: [
            minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
            tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
          ].filter(Boolean),
          metrics: {
            pnl_usd: pnlUsd,
            pnl_pct: pnlPct,
            fees_usd: feesUsd,
            minutes_held: minutesHeld,
          },
        }, "direct close");

        return {
          success: true,
          position: position_address,
          pool: poolAddress,
          pool_name: closeDisplayName,
          claim_txs: claimTxHashes,
          close_txs: closeTxHashes,
          txs: txHashes,
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          pnl_sol: pnlSol,
          pnl_sol_pct: pnlSolPct,
          pnl_estimated: estimated,
          pnl_display_value: config.management.solMode ? pnlSol : pnlUsd,
          pnl_display_pct: config.management.solMode ? pnlSolPct : pnlPct,
          pnl_display_unit: config.management.solMode ? "SOL" : "USD",
          close_meta: buildCloseNotificationMeta({
            tracked,
            snapshot: _preCloseSnapshot,
            positionAddress: position_address,
            minutesHeld,
          }),
          cooldown_summary: performanceRecord?.cooldown_summary || [],
          performance_event: performanceRecord?.performance_event || null,
          base_mint: directBaseMint,
          auto_swap: directAutoSwap,
        };
      };
      if (!skip_swap) return await settle();
      const settlement = settle().catch(error => {
        log("close_warn", `PnL finalization failed: ${error.message}`);
        return { ...buildCloseSnapshotMetrics(_preCloseSnapshot), pnl_estimated: true };
      });
      return {
        success: true, position: position_address, pool: poolAddress, pool_name: closeDisplayName,
        claim_txs: [], close_txs: closeTxHashes, txs: txHashes, base_mint: directBaseMint,
        before_raw: beforeBalance?.raw ?? null, close_slot: directVerification.slot,
        claim_and_close: claimAndClose, expects_token: expectsToken,
        settlement,
      };
    }

    safelyAppendDecision({
      type: "close",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: closeDisplayName,
      position: position_address,
      summary: "Closed position",
      reason: reason || "agent decision",
      metrics: {},
    }, "direct close");

    return {
      success: true,
      position: position_address,
      pool: poolAddress,
      pool_name: closeDisplayName,
      claim_txs: claimTxHashes,
      close_txs: closeTxHashes,
      txs: txHashes,
      before_raw: beforeBalance?.raw ?? null,
      close_slot: directVerification.slot,
      claim_and_close: claimAndClose,
      expects_token: expectsToken,
      close_meta: buildCloseNotificationMeta({
        tracked,
        snapshot: preCloseSnapshot,
        positionAddress: position_address,
      }),
      base_mint: directBaseMint,
      auto_swap: directAutoSwap,
    };
  } catch (error) {
    // ─── AccountOwnedByWrongProgram (0xbbf / error 3007) ─────────────────
    // This means the position account no longer belongs to the DLMM program
    // — i.e. the position was already closed on-chain (manually or race condition).
    // Treat as a successful close so the bot doesn't retry indefinitely.
    const isAlreadyClosed =
      error.message === `Position account ${position_address} not found` ||
      error.message?.includes("AccountOwnedByWrongProgram") ||
      error.message?.includes("0xbbf") ||
      error.message?.includes("custom program error: 0xbbf") ||
      String(error.logs || "").includes("AccountOwnedByWrongProgram");

    if (isAlreadyClosed && (await getPositionAccountCloseStatus(position_address)).closed) {
      log("close_warn", `Position ${position_address} already closed on-chain (AccountOwnedByWrongProgram) — marking as closed`);
      try { recordClose(position_address, reason || "already closed on-chain"); } catch (_) {}
      _intentionallyClosedPositions.set(position_address, Date.now());
      // Invalidate positions cache so the next cycle fetches fresh data
      _positionsCacheAt = 0;

      // Recover PnL from in-memory cache or tracked state so Telegram shows real numbers
      let recoveredPnlPct = null;
      let recoveredPnlUsd = null;
      let recoveredPoolName = null;
      let recoveredBaseMint = null;
      try {
        // Try positions cache first (most accurate — live data)
        const cachedPos = _positionsCache?.positions?.find(p => p.position === position_address);
        if (cachedPos) {
          recoveredPnlPct = cachedPos.pnl_pct ?? cachedPos.pnlPct ?? null;
          recoveredPnlUsd = cachedPos.pnl_usd ?? cachedPos.pnlUsd ?? null;
          recoveredPoolName = cleanDisplayPair(cachedPos.pool_name ?? cachedPos.name ?? cachedPos.pair) ?? null;
        }
        // Also try tracked state for pool_name/pool (base_mint isn't stored there but pool is)
        if (tracked) {
          recoveredPoolName = recoveredPoolName || cleanDisplayPair(tracked.pool_name) || null;
          // base_mint not stored in state.js — executor will look it up from wallet balances
        }
        if (recoveredPnlPct != null) {
          log("close_warn", `Recovered PnL from cache: ${recoveredPnlPct?.toFixed(2)}% ($${recoveredPnlUsd?.toFixed(2) ?? "?"}) for ${recoveredPoolName || position_address.slice(0, 8)}`);
        }
      } catch (_) {}

      // If base_mint not recovered from cache, derive it from the tracked pool on-chain.
      if (!recoveredBaseMint && tracked?.pool) {
        try {
          recoveredBaseMint = await getVerifiedBaseMintForPool(tracked.pool, tracked?.base_mint);
        } catch (_) {}
      }
      recoveredPoolName = recoveredPoolName || await resolvePoolDisplayNameAsync({
        tracked,
        snapshot: preCloseSnapshot,
        poolAddress: tracked?.pool || null,
        positionAddress: position_address,
      });

      if (tracked?.pool) {
        const deployedAt = tracked.deployed_at ? new Date(tracked.deployed_at).getTime() : null;
        const minutesHeld = deployedAt ? Math.floor((Date.now() - deployedAt) / 60000) : null;
        try {
          const performanceRecord = await recordPerformanceFromSnapshot({
            tracked,
            snapshot: preCloseSnapshot,
            positionAddress: position_address,
            poolAddress: tracked.pool,
            poolName: recoveredPoolName,
            baseMint: recoveredBaseMint || tracked.base_mint || null,
            reason: reason || "already_closed_on_chain",
          });
          if (performanceRecord?.cooldown_summary) {
            tracked._last_cooldown_summary = performanceRecord.cooldown_summary;
          }
          if (performanceRecord?.performance_event) {
            tracked._last_performance_event = performanceRecord.performance_event;
          }
        } catch (err) {
          log("close_warn", `Failed to record already-closed performance: ${err.message}`);
        }
      }

      return {
        success: true,
        already_closed: true,
        position: position_address,
        pool: tracked?.pool || null,
        pool_name: recoveredPoolName,
        ...buildCloseSnapshotMetrics(preCloseSnapshot),
        close_meta: buildCloseNotificationMeta({
          tracked,
          snapshot: preCloseSnapshot,
          positionAddress: position_address,
        }),
        base_mint: recoveredBaseMint || null,
        cooldown_summary: tracked?._last_cooldown_summary || [],
        performance_event: tracked?._last_performance_event || null,
        pnl_pct: recoveredPnlPct,
        pnl_usd: recoveredPnlUsd,
        message: "Position was already closed on-chain (stale tracking data cleared)",
      };
    }

    log("close_error", error.message);
    return { success: false, error: error.message };
  } finally {
    _closingPositions.delete(position_address);
  }
}

// ─── Helpers ──────────────────────────────────────────────────
async function lookupPoolForPosition(position_address, walletAddress) {
  // Check state registry first (fast path)
  const tracked = getTrackedPosition(position_address);
  if (tracked?.pool) return tracked.pool;

  // Check in-memory positions cache
  const cached = _positionsCache?.positions?.find((p) => p.position === position_address);
  if (cached?.pool) return cached.pool;

  // SDK scan (last resort)
  const { DLMM } = await getDLMM();
  const allPositions = await DLMM.getAllLbPairPositionsByUser(
    getConnection(),
    new PublicKey(walletAddress)
  );

  const entries = allPositions instanceof Map ? allPositions.entries() : Object.entries(allPositions);
  for (const [lbPairKey, positionData] of entries) {
    for (const pos of positionData.lbPairPositionsData || []) {
      if (pos.publicKey.toString() === position_address) return lbPairKey.toString();
    }
  }

  throw new Error(`Position ${position_address} not found in open positions`);
}
