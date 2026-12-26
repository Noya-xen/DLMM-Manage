import { Connection, PublicKey } from "@solana/web3.js";
import { createRequire } from "module";
import { config } from "../config.js";
import { log } from "../logger.js";
import { positionShares } from "../liquidity-guard.js";
import {
  getTrackedPosition,
  observePositionLiquidity,
  trackPosition,
  markOutOfRange,
  markInRange,
  minutesOutOfRange,
} from "../state.js";

const JUP_SEARCH = "https://datapi.jup.ag/v1/assets/search";
const METEORA_PNL = "https://dlmm.datapi.meteora.ag/positions";
const METEORA_PORTFOLIO = "https://dlmm.datapi.meteora.ag/portfolio/open";

let _DLMM = null;
const require = createRequire(import.meta.url);
async function loadDlmmSdk() {
  if (!_DLMM) {
    try {
      const mod = require("@meteora-ag/dlmm");
      _DLMM = mod.default || mod;
    } catch (cjsError) {
      log("pnl_warn", `DLMM CJS load failed; trying ESM build: ${cjsError.message}`);
      const mod = await import("@meteora-ag/dlmm");
      _DLMM = mod.default || mod;
    }
  }
  return _DLMM;
}

let _pnlConnection = null;
let _pnlConnectionUrl = null;
export function getPnlConnection() {
  if (!_pnlConnection || _pnlConnectionUrl !== config.pnl.rpcUrl) {
    _pnlConnectionUrl = config.pnl.rpcUrl;
    _pnlConnection = new Connection(_pnlConnectionUrl, "confirmed");
  }
  return _pnlConnection;
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function maybeNum(value) {
  if (value == null || value === "") return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

// Meteora has used a few naming variants for the fee/TVL metric across
// portfolio/PnL responses. Keep the normalization in one place so a missing
// primary field is not silently displayed as 0%.
export function readFeeTvl24h(value) {
  const candidates = [
    value?.feePerTvl24h,
    value?.fee_per_tvl_24h,
    value?.feeTvl24h,
    value?.fee_tvl_24h,
    value?.feeTvlRatio,
    value?.fee_tvl_ratio,
    value?.metrics?.feePerTvl24h,
    value?.metrics?.fee_per_tvl_24h,
    value?.stats?.feePerTvl24h,
    value?.stats?.fee_per_tvl_24h,
  ];
  for (const candidate of candidates) {
    const parsed = maybeNum(candidate);
    if (parsed != null) return parsed;
  }
  return null;
}

function round(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

function cleanSymbol(value) {
  const text = String(value || "").trim();
  if (!text || text === "?" || /^unknown$/i.test(text) || /^n\/a$/i.test(text)) return null;
  return text;
}

function cleanPairName(value) {
  const text = String(value || "").trim().replace(/\s+/g, "");
  if (!text || /^unknown$/i.test(text) || /^n\/a$/i.test(text)) return null;
  if (text.includes("?")) return null;
  return text.replace("/", "-");
}

function resolvePairName({ tracked, meteora, position }) {
  const trackedName = cleanPairName(tracked?.pool_name);
  if (trackedName) return trackedName;

  const meteoraName = cleanPairName(meteora?.name || meteora?.poolName);
  if (meteoraName) return meteoraName;

  const tokenX = cleanSymbol(meteora?.tokenX) || cleanSymbol(position.tokenXSymbol);
  const tokenY = cleanSymbol(meteora?.tokenY) || cleanSymbol(position.tokenYSymbol) || "SOL";
  if (tokenX) return `${tokenX}-${tokenY}`;

  const mint = cleanSymbol(position.baseMint?.slice?.(0, 8));
  return mint ? `${mint}-SOL` : `${position.pool?.slice?.(0, 8) || "UNKNOWN"}-SOL`;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

export function isPnlTickSuspicious({
  priceMissing = false,
  depositsMissing = false,
} = {}) {
  return !!priceMissing || !!depositsMissing;
}

export function isClosedPnlSuspicious({
  closedPnlPct,
  snapshotPnlPct = null,
  reason = "",
  maxDifferencePct = 15,
} = {}) {
  const closed = Number(closedPnlPct);
  if (!Number.isFinite(closed)) return true;
  const reasonText = String(reason || "").toLowerCase();
  const riskExit =
    reasonText.includes("stop loss") ||
    reasonText.includes("stop-loss") ||
    reasonText.includes("emergency") ||
    reasonText.includes("whale exit");
  if (!riskExit && closed <= -90) return true;

  const snapshot = Number(snapshotPnlPct);
  if (
    !riskExit &&
    Number.isFinite(snapshot) &&
    Math.abs(closed - snapshot) > Math.max(1, Number(maxDifferencePct) || 15)
  ) {
    return true;
  }
  return false;
}

export async function fetchDlmmPnlForPool(poolAddress, walletAddress) {
  const url = `${METEORA_PNL}/${poolAddress}/pnl?user=${walletAddress}&status=open&pageSize=100&page=1`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("pnl_api", `HTTP ${res.status} for pool ${poolAddress.slice(0, 8)}: ${body.slice(0, 120)}`);
      return {};
    }
    const data = await res.json();
    const positions = data.positions || data.data || [];
    const byAddress = {};
    for (const position of positions) {
      const address = position.positionAddress || position.address || position.position;
      if (address) byAddress[address] = position;
    }
    return byAddress;
  } catch (error) {
    log("pnl_api", `Fetch error for pool ${poolAddress.slice(0, 8)}: ${error.message}`);
    return {};
  }
}

async function fetchPoolFeeTvlForWallet(walletAddress) {
  try {
    const res = await fetch(`${METEORA_PORTFOLIO}?user=${walletAddress}`);
    if (!res.ok) return {};
    const data = await res.json();
    const feesByPool = {};
    for (const pool of data.pools || []) {
      const feeTvl = readFeeTvl24h(pool);
      if (pool.poolAddress && feeTvl != null) feesByPool[pool.poolAddress] = feeTvl;
    }
    return feesByPool;
  } catch (error) {
    log("pnl_api", `Portfolio yield fallback failed: ${error.message}`);
    return {};
  }
}

async function getJupiterPrices(mints) {
  const list = unique(mints.map((mint) => String(mint).trim()));
  if (!list.length) return {};
  try {
    const res = await fetch(`${JUP_SEARCH}?query=${list.join(",")}`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Jupiter ${res.status}`);
    const assets = await res.json();
    const prices = {};
    for (const asset of assets) prices[asset.id] = maybeNum(asset.usdPrice);
    return prices;
  } catch (error) {
    log("pnl_price", `Jupiter price fetch failed: ${error.message}`);
    return {};
  }
}

const _meteoraCache = new Map();
let _pollCount = 0;

async function getLatestSignature(connection, address) {
  try {
    const signatures = await connection.getSignaturesForAddress(new PublicKey(address), { limit: 1 });
    return signatures?.[0]?.signature ?? null;
  } catch {
    return null;
  }
}

async function getMeteoraData(connection, walletAddress, flatPositions) {
  const ttlMs = Math.max(0, Number(config.pnl.depositCacheTtlSec ?? 300)) * 1000;
  const positionsByPool = new Map();
  for (const position of flatPositions) {
    if (!positionsByPool.has(position.pool)) positionsByPool.set(position.pool, []);
    positionsByPool.get(position.pool).push(position);
  }

  const byPosition = {};
  await Promise.all([...positionsByPool.entries()].map(async ([pool, positions]) => {
    const cached = _meteoraCache.get(pool);
    await Promise.all(positions.map(async (position) => {
      position.signature = await getLatestSignature(connection, position.position);
    }));

    // A new signature may be visible before Meteora has indexed the deposit.
    // Keep fetching live totals for the entire time the position is syncing.
    const canReuse = cached && Date.now() - cached.at < ttlMs && positions.every(({ position, shares, signature }) => {
      const guard = getTrackedPosition(position)?.pnl_liquidity;
      return signature && cached.byPosition[position] && guard && !guard.reason &&
        guard.anchor?.signature === signature && guard.anchor.shares === shares;
    });
    const data = canReuse ? cached.byPosition : await fetchDlmmPnlForPool(pool, walletAddress);
    if (!canReuse) {
      _meteoraCache.set(pool, { at: Date.now(), byPosition: data });
    }
    for (const { position } of positions) byPosition[position] = data[position] || null;
  }));
  return byPosition;
}

function mapEntries(map) {
  return map instanceof Map ? [...map.entries()] : Object.entries(map || {});
}

function buildPosition(position, prices, solUsd, meteora, solMode, poolFeeTvl24h = null) {
  const priceX = position.baseMint ? (prices[position.baseMint] ?? 0) : 0;
  const xHuman = safeNum(position.xRaw) / 10 ** position.decX;
  const yHuman = safeNum(position.yRaw) / 10 ** position.decY;
  const balancesUsd = xHuman * priceX + yHuman * (solUsd ?? 0);
  const balancesSol = solUsd ? balancesUsd / solUsd : yHuman;

  const feeXHuman = safeNum(position.feeXRaw) / 10 ** position.decX;
  const feeYHuman = safeNum(position.feeYRaw) / 10 ** position.decY;
  const claimableUsd = feeXHuman * priceX + feeYHuman * (solUsd ?? 0);
  const claimableSol = solUsd ? claimableUsd / solUsd : feeYHuman;

  const depositsUsd = safeNum(meteora?.allTimeDeposits?.total?.usd);
  const depositsSol = safeNum(meteora?.allTimeDeposits?.total?.sol);
  const withdrawalsUsd = safeNum(meteora?.allTimeWithdrawals?.total?.usd);
  const withdrawalsSol = safeNum(meteora?.allTimeWithdrawals?.total?.sol);
  const claimedUsd = safeNum(meteora?.allTimeFees?.total?.usd);
  const claimedSol = safeNum(meteora?.allTimeFees?.total?.sol);
  // Prefer the pool-level metric because this is the yield Meteora shows in
  // the open portfolio. Fall back to the position PnL metric when portfolio
  // data is unavailable.
  const feePerTvl24h = poolFeeTvl24h != null
    ? poolFeeTvl24h
    : readFeeTvl24h(meteora);

  const pnlUsd = balancesUsd + withdrawalsUsd + claimableUsd + claimedUsd - depositsUsd;
  const pnlSol = balancesSol + withdrawalsSol + claimableSol + claimedSol - depositsSol;
  const pnlPctUsd = depositsUsd > 0 ? (pnlUsd / depositsUsd) * 100 : 0;
  const pnlPctSol = depositsSol > 0 ? (pnlSol / depositsSol) * 100 : 0;
  const pnlPct = solMode ? pnlPctSol : pnlPctUsd;

  const reportedPct = solMode ? maybeNum(meteora?.pnlSolPctChange) : maybeNum(meteora?.pnlPctChange);
  const pnlPctDiff = reportedPct != null ? Math.abs(pnlPct - reportedPct) : null;
  const holdsTokenX = xHuman > 0 || feeXHuman > 0;
  const priceMissing = !(solUsd > 0) || (holdsTokenX && !!position.baseMint && !(priceX > 0));
  const depositsMissing = (solMode ? depositsSol : depositsUsd) <= 0;
  const pnlPctSuspicious = isPnlTickSuspicious({
    priceMissing,
    depositsMissing,
  });

  if (pnlPctSuspicious || pnlPctDiff != null) {
    const label = pnlPctSuspicious ? "suspicious tick" : "pnl diff diagnostic";
    log("pnl_warn", `${position.position.slice(0, 8)} ${label} - priceMissing=${priceMissing} depositsMissing=${depositsMissing} pnlDiff=${pnlPctDiff ?? "n/a"}`);
  }

  const inRange = position.active != null && position.lower != null && position.upper != null
    ? position.active >= position.lower && position.active <= position.upper
    : (meteora ? !meteora.isOutOfRange : true);
  if (inRange) markInRange(position.position);
  else markOutOfRange(position.position);

  let tracked = getTrackedPosition(position.position);
  if (!tracked && config.runtime?.manualPositionAdoptionEnabled && position.lower != null && position.upper != null) {
    const pair = resolvePairName({ tracked: null, meteora, position });
    const depositSol = depositsSol > 0 ? depositsSol : Math.max(0, yHuman);
    const depositUsd = depositsUsd > 0 ? depositsUsd : Math.max(0, balancesUsd);
    const createdAt = meteora?.createdAt
      ? new Date(Number(meteora.createdAt) * 1000).toISOString()
      : null;
    trackPosition({
      position: position.position,
      pool: position.pool,
      pool_name: pair,
      base_mint: position.baseMint || null,
      strategy: "manual",
      bin_range: { min: position.lower, max: position.upper, active: position.active },
      amount_sol: depositSol,
      amount_x: xHuman,
      active_bin: position.active,
      bin_step: null,
      volatility: null,
      fee_tvl_ratio: feePerTvl24h,
      organic_score: null,
      initial_value_usd: depositUsd || null,
      initial_tvl: null,
      initial_mcap: null,
      initial_volume: null,
      range_policy: "manual_adopted",
      signal_snapshot: null,
      deployed_at: createdAt,
      origin: "manual",
      event_action: "adopt",
    });
    tracked = getTrackedPosition(position.position);
  }
  const ageFromState = tracked?.deployed_at
    ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
    : null;
  const ageMinutes = meteora?.createdAt
    ? Math.floor((Date.now() - meteora.createdAt * 1000) / 60000)
    : ageFromState;

  const unit = solMode ? "sol" : "usd";
  const withdrawals = meteora?.allTimeWithdrawals?.total;
  const liquidity = observePositionLiquidity(position.position, {
    shares: position.shares,
    signature: position.signature,
    unit,
    deposits: maybeNum(meteora?.allTimeDeposits?.total?.[unit]),
    withdrawals: maybeNum(withdrawals?.[unit]) ?? (maybeNum(withdrawals?.usd) === 0 ? 0 : null),
  });
  return {
    position: position.position,
    pool: position.pool,
    pair: resolvePairName({ tracked, meteora, position }),
    base_mint: position.baseMint,
    lower_bin: position.lower ?? tracked?.bin_range?.min ?? null,
    upper_bin: position.upper ?? tracked?.bin_range?.max ?? null,
    active_bin: position.active ?? tracked?.bin_range?.active ?? null,
    in_range: inRange,
    unclaimed_fees_usd: round(solMode ? claimableSol : claimableUsd),
    unclaimed_fees_true_usd: round(claimableUsd),
    total_value_usd: round(solMode ? balancesSol : balancesUsd),
    total_value_true_usd: round(balancesUsd),
    collected_fees_usd: round(solMode ? claimedSol : claimedUsd),
    collected_fees_true_usd: round(claimedUsd),
    pnl_usd: round(solMode ? pnlSol : pnlUsd),
    pnl_true_usd: round(pnlUsd),
    pnl_pct: round(pnlPct, 2),
    pnl_pct_derived: round(pnlPct, 2),
    pnl_pct_diff: pnlPctDiff != null ? round(pnlPctDiff, 2) : null,
    ...liquidity,
    pnl_pct_suspicious: pnlPctSuspicious || liquidity.pnl_pct_suspicious,
    fee_per_tvl_24h: feePerTvl24h != null ? round(feePerTvl24h, 2) : null,
    age_minutes: ageMinutes,
    minutes_out_of_range: minutesOutOfRange(position.position),
    instruction: tracked?.instruction ?? null,
  };
}

export async function computePositions(walletAddress) {
  const solMode = !!config.management?.solMode;
  const connection = getPnlConnection();
  const DLMM = await loadDlmmSdk();
  const map = await DLMM.getAllLbPairPositionsByUser(connection, new PublicKey(walletAddress));

  _pollCount++;
  if (_pollCount % 20 === 1) {
    const count = mapEntries(map).reduce(
      (sum, [, info]) => sum + (info?.lbPairPositionsData?.length ?? 0),
      0,
    );
    log("pnl_tick", `poller alive - ${count} position(s) tracked (tick #${_pollCount})`);
  }

  const flat = [];
  for (const [pool, info] of mapEntries(map)) {
    const decX = info?.tokenX?.mint?.decimals ?? 9;
    const decY = info?.tokenY?.mint?.decimals ?? 9;
    const baseMint = info?.tokenX?.mint?.address?.toString?.() ?? null;
    const tokenXSymbol = info?.tokenX?.mint?.symbol || info?.tokenX?.symbol || null;
    const tokenYSymbol = info?.tokenY?.mint?.symbol || info?.tokenY?.symbol || null;
    const active = info?.lbPair?.activeId ?? null;
    for (const item of info?.lbPairPositionsData || []) {
      const data = item.positionData || {};
      flat.push({
        position: item.publicKey.toString(),
        shares: positionShares(data.positionBinData),
        pool,
        baseMint,
        tokenXSymbol,
        tokenYSymbol,
        decX,
        decY,
        active,
        lower: data.lowerBinId ?? null,
        upper: data.upperBinId ?? null,
        xRaw: data.totalXAmount,
        yRaw: data.totalYAmount,
        feeXRaw: data.feeX?.toString?.() ?? data.feeX ?? 0,
        feeYRaw: data.feeY?.toString?.() ?? data.feeY ?? 0,
      });
    }
  }

  if (flat.length === 0) {
    return { wallet: walletAddress, total_positions: 0, positions: [], source: "rpc" };
  }

  const [prices, meteoraByPosition, poolFeesByPool] = await Promise.all([
    getJupiterPrices([config.tokens.SOL, ...flat.map((position) => position.baseMint)]),
    getMeteoraData(connection, walletAddress, flat),
    fetchPoolFeeTvlForWallet(walletAddress),
  ]);
  const solUsd = prices[config.tokens.SOL] ?? null;
  const positions = flat.map((position) => buildPosition(
    position,
    prices,
    solUsd,
    meteoraByPosition[position.position],
    solMode,
    poolFeesByPool[position.pool] ?? null,
  ));
  return { wallet: walletAddress, total_positions: positions.length, positions, source: "rpc" };
}
