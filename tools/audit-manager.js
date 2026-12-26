import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runtimeFiles = [
  "index.js",
  "check-config.js",
  "credentials.js",
  "logger.js",
  "json-store.js",
  "swap-recovery-queue.js",
  "tools/wallet.js",
  "decision-log.js",
  "lessons.js",
  "signal-tracker.js",
  "manager.js",
  "manager-settings.js",
  "telegram-ui.js",
  "telegram.js",
  "flips.js",
  "exit-rules.js",
  "liquidity-guard.js",
  "tools/pnl.js",
  "execution.js",
  "state.js",
  "tools/dlmm.js",
  "recovery.js",
  "wallet-history.js",
  "wallet-activity.js",
  "briefing.js",
  "config.js",
];
const forbiddenImports = [
  /from\s+["']\.\/?agent\.js["']/,
  /from\s+["']\.\/?hivemind\.js["']/,
  /from\s+["']\.\/?pool-memory\.js["']/,
  /from\s+["'][^"']*token-blacklist\.js["']/,
  /from\s+["'][^"']*screening\.js["']/,
  /from\s+["'][^"']*executor\.js["']/,
];

const exported = new Map();
const errors = [];
const legacyKeys = /^(?:walletKey|walletPrivateKey|heliusApiKey|rpcUrl|pnlRpcUrl|telegramBotToken|telegramChatId|telegramAllowedUserIds|jupiterApiKey)$/i;
const example = fs.readFileSync(path.join(root, "user-config.example.json"), "utf8");
try {
  if (Object.keys(JSON.parse(example)).some(key => legacyKeys.test(key.replaceAll("_", "")))) {
    errors.push("user-config.example.json: credential settings belong only in .env");
  }
} catch {
  errors.push("user-config.example.json: invalid JSON");
}
const safeDefaults = new Set([
  "WALLET_PRIVATE_KEY=your_base58_private_key_here", "HELIUS_API_KEY=your_helius_api_key_here",
  "RPC_URL=https://mainnet.helius-rpc.com", "PNL_RPC_URL=https://mainnet.helius-rpc.com",
  "DRY_RUN=true", "DRY_RUN=false", "LOG_LEVEL=info",
]);
const envExample = fs.readFileSync(path.join(root, ".env.example"), "utf8");
for (const line of envExample.split(/\r?\n/)) {
  if (!line.trim() || line.trimStart().startsWith("#")) continue;
  if (!/^[A-Z_]+=$/.test(line) && !safeDefaults.has(line)) {
    errors.push(".env.example: unexpected value. Keep only blank credentials and safe defaults");
    break;
  }
}
for (const file of runtimeFiles) {
  const full = path.join(root, file);
  const source = fs.readFileSync(full, "utf8");
  if (/process\.env\.(?:WALLET_PRIVATE_KEY|\w+_API_KEY|TELEGRAM_\w+|(?:PNL_)?RPC_URL)\b|dotenv\/config/.test(source)) {
    errors.push(`${file}: credentials must use credentials.js`);
  }
  if (/\b\w*(?:api_?key|wallet_?key|private_?key|bot_?token)\s*=\s*["'][^"']+["']/i.test(source)) {
    errors.push(`${file}: credential literal detected`);
  }
  if (file !== "config.js" && /user-config\.json/.test(source)) {
    errors.push(`${file}: only config.js may read user-config.json`);
  }
  for (const pattern of forbiddenImports) {
    if (pattern.test(source)) errors.push(`${file}: forbidden dependency ${pattern}`);
  }
  if (/agentLoop|openai/i.test(source)) errors.push(`${file}: AI runtime reference found`);
  for (const match of source.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) {
    const name = match[1];
    if (exported.has(name)) errors.push(`duplicate exported function ${name}: ${exported.get(name)} and ${file}`);
    else exported.set(name, file);
  }
}

// Verify that every relative import reachable from the actual entrypoint
// exists after the legacy AI/screener modules were removed.
const queue = ["index.js"];
const reachable = new Set();
while (queue.length) {
  const file = queue.shift();
  if (reachable.has(file)) continue;
  reachable.add(file);
  const full = path.join(root, file);
  if (!fs.existsSync(full)) {
    errors.push(`missing reachable import: ${file}`);
    continue;
  }
  const source = fs.readFileSync(full, "utf8");
  for (const match of source.matchAll(/(?:import|export)\s+(?:[^'\"]*?from\s+)?['\"](\.\.?\/[^'\"]+)['\"]/g)) {
    let dependency = path.normalize(path.join(path.dirname(file), match[1]));
    if (!path.extname(dependency)) dependency += ".js";
    queue.push(dependency);
  }
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`manager audit: ok (${runtimeFiles.length} runtime files, ${reachable.size} reachable files, ${exported.size} unique exports)`);
}
