import path from "path";
import { fileURLToPath } from "url";
import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { config } from "./config.js";
import { loadRecoverableJson, saveJsonAtomic } from "./json-store.js";
import { log } from "./logger.js";
import { jakartaDateKey, jakartaMonthKey } from "./wallet-history.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTIVITY_FILE = process.env.WALLET_ACTIVITY_FILE || path.join(__dirname, "wallet-activity.json");

function loadActivity() {
  const data = loadRecoverableJson(ACTIVITY_FILE, {
    bootstrapped: false,
    cursor: null,
    seen: [],
    internal: {},
    external: [],
  }, { label: "wallet-activity.json", log: (message) => log("wallet_activity", message) });
  if (!Array.isArray(data.seen)) data.seen = [];
  if (!data.internal || typeof data.internal !== "object") data.internal = {};
  if (!Array.isArray(data.external)) data.external = [];
  return data;
}

function saveActivity(data) {
  data.seen = data.seen.slice(-10_000);
  data.external = data.external.slice(-10_000);
  saveJsonAtomic(ACTIVITY_FILE, data);
}

function getWalletKeypair() {
  const encoded = process.env.WALLET_PRIVATE_KEY;
  if (!encoded) return null;
  try { return Keypair.fromSecretKey(bs58.decode(encoded)); } catch (error) {
    log("wallet_activity_warn", `Wallet key unavailable for activity scanner: ${error.message}`);
    return null;
  }
}

function aggregateTokenBalances(balances = [], walletAddress = null) {
  const result = new Map();
  for (const entry of balances) {
    const mint = entry?.mint;
    if (walletAddress && entry?.owner !== walletAddress) continue;
    if (!mint) continue;
    const amount = Number(entry.uiTokenAmount?.uiAmountString ?? entry.uiTokenAmount?.uiAmount ?? 0);
    result.set(mint, (result.get(mint) || 0) + (Number.isFinite(amount) ? amount : 0));
  }
  return result;
}

function parseWalletDeltas(transaction, walletAddress) {
  const meta = transaction?.meta;
  const message = transaction?.transaction?.message;
  if (!meta || !message) return { sol: 0, tokens: [] };
  const keys = message.accountKeys || [];
  const walletIndexes = keys.map((key, index) => {
    const address = typeof key === "string" ? key : key.pubkey?.toString?.() || key.toString?.();
    return address === walletAddress ? index : -1;
  }).filter((index) => index >= 0);
  const sol = walletIndexes.reduce((sum, index) => sum + ((meta.postBalances?.[index] || 0) - (meta.preBalances?.[index] || 0)) / 1e9, 0);
  const pre = aggregateTokenBalances(meta.preTokenBalances || [], walletAddress);
  const post = aggregateTokenBalances(meta.postTokenBalances || [], walletAddress);
  const mints = new Set([...pre.keys(), ...post.keys()]);
  const tokens = [];
  for (const mint of mints) {
    const delta = (post.get(mint) || 0) - (pre.get(mint) || 0);
    if (Math.abs(delta) > 0) tokens.push({ mint, amount: delta, direction: delta > 0 ? "in" : "out" });
  }
  return { sol, tokens };
}

export function recordInternalTransactions(signatures = [], category = "bot", metadata = {}) {
  const data = loadActivity();
  const now = new Date().toISOString();
  for (const signature of signatures || []) {
    if (!signature) continue;
    data.internal[signature] = { category, metadata, recorded_at: now };
  }
  const internalSet = new Set(Object.keys(data.internal));
  data.external = data.external.filter((event) => !internalSet.has(event.signature));
  saveActivity(data);
}

export async function scanExternalWalletActivity({ limit = 50 } = {}) {
  const wallet = getWalletKeypair();
  const rpcUrl = config.pnl.rpcUrl || process.env.RPC_URL;
  if (!wallet || !rpcUrl) return { scanned: 0, external: [] };

  const connection = new Connection(rpcUrl, "confirmed");
  const data = loadActivity();
  const signatures = await connection.getSignaturesForAddress(wallet.publicKey, { limit });
  if (!data.bootstrapped) {
    data.bootstrapped = true;
    data.seen.push(...signatures.map((item) => item.signature));
    data.cursor = signatures[0]?.signature || null;
    saveActivity(data);
    return { scanned: 0, external: [], bootstrapped: true };
  }

  const unseen = signatures.filter((item) => !data.seen.includes(item.signature));
  const external = [];
  for (const item of unseen.reverse()) {
    data.seen.push(item.signature);
    const tx = await connection.getParsedTransaction(item.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null);
    if (!tx) continue;
    if (data.internal[item.signature]) continue;
    const delta = parseWalletDeltas(tx, wallet.publicKey.toString());
    if (Math.abs(delta.sol) < 1e-9 && delta.tokens.length === 0) continue;
    const event = {
      signature: item.signature,
      at: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : new Date().toISOString(),
      date_wib: tx.blockTime ? jakartaDateKey(new Date(tx.blockTime * 1000)) : jakartaDateKey(),
      month_wib: tx.blockTime ? jakartaMonthKey(new Date(tx.blockTime * 1000)) : jakartaMonthKey(),
      sol_delta: Number(delta.sol.toFixed(9)),
      tokens: delta.tokens,
      category: "external_or_manual",
    };
    data.external.push(event);
    external.push(event);
  }
  data.cursor = signatures[0]?.signature || data.cursor;
  saveActivity(data);
  return { scanned: unseen.length, external };
}

export function getExternalActivity({ month = null, date = null } = {}) {
  return loadActivity().external.filter((event) => {
    if (month && event.month_wib !== month) return false;
    if (date && event.date_wib !== date) return false;
    return true;
  });
}
