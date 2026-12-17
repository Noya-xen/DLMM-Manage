import {
  Connection,
  PublicKey,
  LAMPORTS_PER_SOL,
  VersionedTransaction,
  Keypair,
} from "@solana/web3.js";
import bs58 from "bs58";
import { log } from "../logger.js";
import { config } from "../config.js";

let _connection = null;
let _connectionUrl = null;
let _wallet = null;
let _walletBalanceCache = null;
let _walletBalanceCacheAt = 0;
const WALLET_BALANCE_CACHE_MS = 10_000;

function getConnection() {
  const rpcUrl = process.env.RPC_URL;
  if (!rpcUrl || !/^https?:\/\//i.test(rpcUrl)) {
    throw new Error("RPC_URL must be a valid HTTP(S) URL");
  }
  if (!_connection || _connectionUrl !== rpcUrl) {
    _connection = new Connection(rpcUrl, "confirmed");
    _connectionUrl = rpcUrl;
  }
  return _connection;
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) throw new Error("WALLET_PRIVATE_KEY not set");
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
  }
  return _wallet;
}

const JUPITER_PRICE_API = "https://api.jup.ag/price/v3";
const JUPITER_SWAP_V2_API = "https://api.jup.ag/swap/v2";
const DEFAULT_JUPITER_API_KEY = "b15d42e9-e0e4-4f90-a424-ae41ceeaa382";

function getJupiterApiKey() {
  return config.jupiter.apiKey || process.env.JUPITER_API_KEY || DEFAULT_JUPITER_API_KEY;
}

/**
 * Get current wallet balances: SOL, USDC, and all SPL tokens using Helius Wallet API.
 * Returns USD-denominated values provided by Helius.
 */
async function getRpcWalletFallback({
  walletAddress,
  walletApiError,
  rpcGetBalance = null,
}) {
  try {
    const lamports = rpcGetBalance
      ? await rpcGetBalance(walletAddress)
      : await getConnection().getBalance(new PublicKey(walletAddress), "confirmed");
    const sol = Number(lamports) / LAMPORTS_PER_SOL;
    if (!Number.isFinite(sol) || sol < 0) {
      throw new Error(`RPC returned invalid SOL balance: ${lamports}`);
    }
    log("wallet_warn", `Wallet API unavailable; using RPC SOL balance (${walletApiError})`);
    return {
      wallet: walletAddress,
      sol: Math.round(sol * 1e6) / 1e6,
      sol_price: 0,
      sol_usd: 0,
      usdc: 0,
      tokens: [],
      total_usd: 0,
      partial: true,
      source: "rpc_fallback",
      warning: walletApiError,
    };
  } catch (rpcError) {
    const message = `${walletApiError}; RPC fallback failed: ${rpcError.message}`;
    log("wallet_error", message);
    return {
      wallet: walletAddress,
      sol: null,
      sol_price: 0,
      sol_usd: 0,
      usdc: 0,
      tokens: [],
      total_usd: 0,
      error: message,
      source: "unavailable",
    };
  }
}

export async function getWalletBalances({
  force = false,
  fetchImpl = globalThis.fetch,
  rpcGetBalance = null,
  walletAddress: walletAddressOverride = null,
} = {}) {
  if (
    !force &&
    !rpcGetBalance &&
    _walletBalanceCache &&
    Date.now() - _walletBalanceCacheAt < WALLET_BALANCE_CACHE_MS
  ) {
    return _walletBalanceCache;
  }

  let walletAddress;
  try {
    walletAddress = walletAddressOverride || getWallet().publicKey.toString();
    new PublicKey(walletAddress);
  } catch {
    return { wallet: null, sol: null, sol_price: 0, sol_usd: 0, usdc: 0, tokens: [], total_usd: 0, error: "Wallet not configured" };
  }

  const HELIUS_KEY = process.env.HELIUS_API_KEY;
  if (!HELIUS_KEY) {
    return getRpcWalletFallback({
      walletAddress,
      walletApiError: "HELIUS_API_KEY is not configured",
      rpcGetBalance,
    });
  }

  try {
    const url = `https://api.helius.xyz/v1/wallet/${walletAddress}/balances?api-key=${HELIUS_KEY}`;
    const res = await fetchImpl(url);
    
    if (!res.ok) {
      throw new Error(`Helius API error: ${res.status} ${res.statusText}`);
    }

    const data = await res.json();
    const balances = data.balances || [];

    // ─── Find SOL and USDC ────────────────────────────────────
    const solEntry = balances.find(b => b.mint === config.tokens.SOL || b.symbol === "SOL");
    const usdcEntry = balances.find(b => b.mint === config.tokens.USDC || b.symbol === "USDC");

    const solBalance = solEntry?.balance || 0;
    const solPrice = solEntry?.pricePerToken || 0;
    const solUsd = solEntry?.usdValue || 0;
    const usdcBalance = usdcEntry?.balance || 0;

    // ─── Map all tokens ───────────────────────────────────────
    const enrichedTokens = balances.map(b => ({
      mint: b.mint,
      symbol: b.symbol || b.mint.slice(0, 8),
      balance: b.balance,
      usd: Number.isFinite(Number(b.usdValue)) ? Math.round(Number(b.usdValue) * 100) / 100 : null,
    }));

    const result = {
      wallet: walletAddress,
      sol: Math.round(solBalance * 1e6) / 1e6,
      sol_price: Math.round(solPrice * 100) / 100,
      sol_usd: Math.round(solUsd * 100) / 100,
      usdc: Math.round(usdcBalance * 100) / 100,
      tokens: enrichedTokens,
      total_usd: Math.round((data.totalUsdValue || 0) * 100) / 100,
      source: "helius_wallet_api",
    };
    if (!rpcGetBalance) {
      _walletBalanceCache = result;
      _walletBalanceCacheAt = Date.now();
    }
    return result;
  } catch (error) {
    const fallback = await getRpcWalletFallback({
      walletAddress,
      walletApiError: error.message,
      rpcGetBalance,
    });
    if (!fallback.error && !rpcGetBalance) {
      _walletBalanceCache = fallback;
      _walletBalanceCacheAt = Date.now();
    }
    return fallback;
  }
}

/**
 * Swap tokens via Jupiter Swap API V2 (order → sign → execute).
 */
const SOL_MINT = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

// Normalize any SOL-like address to the correct wrapped SOL mint
export function normalizeMint(mint) {
  if (!mint) return mint;
  const SOL_MINT = "So11111111111111111111111111111111111111112";
  if (
    mint === "SOL" || 
    mint === "native" || 
    /^So1+$/.test(mint) || 
    (mint.length >= 32 && mint.length <= 44 && mint.startsWith("So1") && mint !== SOL_MINT)
  ) {
    return SOL_MINT;
  }
  return mint;
}

export async function getOnChainTokenBalance(mint) {
  const normalizedMint = normalizeMint(mint);
  if (!normalizedMint || normalizedMint === SOL_MINT) return 0;

  const wallet = getWallet();
  const connection = getConnection();
  const results = await Promise.allSettled([
    connection.getParsedTokenAccountsByOwner(wallet.publicKey, { programId: TOKEN_PROGRAM_ID }),
    connection.getParsedTokenAccountsByOwner(wallet.publicKey, { programId: TOKEN_2022_PROGRAM_ID }),
  ]);

  let balance = 0;
  let successfulQueries = 0;
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    successfulQueries++;
    for (const { account } of result.value.value) {
      const info = account?.data?.parsed?.info;
      if (info?.mint !== normalizedMint) continue;
      const uiAmount = Number(info?.tokenAmount?.uiAmountString ?? info?.tokenAmount?.uiAmount ?? 0);
      if (Number.isFinite(uiAmount) && uiAmount > 0) balance += uiAmount;
    }
  }
  if (successfulQueries === 0) {
    throw new Error("Could not query SPL Token or Token-2022 balances from RPC");
  }
  return balance;
}

async function getWalletTokenUsdValue(mint) {
  const normalizedMint = normalizeMint(mint);
  if (!normalizedMint || normalizedMint === SOL_MINT) return 0;
  const balances = await getWalletBalances({ force: true }).catch(() => null);
  const token = balances?.tokens?.find((entry) => normalizeMint(entry.mint) === normalizedMint);
  if (!token || token.usd == null) return null;
  const usd = Number(token.usd);
  return Number.isFinite(usd) ? usd : null;
}

export async function swapWalletTokenToSolWithRetry({
  inputMint,
  attempts = 5,
  initialDelayMs = 1500,
  slippageBps = 2500,
  dustUsdThreshold = config.management?.residualDustUsdThreshold ?? 0.05,
  getBalance = getOnChainTokenBalance,
  getResidualUsdValue = getWalletTokenUsdValue,
  swap = swapToken,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const normalizedMint = normalizeMint(inputMint);
  if (!normalizedMint || normalizedMint === SOL_MINT) {
    return { success: true, skipped: true, reason: "No non-SOL base mint to swap", remaining_balance: 0 };
  }

  attempts = Math.max(1, Math.floor(Number(attempts) || 1));
  initialDelayMs = Math.max(0, Number(initialDelayMs) || 0);
  let lastError = null;
  let sawBalance = false;
  let successfulBalanceChecks = 0;
  let lastObservedBalance = null;
  const txs = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(initialDelayMs * attempt);
    let balance;
    try {
      balance = await getBalance(normalizedMint);
    } catch (error) {
      lastError = error.message;
      log("swap_recheck", `Balance recheck ${attempt}/${attempts} failed for ${normalizedMint.slice(0, 8)}: ${error.message}`);
      continue;
    }

    successfulBalanceChecks++;
    lastObservedBalance = balance;
    if (!(balance > 0)) {
      log("swap_recheck", `No residual ${normalizedMint.slice(0, 8)} balance on recheck ${attempt}/${attempts}`);
      continue;
    }

    sawBalance = true;
    const residualUsd = Number(dustUsdThreshold) >= 0
      ? await getResidualUsdValue(normalizedMint, balance).catch(() => null)
      : null;
    if (residualUsd != null && residualUsd <= Number(dustUsdThreshold)) {
      log("swap_recheck", `Residual ${normalizedMint.slice(0, 8)} value $${residualUsd} <= dust threshold $${dustUsdThreshold}; ignoring dust`);
      return {
        success: true,
        skipped: true,
        dust_ignored: true,
        reason: `Residual dust ignored ($${residualUsd} <= $${dustUsdThreshold})`,
        txs,
        remaining_balance: balance,
        remaining_usd: residualUsd,
        dust_usd_threshold: Number(dustUsdThreshold),
      };
    }
    log("swap_recheck", `Residual ${balance} ${normalizedMint.slice(0, 8)} found on recheck ${attempt}/${attempts}; swapping to SOL`);
    let result;
    try {
      result = await swap({ input_mint: normalizedMint, output_mint: SOL_MINT, amount: balance, slippageBps });
    } catch (error) {
      lastError = error.message;
      log("swap_recheck", `Residual swap attempt ${attempt}/${attempts} threw: ${lastError}`);
      continue;
    }
    if (result?.success) {
      if (result.tx) txs.push(result.tx);
      continue;
    }
    lastError = result?.error || "Swap returned unsuccessful result";
    log("swap_recheck", `Residual swap attempt ${attempt}/${attempts} failed: ${lastError}`);
  }

  // Startup recovery uses attempts=1. A successful zero-balance read is
  // conclusive, so avoid issuing a duplicate final RPC query for clean tokens.
  if (
    attempts === 1 &&
    successfulBalanceChecks === 1 &&
    lastObservedBalance != null &&
    !(lastObservedBalance > 0)
  ) {
    return {
      success: true,
      skipped: true,
      reason: "No residual token balance detected",
      txs,
      remaining_balance: 0,
    };
  }

  if (attempts === 1 && successfulBalanceChecks === 0) {
    return {
      success: false,
      error: `Could not verify residual token balance: ${lastError || "RPC balance query failed"}`,
      txs,
      remaining_balance: null,
    };
  }

  let remainingBalance = null;
  let finalBalanceVerified = false;
  try {
    remainingBalance = await getBalance(normalizedMint);
    finalBalanceVerified = true;
  } catch (error) {
    lastError = error.message;
  }
  if (!finalBalanceVerified) {
    return {
      success: false,
      error: `Could not verify residual token balance after close: ${lastError || "RPC balance query failed"}`,
      txs,
      remaining_balance: null,
    };
  }
  if (!(remainingBalance > 0)) {
    return {
      success: true,
      skipped: !sawBalance,
      reason: sawBalance ? "Residual token balance swapped to SOL" : "No residual token balance detected",
      txs,
      remaining_balance: remainingBalance ?? 0,
    };
  }
  return {
    success: false,
    error: lastError || `Residual balance ${remainingBalance} remains after ${attempts} attempts`,
    txs,
    remaining_balance: remainingBalance,
  };
}

export async function swapToken({
  input_mint,
  output_mint,
  amount,
  slippageBps = 2500, // 25% default for emergency
}) {
  input_mint  = normalizeMint(input_mint);
  output_mint = normalizeMint(output_mint);

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_swap: { input_mint, output_mint, amount },
      message: "DRY RUN — no transaction sent",
    };
  }

  try {
    log("swap", `${amount} of ${input_mint} → ${output_mint}`);
    const wallet = getWallet();
    const connection = getConnection();

    // ─── Convert to smallest unit ──────────────────────────────
    let decimals = 9; // SOL default
    if (input_mint !== config.tokens.SOL) {
      const mintInfo = await connection.getParsedAccountInfo(new PublicKey(input_mint));
      decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    }
    const amountStr = Math.floor(amount * Math.pow(10, decimals)).toString();

    // ─── Get Swap V2 order (unsigned tx + requestId) ───────────
    const search = new URLSearchParams({
      inputMint: input_mint,
      outputMint: output_mint,
      amount: amountStr,
      taker: wallet.publicKey.toString(),
      slippageBps: String(slippageBps),
      dynamicComputeUnitLimit: "true",
      prioritizationFeeLamports: "auto",
    });
    const orderUrl = `${JUPITER_SWAP_V2_API}/order?${search.toString()}`;
    const jupiterApiKey = getJupiterApiKey();

    const orderRes = await fetch(orderUrl, {
      headers: jupiterApiKey ? { "x-api-key": jupiterApiKey } : {},
    });
    if (!orderRes.ok) {
      const body = await orderRes.text();
      throw new Error(`Swap V2 order failed: ${orderRes.status} ${body}`);
    }

    const order = await orderRes.json();
    if (order.errorCode || order.errorMessage) {
      throw new Error(`Swap V2 order error: ${order.errorMessage || order.errorCode}`);
    }

    const { transaction: unsignedTx, requestId } = order;

    // ─── Deserialize and sign ─────────────────────────────────
    const tx = VersionedTransaction.deserialize(Buffer.from(unsignedTx, "base64"));
    tx.sign([wallet]);
    const signedTx = Buffer.from(tx.serialize()).toString("base64");

    // ─── Execute ───────────────────────────────────────────────
    const execRes = await fetch(`${JUPITER_SWAP_V2_API}/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(jupiterApiKey ? { "x-api-key": jupiterApiKey } : {}),
      },
      body: JSON.stringify({ signedTransaction: signedTx, requestId }),
    });
    if (!execRes.ok) {
      throw new Error(`Swap V2 execute failed: ${execRes.status} ${await execRes.text()}`);
    }

    const result = await execRes.json();
    if (result.status === "Failed") {
      throw new Error(`Swap failed on-chain: code=${result.code}`);
    }

    log("swap", `SUCCESS tx: ${result.signature}`);
    return {
      success: true,
      tx: result.signature,
      input_mint,
      output_mint,
      amount_in: result.inputAmountResult,
      amount_out: result.outputAmountResult,
      fee_bps_applied: order.feeBps ?? null,
      fee_mint: order.feeMint ?? null,
    };
  } catch (error) {
    log("swap_error", error.message);
    return { success: false, error: error.message };
  }
}
