import { getAllPerformanceRecords } from "./lessons.js";
import { getDailyWalletRecords, jakartaDateKey, jakartaMonthKey } from "./wallet-history.js";
import { getExternalActivity } from "./wallet-activity.js";

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function sol(value) {
  const n = number(value);
  return `◎${n >= 0 ? "+" : ""}${n.toFixed(4)}`;
}

function monthLabel(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const label = new Intl.DateTimeFormat("id-ID", { month: "long" }).format(new Date(Date.UTC(year, monthNumber - 1, 1)));
  return `${label[0].toUpperCase()}${label.slice(1)} ${year}`;
}

function recordDate(record) {
  return record.recorded_at ? jakartaDateKey(new Date(record.recorded_at)) : null;
}

function closeRecordsForMonth(month) {
  return getAllPerformanceRecords().filter((record) => recordDate(record)?.startsWith(month));
}

function externalSummaryForDay(events) {
  const solIn = events.filter((event) => event.sol_delta > 0).reduce((sum, event) => sum + event.sol_delta, 0);
  const solOut = events.filter((event) => event.sol_delta < 0).reduce((sum, event) => sum + event.sol_delta, 0);
  const tokenMap = new Map();
  for (const event of events) {
    for (const token of event.tokens || []) {
      const current = tokenMap.get(token.mint) || 0;
      tokenMap.set(token.mint, current + number(token.amount));
    }
  }
  return { solIn, solOut, tokenMap };
}

export function buildMonthlySolReport(date = new Date()) {
  const month = jakartaMonthKey(date);
  const walletDays = getDailyWalletRecords({ month });
  const closeRecords = closeRecordsForMonth(month);
  const external = getExternalActivity({ month });
  const closeByDay = new Map();
  for (const record of closeRecords) {
    const day = recordDate(record);
    if (!day) continue;
    closeByDay.set(day, (closeByDay.get(day) || 0) + number(record.pnl_sol));
  }
  const externalByDay = new Map();
  for (const event of external) {
    const rows = externalByDay.get(event.date_wib) || [];
    rows.push(event);
    externalByDay.set(event.date_wib, rows);
  }

  const days = [...new Set([
    ...walletDays.map((row) => row.date),
    ...closeByDay.keys(),
    ...externalByDay.keys(),
  ])].sort();
  const walletByDay = new Map(walletDays.map((row) => [row.date, row]));
  const daily = days.map((day) => {
    const wallet = walletByDay.get(day);
    const ext = externalSummaryForDay(externalByDay.get(day) || []);
    const closePnl = closeByDay.get(day) || 0;
    return {
      day,
      openingSol: wallet?.opening_sol ?? null,
      closingSol: wallet?.closing_sol ?? null,
      walletGrowth: wallet?.wallet_growth_sol ?? null,
      closePnl,
      externalIn: ext.solIn,
      externalOut: ext.solOut,
      externalNet: ext.solIn + ext.solOut,
      tokenMap: ext.tokenMap,
      partial: wallet?.partial_day ?? true,
    };
  });

  const totalClosePnl = closeRecords.reduce((sum, record) => sum + number(record.pnl_sol), 0);
  const firstWalletDay = walletDays[0] || null;
  const lastWalletDay = walletDays.at(-1) || null;
  const totalWalletGrowth = firstWalletDay && lastWalletDay
    ? number(lastWalletDay.closing_sol) - number(firstWalletDay.opening_sol)
    : daily.reduce((sum, row) => sum + number(row.walletGrowth), 0);
  const totalExternalIn = daily.reduce((sum, row) => sum + row.externalIn, 0);
  const totalExternalOut = daily.reduce((sum, row) => sum + row.externalOut, 0);
  const reconciliation = totalWalletGrowth - totalClosePnl - totalExternalIn - totalExternalOut;
  const tokenTotals = new Map();
  for (const row of daily) {
    for (const [mint, amount] of row.tokenMap.entries()) tokenTotals.set(mint, (tokenTotals.get(mint) || 0) + amount);
  }

  const lines = [`Monthly SOL Records - ${monthLabel(month)}`, "", "Date | Close PnL | SOL awal → akhir | Δ wallet | External SOL"]; 
  for (const row of daily) {
    const wallet = row.openingSol == null ? "? → ?" : `◎${row.openingSol.toFixed(4)} → ◎${row.closingSol.toFixed(4)}`;
    const growth = row.walletGrowth == null ? "?" : sol(row.walletGrowth);
    const externalText = `${row.externalIn >= 0 ? "+" : ""}${row.externalIn.toFixed(4)} / ${row.externalOut.toFixed(4)}`;
    lines.push(`${row.day}${row.partial ? "*" : ""} | ${sol(row.closePnl)} | ${wallet} | ${growth} | ◎${externalText}`);
  }
  lines.push(
    "",
    `Total close PnL: ${sol(totalClosePnl)}`,
    `Total wallet growth: ${sol(totalWalletGrowth)}`,
    `External inflow: ${sol(totalExternalIn)}`,
    `External outflow: ${sol(totalExternalOut)}`,
    `Reconciliation difference: ${sol(reconciliation)}`,
  );
  if (tokenTotals.size) {
    lines.push("", "External token activity:");
    for (const [mint, amount] of tokenTotals.entries()) {
      lines.push(`${mint.slice(0, 8)}...: ${amount >= 0 ? "+" : ""}${amount}`);
    }
  }
  lines.push("", "* Partial day: wallet snapshot coverage is incomplete.");
  return lines.join("\n");
}

export function buildDailyBriefing(date = new Date()) {
  const day = jakartaDateKey(date);
  const month = day.slice(0, 7);
  const report = buildMonthlySolReport(date);
  const closePnl = closeRecordsForMonth(month)
    .filter((record) => recordDate(record) === day)
    .reduce((sum, record) => sum + number(record.pnl_sol), 0);
  return [`Daily SOL Briefing - ${day}`, `Close PnL today: ${sol(closePnl)}`, "", report].join("\n");
}
