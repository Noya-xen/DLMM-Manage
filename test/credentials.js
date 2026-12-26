import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

// Only copy source files. Neither the real .env nor runtime data belong here.
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = fs.mkdtempSync(path.join(root, ".config-test-"));
const originalCwd = process.cwd();
const originalLog = console.log;
const originalFetch = globalThis.fetch;
const file = name => path.join(dir, name);
const load = name => import(pathToFileURL(file(name)).href);
const wallet = Keypair.generate();
const sample = {
  WALLET_PRIVATE_KEY: bs58.encode(wallet.secretKey),
  RPC_URL: "https://mainnet.helius-rpc.com",
  HELIUS_API_KEY: "fixture-helius",
  JUPITER_API_KEY: "fixture-jupiter",
  TELEGRAM_BOT_TOKEN: "123456:fixture-telegram",
  TELEGRAM_CHAT_ID: "12345",
  DRY_RUN: "true",
};
const legacy = {
  walletKey: bs58.encode(Keypair.generate().secretKey),
  telegramChatId: "99999", telegramBotToken: "987:old-token", telegramAllowedUserIds: "99999",
  jupiterApiKey: "old-jupiter", heliusApiKey: "old-helius",
  rpcUrl: "https://old.invalid", pnlRpcUrl: "https://old.invalid",
  takeProfitPct: 17,
};
const secrets = [sample.WALLET_PRIVATE_KEY, sample.HELIUS_API_KEY, sample.JUPITER_API_KEY,
  sample.TELEGRAM_BOT_TOKEN, legacy.walletKey, legacy.telegramBotToken, legacy.jupiterApiKey, legacy.heliusApiKey];
function assertSafe(text) {
  for (const secret of secrets) assert.ok(!text.includes(secret), "unexpected credential in output");
}
function writeEnv(overrides = {}) {
  const data = Object.entries({ ...sample, ...overrides }).map(([k, v]) => k + "=" + v).join("\n");
  fs.writeFileSync(file(".env"), data, { mode: 0o600 });
}
function check(success, expected) {
  const result = spawnSync(process.execPath, [file("check-config.js")], {
    cwd: file("tools"), encoding: "utf8", timeout: 12000,
    env: { ...sample, DRY_RUN: undefined, SystemRoot: process.env.SystemRoot || "" },
  });
  const output = result.stdout + result.stderr;
  assertSafe(output);
  assert.equal(result.status, success ? 0 : 1, "unexpected preflight status for " + expected);
  assert.ok(output.includes(expected), "preflight should report " + expected);
}

try {
  fs.mkdirSync(file("tools"));
  for (const name of ["check-config.js", "credentials.js", "config.js", "telegram.js", "logger.js",
    "json-store.js", "swap-recovery-queue.js", "tools/wallet.js"]) {
    fs.copyFileSync(path.join(root, name), file(name));
  }
  fs.writeFileSync(file("user-config.json"), JSON.stringify(legacy));
  check(false, "Cannot read project .env");
  writeEnv({ WALLET_PRIVATE_KEY: "" });
  check(false, "WALLET_PRIVATE_KEY");
  writeEnv({ HELIUS_API_KEY: "your_helius_api_key_here" });
  check(false, "HELIUS_API_KEY");
  writeEnv({ PNL_RPC_URL: "invalid" });
  check(false, "PNL_RPC_URL");
  writeEnv({ TELEGRAM_CHAT_ID: "-12345" });
  check(false, "TELEGRAM_ALLOWED_USER_IDS");
  writeEnv({ TELEGRAM_CHAT_ID: "-12345", TELEGRAM_ALLOWED_USER_IDS: "12345,67890", JUPITER_API_KEY: "" });
  check(true, "keyless");
  writeEnv({ DRY_RUN: "uncertain" });
  check(false, "DRY_RUN");
  writeEnv();
  check(true, "DRY RUN");
  fs.writeFileSync(file("user-config.json"), '{"walletKey": ' + legacy.walletKey + '}');
  check(false, "Cannot read user-config.json");
  fs.writeFileSync(file("user-config.json"), JSON.stringify(legacy));

  process.chdir(dir);
  process.env.SWAP_RECOVERY_FILE = file("swap-recovery.json");
  process.env.TELEGRAM_CHAT_ID = legacy.telegramChatId;
  process.env.WALLET_PRIVATE_KEY = legacy.walletKey;
  process.env.LOG_LEVEL = "info";
  const creds = await load("credentials.js");
  const { config, getConfigWarnings } = await load("config.js");
  assert.ok(creds.getWalletPublicKey().equals(wallet.publicKey));
  assert.equal(config.management.takeProfitPct, 17);
  assert.equal(creds.pnlRpcUrl, creds.rpcUrl);
  assert.equal(new URL(creds.rpcUrl).searchParams.get("api-key"), sample.HELIUS_API_KEY);
  assert.ok(getConfigWarnings().some(w => w.includes("telegramChatId")));
  assertSafe(JSON.stringify([config, getConfigWarnings()]));

  const { log, redactLogText, redactStructured } = await load("logger.js");
  const error = [sample.WALLET_PRIVATE_KEY, creds.rpcUrl, sample.JUPITER_API_KEY,
    "https://api.telegram.org/bot" + sample.TELEGRAM_BOT_TOKEN + "/getUpdates",
    "https://example.invalid/?api-key=other-test", "x-api-key: other-test",
    "Authorization: Bearer other-test", "https://api.telegram.org/bot77:other-test/sendMessage"].join(" ");
  assert.ok(!redactLogText(error).includes("other-test"));
  assertSafe(redactLogText(error));
  assertSafe(JSON.stringify(redactStructured({ nested: legacy })));
  const printed = [];
  console.log = (...args) => printed.push(args.join(" "));
  log("test", error);
  assertSafe(printed.join("\n"));
  for (const name of fs.readdirSync("logs")) assertSafe(fs.readFileSync(path.join("logs", name), "utf8"));

  const queue = await load("swap-recovery-queue.js");
  queue.enqueueSwapRecovery({ position: "test", error });
  queue.recordSwapRecoveryFailure("test", { error });
  assertSafe(fs.readFileSync(file("swap-recovery.json"), "utf8"));
  const telegram = await load("telegram.js");
  const calls = [];
  let queued;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (fs.existsSync(file("telegram-outbox.json"))) queued = fs.readFileSync(file("telegram-outbox.json"), "utf8");
    return Response.json({ ok: true });
  };
  await telegram.sendMessage(error);
  await telegram.notifyClose({ position: "test", pair: "TEST-SOL", reason: "TP", autoSwap: { success: false, error } });
  assert.equal(calls.length, 2);
  for (const { url, body } of calls) {
    assert.ok(url.startsWith("https://api.telegram.org/bot" + sample.TELEGRAM_BOT_TOKEN + "/"));
    assert.equal(body.chat_id, sample.TELEGRAM_CHAT_ID);
    assertSafe(JSON.stringify(body));
  }
  assert.ok(queued.includes("close:test"));
  assertSafe(queued);
  assert.ok(fs.readFileSync(file("user-config.json"), "utf8") === JSON.stringify(legacy));

  // Exercise the real polling authorization for messages and inline buttons.
  const privateMessage = id => ({ chat: { type: "private", id }, from: { id }, text: "/help" });
  const received = [];
  globalThis.fetch = async () => {
    telegram.stopPolling();
    return Response.json({ result: [
      { update_id: 1, message: privateMessage(99999) },
      { update_id: 2, callback_query: { data: "ui:settings", message: privateMessage(99999), from: { id: 99999 } } },
      { update_id: 3, message: privateMessage(12345) },
      { update_id: 4, callback_query: { data: "ui:settings", message: privateMessage(12345), from: { id: 12345 } } },
    ] });
  };
  try {
    telegram.startPolling(message => received.push([message.chat.id, message.text]));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(received, [[12345, "/help"], [12345, "ui:settings"]]);
  } finally {
    telegram.stopPolling();
  }

  // A mock order failure stops before signing. No real RPC or HTTP request.
  const { swapToken } = await load("tools/wallet.js");
  let orderKey;
  globalThis.fetch = async (url, options) => {
    if (url.startsWith("https://api.jup.ag/swap/v2/order?")) orderKey = options.headers["x-api-key"];
    return new Response("mock order error", { status: 429 });
  };
  process.env.DRY_RUN = "false";
  const swap = await swapToken({ input_mint: "SOL", output_mint: config.tokens.USDC, amount: 0.01 });
  assert.equal(swap.success, false);
  assert.ok(orderKey === sample.JUPITER_API_KEY);
  assertSafe(printed.join("\n"));
  originalLog("credentials, Telegram authorization, redaction and offline preflight: ok");
} finally {
  console.log = originalLog;
  globalThis.fetch = originalFetch;
  process.chdir(originalCwd);
  if (path.dirname(dir) === path.resolve(root) && path.basename(dir).startsWith(".config-test-")) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
