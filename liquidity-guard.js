// Only the owner's shares are stable across swaps. Token balances, pool TVL
// and the current value of a bin are not evidence of a deposit or withdrawal.
export function positionShares(bins) {
  if (!Array.isArray(bins) || !bins.length) return null;
  let shares = 0n;
  for (const bin of bins) {
    const raw = bin?.positionLiquidity;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    shares += BigInt(raw);
  }
  return shares.toString();
}

const SETTLE_MS = 10_000;

// 'anchor' is the last pair of matching on-chain shares and indexed cash
// flows. Never advance it on a one-sided change, even if the API is slow.
export function nextLiquidityState(previous, sample, now) {
  const anchor = previous?.anchor;
  const revision = previous?.revision ?? 0;
  const hold = (reason, changes = {}) => ({
    anchor,
    revision: revision + 1,
    reason,
    since: now,
    capitalChanged: !!previous?.capitalChanged,
    initializing: previous?.initializing,
    waiting: previous?.waiting,
    ...changes,
  });

  if (!sample?.shares || sample.shares === "0" || !(sample.deposits > 0) ||
      !Number.isFinite(sample.deposits) || !Number.isFinite(sample.withdrawals) ||
      sample.withdrawals < 0) {
    return hold("Data likuiditas belum lengkap");
  }
  if (!anchor || anchor.unit !== sample.unit) {
    return hold("Memeriksa modal awal", { anchor: sample, initializing: true, capitalChanged: !!anchor });
  }

  const before = BigInt(anchor.shares);
  const after = BigInt(sample.shares);
  const deposited = sample.deposits > anchor.deposits;
  const withdrawn = sample.withdrawals > anchor.withdrawals;
  if (sample.deposits < anchor.deposits || sample.withdrawals < anchor.withdrawals) {
    return hold("Menunggu riwayat modal terbaru");
  }
  // An add followed by a withdrawal can look like just one net change.
  // Remember both directions while the indexer is catching up.
  const lastSeen = BigInt(previous.waiting?.shares ?? anchor.shares);
  const waiting = {
    shares: sample.shares,
    deposit: !!previous.waiting?.deposit || after > lastSeen,
    withdrawal: !!previous.waiting?.withdrawal || after < lastSeen,
  };
  if (waiting.deposit && !deposited) return hold("Menunggu data setoran", { waiting });
  if (waiting.withdrawal && !withdrawn) return hold("Menunggu data penarikan", { waiting });
  // The indexer can also get ahead of the RPC snapshot. On first adoption
  // the initial share reading may already include a not-yet-indexed change.
  if (after === before && deposited !== withdrawn && !previous.initializing && !previous.capitalChanged) {
    return hold("Menunggu likuiditas on-chain");
  }

  if (after !== before || deposited || withdrawn) {
    return hold("Menyinkronkan perubahan likuiditas", {
      anchor: sample, capitalChanged: true, waiting: null,
    });
  }
  if (sample.signature && sample.signature !== anchor.signature) {
    return hold("Memeriksa transaksi posisi", { anchor: sample });
  }
  if (!previous.reason || now - previous.since < SETTLE_MS) return previous;
  return { anchor: sample, revision: revision + 1, reason: null };
}
