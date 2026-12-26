import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// Exercise the real SDK -> PnL cache -> exit rules pipeline with local fixtures.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-liquidity-"));
process.env.STATE_FILE = path.join(dir, "state.json");
process.env.BOT_SETTINGS_FILE = path.join(dir, "settings.json");
process.env.LOG_LEVEL = "error";
const { config } = await import("../config.js");
const { getTrackedPosition, trackPosition, confirmPeak } = await import("../state.js");
const { evaluateExitRule } = await import("../exit-rules.js");
let pnl = await import("../tools/pnl.js");
const { updateGlobalSettings } = await import("../manager-settings.js");
const sdk = createRequire(import.meta.url)("@meteora-ag/dlmm");
const DLMM = sdk.default || sdk;
config.management.solMode = true;
config.pnl.rpcUrl = "http://localhost:8899";
config.pnl.depositCacheTtlSec = 300;
config.pnl.confirmTicks = 1;
updateGlobalSettings({
  takeProfitPct: 20, trailingTakeProfit: true, trailingTriggerPct: 2.5, trailingDropPct: 0.5,
  trailingProfitFloorPct: 0, outOfRangeBinsToClose: 10, outOfRangePumpWaitMinutes: 30,
});
let now = Date.now();
Date.now = () => now;
const address = "11111111111111111111111111111111";
const other = config.tokens.SOL;
const originalShares = 10n ** 30n;
const account = { shares: originalShares, balance: 1.04, deposits: 1, withdrawals: 0, signature: "entry" };
const accounts = new Map([[address, account], [other, { ...account, balance: 1 }]]);
let reads = 0;
let offline = false;

DLMM.getAllLbPairPositionsByUser = async () => new Map([["pool", {
  lbPair: { activeId: 150 },
  tokenX: { mint: { address: "token", decimals: 6 } },
  tokenY: { mint: { decimals: 9 } },
  lbPairPositionsData: [...accounts].map(([publicKey, row]) => ({
    publicKey,
    positionData: {
      totalXAmount: "0", totalYAmount: String(Math.round(row.balance * 1e9)),
      lowerBinId: 100, upperBinId: 200,
      positionBinData: [{ positionLiquidity: String(row.shares - 1n) }, { positionLiquidity: "1" }],
    },
  })),
}]]);
const signatures = async (key) => [{ signature: accounts.get(key.toString()).signature }];
pnl.getPnlConnection().getSignaturesForAddress = signatures;
globalThis.fetch = async (url) => {
  if (url.includes("/assets/search")) return Response.json([{ id: config.tokens.SOL, usdPrice: 100 }]);
  if (url.includes("/portfolio/open")) return Response.json({ pools: [] });
  assert.ok(url.includes("/positions/pool/pnl"));
  reads++;
  if (offline) return Response.json({}, { status: 503 });
  return Response.json({ positions: [...accounts].map(([positionAddress, row]) => ({
    positionAddress,
    allTimeDeposits: { total: { sol: String(row.deposits) } },
    allTimeWithdrawals: { total: { sol: String(row.withdrawals) } },
  })) });
};
async function poll(ms = 10_000) {
  now += ms;
  return (await pnl.computePositions(address)).positions;
}
const tracked = () => getTrackedPosition(address);
const evaluate = (position) => evaluateExitRule(position)?.signal ?? null;

const [initial] = await poll();
assert.ok(initial.pnl_sync_reason);
assert.equal(evaluate(initial), null);
const [ready] = await poll();
assert.equal(evaluate(ready), null);
assert.equal(tracked().peak_pnl_pct, 4);
assert.equal(tracked().trailing_active, true);
await poll();
assert.equal(reads, 2, "normal polls reuse the cache");

// A one-unit share change must invalidate the cache even with an unchanged
// signature. The indexer lags, first showing +104%, then a diluted +2%.
account.shares++;
account.balance = 2.04;
accounts.get(other).balance = 1.25;
const [spike, sibling] = await poll();
assert.equal(spike.pnl_pct, 104);
assert.equal(evaluate(spike), null);
assert.equal(evaluate(sibling), "TAKE_PROFIT");
assert.equal(evaluate({ ...ready, pnl_pct: 40 }), null, "late worker must not revive the old PnL");
assert.equal(tracked().peak_pnl_pct, 4);
assert.equal(tracked().last_pnl_pct, 4);
assert.equal(evaluate({ ...spike, active_bin: 99, in_range: false }), "STOP_LOSS");
assert.equal(evaluate({ ...spike, active_bin: 211, in_range: false }), "OOR_PUMP_FAR");
assert.equal(evaluate({ ...spike, active_bin: 201, in_range: false, minutes_out_of_range: 31 }), "OOR_PUMP_TIMEOUT");
pnl = await import("../tools/pnl.js?restart");
pnl.getPnlConnection().getSignaturesForAddress = signatures;
assert.equal(evaluate((await poll(60_000))[0]), null, "a timer alone cannot release an unindexed deposit");
account.deposits = 2;
assert.equal(evaluate((await poll())[0]), null);
assert.ok((await poll(500))[0].pnl_sync_reason);
const [settled] = await poll();
assert.equal(settled.pnl_sync_reason, null);
assert.equal(evaluate(settled), null);
assert.equal(tracked().peak_pnl_pct, 2);
assert.equal(tracked().trailing_active, false);

// A partial withdrawal can appear as either a small, still-profitable dip
// that would trip trailing, or a large temporary loss.
account.balance = 2.08;
assert.equal(evaluate((await poll())[0]), null);
assert.equal(tracked().peak_pnl_pct, 4);
account.signature = "withdraw";
account.shares -= 2n;
account.balance = 2.02;
const [dip] = await poll();
assert.equal(dip.pnl_pct, 1);
assert.equal(evaluate(dip), null);
account.balance = 1.08;
assert.equal(evaluate((await poll())[0]), null);
offline = true;
assert.ok((await poll())[0].pnl_sync_reason);
offline = false;
account.withdrawals = 1;
assert.equal(evaluate((await poll())[0]), null);
assert.equal(evaluate((await poll())[0]), null);
assert.equal(tracked().peak_pnl_pct, 4);
account.balance = 1.06;
assert.equal(evaluate((await poll())[0]), "TRAILING_TP");

// Indexer first: withdrawal credit with the old RPC balance looks profitable.
account.signature = "withdraw-again";
account.withdrawals = 1.5;
const [early] = await poll();
assert.equal(early.pnl_pct, 28);
assert.equal(evaluate(early), null);
account.shares--;
account.balance = 0.56;
assert.equal(evaluate((await poll())[0]), null);
assert.equal(evaluate((await poll())[0]), null);
account.balance = 0.95;
assert.equal(evaluate((await poll())[0]), "TAKE_PROFIT");

// Add and withdraw before either transaction is indexed. The partial
// history alone must not release a profit exit, even after a long delay.
account.shares += 5n;
account.balance = 1.95;
assert.ok((await poll())[0].pnl_sync_reason);
account.shares -= 2n;
account.balance = 1.45;
account.deposits = 3;
assert.match((await poll())[0].pnl_sync_reason, /penarikan/);
assert.match((await poll(90_000))[0].pnl_sync_reason, /penarikan/);
account.withdrawals = 2;
assert.ok((await poll())[0].pnl_sync_reason);
assert.equal((await poll())[0].pnl_sync_reason, null);

// Upgrade a bot with a peak recorded against its original, smaller deposit.
trackPosition({ position: address, pool: "pool", amount_sol: 1, origin: "manual" });
confirmPeak(address, 78, 1);
account.balance = 1.03;
assert.equal(evaluate((await poll())[0]), null);
const [upgraded] = await poll();
assert.equal(evaluate(upgraded), null);
assert.equal(tracked().peak_pnl_pct, 1);
assert.equal(tracked().trailing_active, false);

// A small addition crosses the trailing activation threshold but not fixed TP.
account.shares++;
account.signature = "small-add";
account.balance = 1.12;
const [smallSpike] = await poll();
assert.equal(smallSpike.pnl_pct, 4);
assert.equal(evaluate(smallSpike), null);
assert.equal(evaluate(smallSpike), null, "two consumers of one snapshot cannot confirm a spike");
assert.equal(tracked().peak_pnl_pct, 1);
assert.equal(tracked().trailing_active, false);
account.deposits = 3.09;
assert.equal(evaluate((await poll())[0]), null);
assert.equal(evaluate((await poll())[0]), null);
assert.equal(tracked().trailing_active, false);

// A signature-only update (e.g. fee claim) must not erase a valid peak.
account.balance = 1.22;
assert.equal(evaluate((await poll())[0]), null);
account.signature = "claim";
assert.ok((await poll())[0].pnl_sync_reason);
account.balance = 1.19;
assert.equal(evaluate((await poll())[0]), "TRAILING_TP");
assert.equal(evaluate({ ...upgraded, pnl_pct: 90 }), null);
console.log("liquidity guard: ok");
