import fs from "node:fs";
import { parse } from "dotenv";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

// Read only the file beside the entry point. Never merge credentials from
// inherited shell/PM2 variables, or copy them into process.env or config.
const errors = [];
const warnings = [];
const file = new URL(".env", import.meta.url);
let env = {};
try {
  env = parse(fs.readFileSync(file));
  if (process.platform !== "win32" && (fs.statSync(file).mode & 0o077)) {
    warnings.push("Other users may have access to .env. Run chmod 600 .env.");
  }
} catch {
  errors.push("Cannot read project .env. Check the file and its permissions.");
}

function field(name) {
  const value = env[name]?.trim() || "";
  return /^your_.*_here$/i.test(value) ? "" : value;
}

// Preserve the existing runtime overrides for non-secret options.
for (const key of ["DRY_RUN", "LOG_LEVEL", "STATE_FILE", "BOT_SETTINGS_FILE", "PERFORMANCE_FILE",
  "WALLET_HISTORY_FILE", "WALLET_ACTIVITY_FILE", "SWAP_RECOVERY_FILE"]) {
  if (field(key)) process.env[key] ??= field(key);
}

export const heliusApiKey = field("HELIUS_API_KEY");
export const jupiterApiKey = field("JUPITER_API_KEY");
export const telegramBotToken = field("TELEGRAM_BOT_TOKEN");
export const telegramChatId = field("TELEGRAM_CHAT_ID");
export const telegramAllowedUserIds = field("TELEGRAM_ALLOWED_USER_IDS").split(",").map(id => id.trim()).filter(Boolean);

function rpc(name) {
  const value = field(name);
  try {
    const url = new URL(value);
    if (!/^https?:\/\//i.test(value) || !url.hostname || url.hash) throw new Error();
    if (/^(?:mainnet|beta)\.helius-rpc\.com$/i.test(url.hostname)) {
      if (url.protocol !== "https:") throw new Error();
      const key = url.searchParams.get("api-key")?.trim();
      if (!key || /^your_.*_here$/i.test(key)) {
        if (!heliusApiKey) errors.push(`HELIUS_API_KEY missing for ${name}.`);
        else url.searchParams.set("api-key", heliusApiKey);
      }
      return url.href;
    }
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      warnings.push(`${name} uses unencrypted HTTP. Use HTTPS for a remote RPC.`);
    }
    return value;
  } catch {
    errors.push(`${name} must be a valid HTTP(S) RPC endpoint.`);
    return "";
  }
}

export const rpcUrl = rpc("RPC_URL");
export const pnlRpcUrl = field("PNL_RPC_URL") ? rpc("PNL_RPC_URL") : rpcUrl;

let wallet;
export function getWallet() {
  if (!wallet) {
    try {
      wallet = Keypair.fromSecretKey(bs58.decode(field("WALLET_PRIVATE_KEY")));
    } catch {
      throw new Error("WALLET_PRIVATE_KEY missing or invalid. Use a Base58 Solana keypair.");
    }
  }
  return wallet;
}

export function getWalletPublicKey() {
  return getWallet().publicKey;
}

export function getCredentialWarnings() {
  return [...warnings];
}

export function getCredentialErrors() {
  const problems = [...errors];
  try { getWallet(); } catch (error) { problems.push(error.message); }
  if (!/^\d+:[\w-]+$/.test(telegramBotToken)) problems.push("TELEGRAM_BOT_TOKEN missing or invalid.");
  if (!/^-?[1-9]\d*$/.test(telegramChatId)) problems.push("TELEGRAM_CHAT_ID missing or invalid.");
  if (telegramAllowedUserIds.some(id => !/^[1-9]\d*$/.test(id))
    || ((telegramChatId.startsWith("-") || field("TELEGRAM_ALLOWED_USER_IDS")) && !telegramAllowedUserIds.length)) {
    problems.push("TELEGRAM_ALLOWED_USER_IDS must contain numeric user IDs. Required for groups.");
  }
  return problems;
}

// Also protect RPC providers that place credentials in a path instead of a query.
const sensitiveValues = new Set();
for (const value of [rpcUrl, pnlRpcUrl, field("RPC_URL"), field("PNL_RPC_URL"),
  field("WALLET_PRIVATE_KEY"), telegramBotToken, heliusApiKey, jupiterApiKey]) {
  if (!value) continue;
  sensitiveValues.add(value);
  sensitiveValues.add(encodeURIComponent(value));
}

export function redactCredentials(value) {
  let text = String(value ?? "");
  for (const secret of sensitiveValues) text = text.replaceAll(secret, "***redacted***");
  return text;
}
