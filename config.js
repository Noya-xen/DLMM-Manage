import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_CONFIG_PATH = path.join(__dirname, "user-config.json");
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function readUserConfig() {
  try {
    if (!fs.existsSync(USER_CONFIG_PATH)) return {};
    const value = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch (error) {
    throw new Error(`Invalid user-config.json: ${error.message}`);
  }
}

function nonEmpty(value, fallback = null) {
  const text = String(value ?? "").trim();
  return text || fallback;
}

function booleanValue(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.trim().toLowerCase() === "true") return true;
    if (value.trim().toLowerCase() === "false") return false;
  }
  return fallback;
}

function normalizeRpc(value, heliusApiKey = null) {
  const raw = nonEmpty(value);
  if (!raw) return null;
  if (heliusApiKey && /^https:\/\/(?:mainnet|beta)\.helius-rpc\.com\/?$/i.test(raw)) {
    return `${raw.replace(/\/?$/, "/")}?api-key=${heliusApiKey}`;
  }
  return raw;
}

const u = readUserConfig();
const heliusApiKey = nonEmpty(u.heliusApiKey, process.env.HELIUS_API_KEY);
const configuredMainRpc = nonEmpty(u.rpcUrl, process.env.RPC_URL);
const configuredPnlRpc = nonEmpty(u.pnlRpcUrl, process.env.PNL_RPC_URL);
const mainRpc = normalizeRpc(configuredMainRpc, heliusApiKey) || null;
const pnlRpc = normalizeRpc(configuredPnlRpc, heliusApiKey) || mainRpc;

if (mainRpc) process.env.RPC_URL = mainRpc;
if (pnlRpc) process.env.PNL_RPC_URL = pnlRpc;
if (heliusApiKey) process.env.HELIUS_API_KEY = heliusApiKey;
if (nonEmpty(u.walletKey)) process.env.WALLET_PRIVATE_KEY ||= u.walletKey;
if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(booleanValue(u.dryRun));
if (nonEmpty(u.telegramBotToken)) process.env.TELEGRAM_BOT_TOKEN ||= u.telegramBotToken;
if (nonEmpty(u.telegramChatId)) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);
if (nonEmpty(u.telegramAllowedUserIds)) process.env.TELEGRAM_ALLOWED_USER_IDS ||= String(u.telegramAllowedUserIds);
if (nonEmpty(u.jupiterApiKey)) process.env.JUPITER_API_KEY ||= u.jupiterApiKey;

export const config = {
  runtime: {
    managerOnlyMode: true,
    screeningEnabled: false,
    manualPositionAdoptionEnabled: true,
    dryRun: booleanValue(u.dryRun, false),
  },
  tokens: { SOL: SOL_MINT, USDC: USDC_MINT },
  management: {
    solMode: u.solMode ?? true,
    minClaimAmount: Number(u.minClaimAmount ?? 5),
    autoClaimEnabled: u.autoClaimEnabled ?? true,
    autoSwapAfterClaim: false,
    residualDustUsdThreshold: Number(u.residualDustUsdThreshold ?? 0.05),
    closeSlippageBps: Number(u.closeSlippageBps ?? 500),
    pnlSanityMaxDiffPct: Number(u.pnlSanityMaxDiffPct ?? 5),
    stopLossMode: "oor_left",
    oorDumpImmediateStopLossEnabled: true,
    stopLossConfirmTicks: 1,
    takeProfitPct: Number(u.takeProfitPct ?? 20),
    trailingTakeProfit: u.trailingTakeProfit ?? true,
    trailingTriggerPct: Number(u.trailingTriggerPct ?? 2.5),
    trailingDropPct: Number(u.trailingDropPct ?? 0.5),
    trailingProfitFloorPct: Number(u.trailingProfitFloorPct ?? 0),
    outOfRangeBinsToClose: Number(u.outOfRangeBinsToClose ?? 10),
    outOfRangeWaitMinutes: Number(u.outOfRangeWaitMinutes ?? 30),
    outOfRangePumpWaitMinutes: Number(u.outOfRangePumpWaitMinutes ?? u.outOfRangeWaitMinutes ?? 30),
    emergencyPnlStopLossPct: null,
    emergencyPriceDropPct: null,
    deepRangeLowYieldProfitGuardEnabled: false,
    lowYieldDeepRangeGuardEnabled: false,
    whaleExitEnabled: false,
    inRangeDangerGuardEnabled: false,
    minFeePerTvl24h: null,
    minAgeBeforeYieldCheck: null,
  },
  schedule: {
    managementIntervalMin: Number(u.managementIntervalMin ?? 5),
    walletSnapshotIntervalMin: Number(u.walletSnapshotIntervalMin ?? 5),
    recoveryIntervalSec: Number(u.recoveryIntervalSec ?? 60),
    briefingHourWIB: Number(u.briefingHourWIB ?? 7),
  },
  pnl: {
    source: "rpc",
    rpcUrl: pnlRpc || "https://api.mainnet-beta.solana.com",
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 10),
    depositCacheTtlSec: Number(u.pnlDepositCacheTtlSec ?? 300),
    confirmTicks: Math.max(1, Number(u.pnlConfirmTicks ?? 1)),
  },
  api: { url: null, publicApiKey: null, lpAgentRelayEnabled: false },
  hiveMind: { agentId: "manager-local" },
  jupiter: { apiKey: nonEmpty(u.jupiterApiKey, process.env.JUPITER_API_KEY) || "" },
  flips: {
    enabled: booleanValue(u.flipsEnabled, false),
    rangeTriggerPct: Number(u.flipsRangeTriggerPct ?? 50),
    intervalHours: Number(u.flipsIntervalHours ?? 5),
    maxRetries: Number(u.flipsMaxRetries ?? 3),
    applyToExisting: booleanValue(u.flipsApplyToExisting, true),
  },
  // Compatibility defaults used only by copied low-level SDK helpers.
  screening: {},
  strategy: { strategy: "manual", minBinsBelow: 35, maxBinsBelow: 69, defaultBinsBelow: 35 },
  gmgn: { feeSource: "none" },
};

export function computeDeployAmount() {
  throw new Error("Deploy is intentionally disabled in the manager-only bot");
}

export function getConfigWarnings() {
  const warnings = [];
  for (const [key, value] of Object.entries({
    takeProfitPct: config.management.takeProfitPct,
    trailingTriggerPct: config.management.trailingTriggerPct,
    trailingDropPct: config.management.trailingDropPct,
    outOfRangePumpWaitMinutes: config.management.outOfRangePumpWaitMinutes,
    flipsRangeTriggerPct: config.flips.rangeTriggerPct,
    flipsIntervalHours: config.flips.intervalHours,
  })) {
    if (!Number.isFinite(Number(value)) || Number(value) < 0) warnings.push(`${key} must be a non-negative number`);
  }
  return warnings;
}
