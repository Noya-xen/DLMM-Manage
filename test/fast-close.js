import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Connection, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

// This test runs in its own process with an isolated wallet, no transport
// and no transaction signing. Never copy the installed user's configuration.
const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const dir = fs.mkdtempSync(path.join(root, ".config-test-close-"));
const cwd = process.cwd();
const sdk = createRequire(import.meta.url)("@meteora-ag/dlmm");
const DLMM = sdk.default || sdk;
const wallet = Keypair.generate();
const pubkey = () => Keypair.generate().publicKey;
const pool = pubkey();
const mint = pubkey().toString();
const native = "So11111111111111111111111111111111111111112";
const load = name => import(pathToFileURL(path.join(dir, name)).href);
const actualTimer = globalThis.setTimeout;
const print = console.log;
const expectedErrors = [];
const events = [], messages = [], orders = [], waits = [];
const rows = new Map();
let balance = 7, slot = 100, staleReads = 0, verifyRetries = 0, swapError = false;
let pnlGate, telegramGate, missingPnl = false;
function gate() {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  return { waiting, release };
}
function add(overrides = {}) {
  const address = pubkey().toString();
  rows.set(address, {
    owner: wallet.publicKey, positionBinData: [{ positionLiquidity: "10" }],
    lowerBinId: -110, upperBinId: 10, feeX: 1, feeY: 1, rewardOne: 0, rewardTwo: 0,
    totalXAmount: "1000000", totalYAmount: "1000000000", ...overrides,
  });
  return { position: address, pool: pool.toString(), base_mint: mint, pair: "TEST-SOL",
    display_index: rows.size, pnl_pct: 1, pnl_usd: 0.01, total_value_usd: 1 };
}

try {
  fs.mkdirSync(path.join(dir, "tools"));
  for (const sub of ["", "tools"]) {
    for (const name of fs.readdirSync(path.join(root, sub)).filter(n => n.endsWith(".js"))) {
      fs.copyFileSync(path.join(root, sub, name), path.join(dir, sub, name));
    }
  }
  process.chdir(dir);
  fs.writeFileSync(".env", [
    "RPC_URL=http://127.0.0.1:1", "TELEGRAM_BOT_TOKEN=123:offline", "TELEGRAM_CHAT_ID=123",
    "WALLET_PRIVATE_KEY=" + bs58.encode(wallet.secretKey),
  ].join("\n"), { mode: 0o600 });
  for (const key of ["STATE_FILE", "PERFORMANCE_FILE", "SWAP_RECOVERY_FILE", "BOT_SETTINGS_FILE", "WALLET_HISTORY_FILE"]) {
    process.env[key] = path.join(dir, key + ".json");
  }
  process.env.DRY_RUN = "false";
  process.env.LOG_LEVEL = "error";
  const { executeBotClose, drainCloseReports } = await load("execution.js");
  const { getMyPositions } = await load("tools/dlmm.js");
  const { handleTelegramUpdate } = await load("telegram-ui.js");
  const { trackPosition, getTrackedPosition, updateFlipsState } = await load("state.js");
  const { getAllPerformanceRecords } = await load("lessons.js");
  const { runSwapRecovery } = await load("recovery.js");
  const { getSwapRecoveryQueue } = await load("swap-recovery-queue.js");
  function track(overrides) {
    const position = add(overrides);
    trackPosition({ ...position, pool_name: "TEST-SOL", origin: "manual", amount_sol: 1 });
    return position;
  }
  const request = (callbackData, messageId = 81) => handleTelegramUpdate({
    isCallback: true, callbackData, callbackQueryId: "test", messageId, from: { id: 123 },
  });
  globalThis.setTimeout = (fn, ms, ...args) => {
    if ([150, 350, 700, 1300, 2000, 1000, 3000, 4000, 5000].includes(ms)) {
      waits.push(ms);
      return actualTimer(fn, 0, ...args);
    }
    return actualTimer(fn, ms, ...args);
  };
  const rpc = Connection.prototype;
  rpc.getProgramAccounts = async (_, opts) => {
    assert.equal(opts.dataSlice.length, 32);
    return [...rows.keys()].map(address => ({ pubkey: new PublicKey(address), account: { data: pool.toBuffer() } }));
  };
  rpc.getParsedTokenAccountsByOwner = async (_, filter) => {
    assert.equal(filter.mint.toString(), mint);
    const stale = staleReads > 0;
    if (stale) staleReads--;
    return { context: { slot: stale ? 1 : slot }, value: [{ account: { data: { parsed: { info: {
      mint, tokenAmount: { amount: String(Math.round(balance * 1e6)), decimals: 6, uiAmountString: String(balance) },
    } } } } }] };
  };
  rpc.getSignaturesForAddress = async () => [{ signature: "entry" }];
  rpc.getParsedAccountInfo = async () => { throw new Error("Unexpected mint lookup"); };
  rpc.getAccountInfoAndContext = async key => {
    events.push("verify");
    if (verifyRetries > 0) {
      verifyRetries--;
      return { context: { slot }, value: { owner: pool } };
    }
    return { context: { slot }, value: rows.has(key.toString()) ? { owner: pool } : null };
  };
  rpc.sendTransaction = async tx => {
    events.push("send:" + tx.address);
    if (tx.last) {
      const row = rows.get(tx.address);
      balance += row.credit ?? 2;
      staleReads = row.stale ?? 0;
      rows.delete(tx.address);
    }
    return "offline-tx";
  };
  rpc.confirmTransaction = async () => {
    events.push("confirm");
    slot++;
    return { value: { err: null } };
  };
  DLMM.getAllLbPairPositionsByUser = async () => {
    events.push("portfolio");
    return new Map([[pool.toString(), {
      lbPair: { activeId: 0 }, tokenX: { mint: { address: mint, decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
      lbPairPositionsData: [...rows].map(([publicKey, positionData]) => ({ publicKey, positionData })),
    }]]);
  };
  DLMM.create = async () => ({
    lbPair: { tokenXMint: mint, tokenYMint: native },
    getPosition: async key => ({ publicKey: key, positionData: rows.get(key.toString()) }),
    claimSwapFee: async () => { events.push("separate claim"); throw new Error("unexpected standalone claim"); },
    removeLiquidity: async opts => {
      const address = opts.position.toString();
      assert.equal(opts.bps.toString(), "10000");
      assert.equal(opts.shouldClaimAndClose, true);
      assert.equal(opts.fromBinId, -110);
      assert.equal(opts.toBinId, 10);
      events.push("combined:" + address);
      return rows.get(address).wide ? [{ address }, { address, last: true }] : [{ address, last: true }];
    },
    closePosition: async ({ position }) => {
      const address = position.publicKey.toString();
      events.push("empty:" + address);
      return { address, last: true };
    },
  });
  VersionedTransaction.deserialize = () => ({ sign() {}, serialize: () => new Uint8Array() });
  globalThis.fetch = async (url, opts = {}) => {
    if (url.includes("api.telegram.org")) {
      const body = JSON.parse(opts.body);
      messages.push(body);
      if (telegramGate) await telegramGate.waiting;
      return Response.json({ ok: true, result: { message_id: body.message_id || 81 } });
    }
    if (url.includes("status=closed")) {
      events.push("pnl");
      if (pnlGate) await pnlGate.waiting;
      if (missingPnl) return Response.json({ positions: [] });
      return Response.json({ positions: getAllPerformanceRecords().map(p => ({
        positionAddress: p.position, pnlSol: "0.03", pnlPctChange: "3", pnlSolPctChange: "3",
        allTimeDeposits: { total: { sol: 1, usd: 100 } }, allTimeWithdrawals: { total: { sol: 1.03, usd: 103 } },
      })) });
    }
    if (url.includes("/assets/search")) return Response.json([{ id: native, usdPrice: 100 }, { id: mint, usdPrice: 1 }]);
    if (url.includes("/portfolio/open")) return Response.json({ pools: [] });
    if (url.includes("/positions/")) return Response.json({ positions: [] });
    if (url.includes("/swap/v2/order")) {
      orders.push(Number(new URL(url).searchParams.get("amount")) / 1e6);
      return Response.json({ transaction: "AA==", requestId: "offline" });
    }
    if (url.includes("/swap/v2/execute")) {
      if (swapError) return Response.json({ status: "Failed", code: "fixture" });
      balance -= orders.at(-1);
      events.push("swap");
      return Response.json({ status: "Success", signature: "mock" });
    }
    throw new Error("Unexpected network request in offline test");
  };

  const a = track({ wide: true, stale: 1 });
  const b = track({ positionBinData: [{ positionLiquidity: "0" }] });
  await getMyPositions({ force: true });
  events.length = 0;
  await request("ui:close_ask:" + b.position);
  const confirm = messages.find(m => m.text?.includes("CONFIRM CLOSE"))?.reply_markup.inline_keyboard[0][0].callback_data;
  assert.ok(confirm?.startsWith("ui:close_yes:"));
  pnlGate = gate();
  telegramGate = gate();
  const result = await executeBotClose(a, "OOR dump", "STOP_LOSS");
  assert.equal(result.success, true);
  assert.deepEqual(events, ["combined:" + a.position, "send:" + a.position, "confirm",
    "send:" + a.position, "confirm", "verify", "pnl", "swap"]);
  assert.deepEqual(orders, [2], "only the withdrawn delta while another position remains");
  assert.deepEqual(waits, [150], "no fixed five second wait");
  assert.equal(getAllPerformanceRecords()[0].pnl_pending, true);
  pnlGate.release();
  telegramGate.release();
  await drainCloseReports();
  assert.equal(getAllPerformanceRecords().length, 1);
  assert.equal(getAllPerformanceRecords()[0].pnl_sol, 0.03);
  assert.ok(messages.some(m => m.message_id === 81 && m.text.includes("Close + swap")));
  // The second address is now #1. Confirmation must still close that exact position.
  await request(confirm);
  await drainCloseReports();
  assert.ok(events.includes("combined:" + b.position));
  assert.ok(!events.includes("separate claim"));
  assert.deepEqual(orders, [2, 9]);
  assert.equal(getAllPerformanceRecords().length, 2);
  await request(confirm);
  assert.equal(orders.length, 2);

  const empty = track({ positionBinData: [{ positionLiquidity: "0" }], feeX: 0, feeY: 0, totalXAmount: "0", credit: 0 });
  await getMyPositions({ force: true });
  events.length = 0;
  verifyRetries = 1;
  await handleTelegramUpdate({ text: "/close 1", from: { id: 123 } });
  await drainCloseReports();
  assert.ok(events.includes("empty:" + empty.position));
  assert.ok(!events.includes("portfolio"));
  assert.equal(events.filter(e => e === "verify").length, 2);
  assert.equal(orders.length, 2);
  assert.ok(getTrackedPosition(empty.position).closed);

  const changed = track();
  updateFlipsState(changed.position, { pnl_liquidity: { revision: 1, anchor: { shares: "8" } } });
  for (const signal of ["TAKE_PROFIT", "TRAILING_TP"]) {
    const deferred = await executeBotClose({ ...changed, pnl_revision: 1 }, signal, signal);
    assert.ok(deferred.pnl_deferred);
    assert.ok(rows.has(changed.position));
  }
  process.env.DRY_RUN = "true";
  assert.ok((await executeBotClose(changed, "dry")).dry_run);
  assert.ok(rows.has(changed.position));
  process.env.DRY_RUN = "false";
  const feeOnly = track({ positionBinData: [{ positionLiquidity: "0" }], rewardOne: 12, feeX: 0, feeY: 0 });
  balance = 4;
  console.log = (...args) => {
    if (String(args[0]).includes("code=fixture")) expectedErrors.push(args[0]);
    else print(...args);
  };
  swapError = true;
  const failed = await executeBotClose(feeOnly, "OOR pump", "OOR_PUMP_FAR");
  console.log = print;
  assert.equal(expectedErrors.length, 5);
  assert.ok(failed.auto_swap.recovery_queued);
  assert.equal(getSwapRecoveryQueue().pending[feeOnly.position].amount, 2);
  assert.equal(getSwapRecoveryQueue().pending[feeOnly.position].amount_raw, "2000000");
  swapError = false;
  const now = Date.now;
  Date.now = () => now() + 120_000;
  assert.equal((await runSwapRecovery()).completed, 1);
  Date.now = now;
  assert.equal(balance, 4);
  assert.equal(orders.at(-1), 2);
  await drainCloseReports();
  for (const signal of ["TAKE_PROFIT", "TRAILING_TP"]) {
    const ok = track({ credit: 0.000001 });
    updateFlipsState(ok.position, { pnl_liquidity: { revision: 1, anchor: { shares: "10" } } });
    const done = await executeBotClose({ ...ok, pnl_revision: 1 }, signal, signal);
    assert.equal(done.success, true);
    assert.equal(orders.at(-1), 0.000001);
    assert.ok(getTrackedPosition(ok.position).closed);
  }
  const last = track();
  await getMyPositions({ force: true });
  await request("ui:close_ask:" + last.position);
  const cancelKey = messages.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
  await request("ui:close");
  await request(cancelKey);
  assert.ok(rows.has(last.position), "Back must invalidate the old confirmation");
  events.length = 0;
  await handleTelegramUpdate({ text: "/close all", from: { id: 123 } });
  await drainCloseReports();
  assert.equal(rows.size, 0);
  assert.ok(getTrackedPosition(changed.position).closed && getTrackedPosition(last.position).closed);
  assert.equal(events.filter(e => e.startsWith("combined:")).length, 2);
  assert.deepEqual(orders.slice(-2), [2, 6]);
  assert.ok(messages.some(m => m.text?.includes("CLOSE ALL RESULT")));
  assert.ok(!events.includes("portfolio"));
  assert.ok(!events.includes("separate claim"));

  missingPnl = true;
  const estimate = track();
  const swapCount = orders.length;
  const [first, second] = await Promise.all([
    executeBotClose(estimate, "manual"), executeBotClose(estimate, "duplicate"),
  ]);
  assert.ok(first.success && !second.success);
  assert.equal(orders.length, swapCount + 1);
  await drainCloseReports();
  const saved = getAllPerformanceRecords().filter(p => p.position === estimate.position);
  assert.equal(saved.length, 1);
  assert.ok(saved[0].pnl_estimated && !saved[0].pnl_pending);
  assert.ok(messages.some(m => m.text?.includes("PnL (estimasi)")));
  missingPnl = false;

  const pending = track();
  const count = orders.length;
  events.length = 0;
  verifyRetries = 4;
  const verificationErrors = [];
  console.log = (...args) => {
    if (String(args[0]).includes("position remains unconfirmed")) verificationErrors.push(args[0]);
    else print(...args);
  };
  const unverified = await executeBotClose(pending, "manual");
  console.log = print;
  assert.equal(verificationErrors.length, 1);
  assert.ok(unverified.close_submitted && !unverified.success);
  assert.equal(events.filter(e => e === "verify").length, 4);
  assert.equal(orders.length, count);
  assert.ok(!getTrackedPosition(pending.position).closed);
  await drainCloseReports();
  console.log("offline fast close, fee-only bins, Telegram, deferred PnL and recovery: ok");
} finally {
  console.log = print;
  globalThis.setTimeout = actualTimer;
  process.chdir(cwd);
  if (path.dirname(dir) === root && path.basename(dir).startsWith(".config-test-close-")) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
