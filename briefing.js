import { getAllPerformanceRecords } from "./lessons.js";
import { getDailyWalletRecords, jakartaDateKey, jakartaMonthKey } from "./wallet-history.js";

function sol(value, signed = true) {
  if (value == null) return "—";
  const amount = Number(value.toFixed(4));
  return `◎${signed && amount >= 0 ? "+" : ""}${amount.toFixed(4)}`;
}

function monthLabel(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const label = new Intl.DateTimeFormat("id-ID", { month: "long", timeZone: "UTC" })
    .format(new Date(Date.UTC(year, monthNumber - 1, 1)));
  return `${label[0].toUpperCase()}${label.slice(1)} ${year}`;
}

function shortDay(day) {
  return new Intl.DateTimeFormat("id-ID", { timeZone: "UTC", day: "2-digit", month: "short" })
    .format(new Date(`${day}T00:00:00Z`)).replace(".", "");
}

// Position PnL is a separate metric. Never add it to the wallet balance.
function closePnlByDay(month) {
  const days = new Map();
  for (const record of getAllPerformanceRecords()) {
    if (record.ledger_type && record.ledger_type !== "close") continue;
    if (!record.recorded_at) continue;
    const at = new Date(record.recorded_at);
    if (!Number.isFinite(at.getTime())) continue;
    const day = jakartaDateKey(at);
    if (!day.startsWith(month)) continue;
    const entry = days.get(day) || { total: null, missing: false };
    if (record.pnl_sol == null || record.pnl_sol === "" || !Number.isFinite(Number(record.pnl_sol))) {
      entry.missing = true;
    } else {
      entry.total = (entry.total ?? 0) + Number(record.pnl_sol);
    }
    days.set(day, entry);
  }
  return days;
}

function pnlLabel(entry) {
  return sol(entry ? entry.total : 0) + (entry?.missing ? "*" : "");
}

const PNL_NOTE = "* Hanya PnL posisi yang memiliki data SOL yang dijumlahkan.";
const SNAPSHOT_NOTE = "Perubahan saldo memerlukan minimal dua snapshot.";

export function buildMonthlySolReport(date = new Date()) {
  const month = jakartaMonthKey(date);
  const wallets = getDailyWalletRecords({ month });
  const walletByDay = new Map(wallets.map(row => [row.date, row]));
  const closes = closePnlByDay(month);
  const days = [...new Set([...walletByDay.keys(), ...closes.keys()])].sort();
  const total = { total: closes.size ? null : 0, missing: false };
  for (const entry of closes.values()) {
    if (entry.total != null) total.total = (total.total ?? 0) + entry.total;
    total.missing ||= entry.missing;
  }

  // A month can include balance changes between the last and first
  // snapshots of adjacent days. Use its two endpoints directly.
  const first = wallets[0];
  const last = wallets.at(-1);
  const growth = first && Date.parse(first.first_at) < Date.parse(last.last_at)
    ? Number((last.closing_sol - first.opening_sol).toFixed(9))
    : null;
  const lines = [
    "📅 MONTHLY SOL RECORDS",
    monthLabel(month),
    "━━━━━━━━━━━━━━━━━━",
    "",
    "Date | Close PnL | Wallet Δ",
  ];
  for (const day of days) {
    lines.push(`${shortDay(day)} | ${pnlLabel(closes.get(day))} | ${sol(walletByDay.get(day)?.wallet_growth_sol)}`);
  }
  lines.push(
    "",
    `💰 Total close PnL: ${pnlLabel(total)}`,
    `👛 Total wallet growth: ${sol(growth)}`,
  );
  if (total.missing) lines.push(PNL_NOTE);
  if (growth == null || days.some(day => walletByDay.get(day)?.wallet_growth_sol == null)) lines.push(SNAPSHOT_NOTE);
  return lines.join("\n");
}

export function buildDailyBriefing(date = new Date()) {
  const day = jakartaDateKey(date);
  const month = day.slice(0, 7);
  const wallet = getDailyWalletRecords({ month }).find(row => row.date === day);
  const close = closePnlByDay(month).get(day);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit",
  }).format(date);
  const lines = [
    "📊 DAILY SOL BRIEFING",
    `${day} | ${time} WIB`,
    "━━━━━━━━━━━━━━━━━━",
    "",
    "💰 CLOSED LP PnL",
    pnlLabel(close),
    "",
    "👛 WALLET SOL",
    `Awal:  ${sol(wallet?.opening_sol, false)}`,
    `Terbaru: ${sol(wallet?.closing_sol, false)}`,
    `Perubahan: ${sol(wallet?.wallet_growth_sol)}`,
  ];
  if (close?.missing) lines.push(PNL_NOTE);
  if (wallet?.wallet_growth_sol == null) lines.push(SNAPSHOT_NOTE);
  return lines.join("\n");
}
