import { randomUUID } from "node:crypto";
import { getCloseCandidates } from "./tools/dlmm.js";
import { config } from "./config.js";
import { redactStructured } from "./logger.js";
import { getWalletBalances } from "./tools/wallet.js";
import { getTrackedPosition } from "./state.js";
import { getFreshPositions, runManagementCycle, isManagementBusy, positionPnlLabel } from "./manager.js";
import { executeBotClose, executeBotClaim } from "./execution.js";
import { getFlipsStatus } from "./flips.js";
import { runSwapRecovery } from "./recovery.js";
import { buildDailyBriefing, buildMonthlySolReport } from "./briefing.js";
import {
  sendMessage,
  sendMessageWithButtons,
  editMessageWithButtons,
  answerCallbackQuery,
  isEnabled as telegramEnabled,
} from "./telegram.js";
import {
  getManagerSettings,
  getEffectivePositionSettings,
  updateGlobalSettings,
  updateGlobalFlips,
  updatePositionSettings,
  setPositionStrategy,
} from "./manager-settings.js";

const SEP = "━━━━━━━━━━━━━━━━━━";
const pendingInputs = new Map();

function fmt(value, decimals = 4) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(decimals).replace(/\.?0+$/, "") : "?";
}

function unit() {
  return config.management.solMode ? "◎" : "$";
}

function mode() {
  return process.env.DRY_RUN === "true" ? "DRY RUN" : "LIVE";
}

function positionStatus(position) {
  return position.in_range === true ? "🟢 IN RANGE" : `🔴 OOR ${position.minutes_out_of_range ?? 0}m`;
}

function entryLabel(position) {
  const tracked = getTrackedPosition(position.position);
  if (!tracked?.deployed_at) return "?";
  return new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(tracked.deployed_at));
}

function ageLabel(position) {
  const minutes = Number(position.age_minutes);
  if (!Number.isFinite(minutes)) return "?";
  if (minutes < 60) return `${Math.max(0, Math.round(minutes))}m`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function sortPositions(positions) {
  return [...positions].sort((a, b) => {
    const ta = new Date(getTrackedPosition(a.position)?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
    const tb = new Date(getTrackedPosition(b.position)?.deployed_at || 0).getTime() || Number.MAX_SAFE_INTEGER;
    return ta - tb || String(a.position).localeCompare(String(b.position));
  }).map((position, index) => ({ ...position, display_index: index + 1 }));
}

async function freshPositions() {
  return sortPositions(await getFreshPositions());
}

function findPosition(positions, index) {
  const number = Number(index);
  return Number.isInteger(number) && number > 0 ? positions[number - 1] || null : null;
}

function dashboardButtons() {
  return [
    [{ text: "📊 Positions", callback_data: "ui:positions" }, { text: "⚙️ Settings", callback_data: "ui:settings" }],
    [{ text: "🔁 Strategy", callback_data: "ui:strategy" }, { text: "🔴 Close", callback_data: "ui:close" }],
    [{ text: "💰 Balance", callback_data: "ui:balance" }, { text: "📈 Reports", callback_data: "ui:reports" }],
    [{ text: "🔄 Refresh", callback_data: "ui:home" }, { text: "ℹ️ Help", callback_data: "ui:help" }],
  ];
}

function backRow(callback = "ui:home") {
  return [{ text: "⬅️ Back", callback_data: callback }];
}

function dashboardText(wallet, positions) {
  const tokens = (wallet.tokens || [])
    .filter((token) => token.symbol && token.symbol !== "SOL" && Number(token.balance) > 0)
    .slice(0, 4)
    .map((token) => `${token.symbol}: ${fmt(token.balance, 4)}`);
  const totalValue = positions.reduce((sum, position) => sum + (Number(position.total_value_usd) || 0), 0);
  const totalPnl = positions.reduce((sum, position) => sum + (Number(position.pnl_usd) || 0), 0);
  const settings = getManagerSettings().global;
  const walletAddress = wallet.wallet ? `${wallet.wallet.slice(0, 6)}...${wallet.wallet.slice(-4)}` : "not configured";
  return [
    "⚡ DLMM MANAGER",
    SEP,
    `👛 Wallet: ${walletAddress}`,
    "",
    "💰 Balance",
    `SOL: ${fmt(wallet.sol, 6)}`,
    `USDC: ${fmt(wallet.usdc, 4)}`,
    ...(tokens.length ? tokens : ["Token: none detected"]),
    "",
    "📊 Portfolio",
    `Positions: ${positions.length}`,
    `Value: ${unit()}${fmt(totalValue)}`,
    positions.some((p) => p.pnl_sync_reason) ? "PnL: ⏳ Sinkronisasi" : `PnL: ${unit()}${fmt(totalPnl)}`,
    "",
    `🟢 Manager: ${mode()}`,
    `🔁 FLIPS: ${settings.flips.enabled ? "ACTIVE" : "INACTIVE"}`,
    SEP,
  ].join("\n");
}

function positionCard(position, index = position.display_index, includeActions = false) {
  const settings = getEffectivePositionSettings(position.position);
  const flips = getFlipsStatus(position);
  const range = position.lower_bin != null && position.upper_bin != null
    ? `${position.lower_bin} → ${position.upper_bin}`
    : "unavailable";
  const lines = [
    `${positionStatus(position)} #${index} ${position.pair || "Unknown-SOL"}`,
    SEP,
    `📍 Position: ${position.position.slice(0, 8)}...`,
    `⏱ Age: ${ageLabel(position)} | Entry: ${entryLabel(position)}`,
    `💰 Value: ${unit()}${fmt(position.total_value_usd)}`,
    `💸 Unclaimed: ${unit()}${fmt(position.unclaimed_fees_usd)}`,
    `📈 PnL: ${positionPnlLabel(position)} | Yield: ${fmt(position.fee_per_tvl_24h, 2)}%`,
    ...(position.pnl_sync_reason ? [`⏸ TP & trailing ditunda • ${position.pnl_sync_reason}`] : []),
    `📏 Range: ${range} | Active: ${position.active_bin ?? "?"} | ${flips.rangeProgress == null ? "?" : `${fmt(flips.rangeProgress, 1)}%`}`,
    `🎯 TP: ${fmt(settings.takeProfitPct, 2)}% | 📉 Trail: ${settings.trailingTakeProfit ? `${fmt(settings.trailingDropPct, 2)}%` : "OFF"}`,
    `🔁 Strategy: ${settings.strategy.toUpperCase()}`,
  ];
  if (flips.enabled) {
    const next = flips.nextTimerAt ? new Date(flips.nextTimerAt).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit" }) : "?";
    lines.push(`🔁 FLIPS range: ${flips.rangeProgress == null ? "?" : `${fmt(flips.rangeProgress, 1)}%`} / ${fmt(flips.rangeTriggerPct, 1)}%`);
    lines.push(`⏰ Next timer: ${next}`);
    if (flips.pendingAdd) lines.push(`⚠️ Retry pending: ${flips.retries}/${flips.maxRetries}`);
  }
  if (includeActions) lines.push(SEP);
  return lines.join("\n");
}

async function render(message, text, keyboard) {
  if (message?.isCallback && message.messageId) {
    return editMessageWithButtons(text, message.messageId, keyboard);
  }
  return sendMessageWithButtons(text, keyboard);
}

async function showHome(message) {
  const [wallet, positions] = await Promise.all([getWalletBalances({ force: true }), freshPositions()]);
  return render(message, dashboardText(wallet, positions), dashboardButtons());
}

async function showPositions(message) {
  const positions = await freshPositions();
  const text = positions.length
    ? ["📊 OPEN POSITIONS", SEP, "Pilih posisi untuk melihat detail:", "", positions.map((p) => `${p.display_index}. ${p.pair || "Unknown-SOL"} | ${positionStatus(p)} | PnL ${positionPnlLabel(p)}`).join("\n")].join("\n")
    : ["📊 OPEN POSITIONS", SEP, "Tidak ada posisi terbuka."].join("\n");
  const buttons = positions.map((position) => [{ text: `${position.display_index}. ${position.pair || "Position"}`, callback_data: `ui:pos:${position.display_index}` }]);
  buttons.push([{ text: "🔄 Refresh", callback_data: "ui:positions" }, { text: "⬅️ Back", callback_data: "ui:home" }]);
  return render(message, text, buttons);
}

async function showPosition(message, index) {
  const positions = await freshPositions();
  const position = findPosition(positions, index);
  if (!position) return render(message, "❌ Posisi tidak ditemukan.", backRow("ui:positions"));
  const buttons = [
    [{ text: "🎯 Take Profit", callback_data: `ui:pos_tp:${index}` }, { text: "📉 Trailing TP", callback_data: `ui:pos_trail:${index}` }],
    [{ text: "🔁 FLIPS", callback_data: `ui:pos_flips:${index}` }, { text: "💰 Claim Fee", callback_data: `ui:pos_claim:${index}` }],
    [{ text: "🔴 Close", callback_data: `ui:close_ask:${position.position}` }],
    [{ text: "⬅️ Back", callback_data: "ui:positions" }],
  ];
  return render(message, positionCard(position, index, true), buttons);
}

function settingsText() {
  const global = getManagerSettings().global;
  return [
    "⚙️ GLOBAL SETTINGS",
    SEP,
    `🎯 Take Profit: ${fmt(global.takeProfitPct, 2)}%`,
    `📉 Trailing TP: ${global.trailingTakeProfit ? "ACTIVE" : "OFF"}`,
    `   Trigger: ${fmt(global.trailingTriggerPct, 2)}%` ,
    `   Drop: ${fmt(global.trailingDropPct, 2)}%`,
    `🔴 OOR Dump: IMMEDIATE SL`,
    `🔁 Default Strategy: ${global.defaultStrategy.toUpperCase()}`,
    "",
    `FLIPS: ${global.flips.enabled ? "ACTIVE" : "INACTIVE"}`,
    `Range Trigger: below ${fmt(global.flips.rangeTriggerPct, 1)}%`,
    `Time Interval: ${fmt(global.flips.intervalHours, 2)}h`,
    `Curve: ${global.flips.curveStrategy.toUpperCase()}`,
    SEP,
  ].join("\n");
}

function settingsButtons() {
  const global = getManagerSettings().global;
  return [
    [{ text: `🎯 TP: ${fmt(global.takeProfitPct, 2)}%`, callback_data: "ui:input:tp" }],
    [{ text: `📉 Trigger: ${fmt(global.trailingTriggerPct, 2)}%`, callback_data: "ui:input:trail_trigger" }, { text: `📉 Drop: ${fmt(global.trailingDropPct, 2)}%`, callback_data: "ui:input:trail_drop" }],
    [{ text: global.trailingTakeProfit ? "⏸ Disable Trailing" : "▶️ Enable Trailing", callback_data: "ui:set:trail_toggle" }],
    [{ text: `📏 OOR bins: ${global.outOfRangeBinsToClose}`, callback_data: "ui:input:oor_bins" }, { text: `⏱ OOR wait: ${global.outOfRangePumpWaitMinutes}m`, callback_data: "ui:input:oor_wait" }],
    [{ text: "🔁 Toggle FLIPS", callback_data: "ui:set:flips_toggle" }],
    [{ text: `📏 Range: ${fmt(global.flips.rangeTriggerPct, 1)}%`, callback_data: "ui:input:range" }, { text: `⏰ Time: ${fmt(global.flips.intervalHours, 2)}h`, callback_data: "ui:input:time" }],
    [{ text: "⬅️ Back", callback_data: "ui:home" }],
  ];
}

async function showSettings(message) {
  return render(message, settingsText(), settingsButtons());
}

function inputSessionKey(message) {
  return String(message?.chat?.id ?? message?.from?.id ?? "default");
}

const NUMBER_INPUTS = {
  tp: { title: "TAKE PROFIT", label: "Take Profit", unit: "%", min: 0.01, max: 1000, example: "20" },
  trail_trigger: { title: "TRAILING TRIGGER", label: "Trailing trigger", unit: "%", min: 0.01, max: 1000, example: "2.5" },
  trail_drop: { title: "TRAILING DROP", label: "Trailing drop", unit: "%", min: 0.01, max: 1000, example: "0.5" },
  range: { title: "FLIPS RANGE", label: "FLIPS range trigger", unit: "%", min: 0.01, max: 99.99, example: "50" },
  time: { title: "FLIPS TIME", label: "FLIPS time interval", unit: "jam", min: 0.01, max: 168, example: "5" },
  oor_bins: { title: "OOR BINS", label: "OOR pump bin distance", unit: "bin", min: 0, max: 1000, integer: true, example: "10" },
  oor_wait: { title: "OOR WAIT", label: "OOR pump wait", unit: "menit", min: 1, max: 10080, integer: true, example: "30" },
};

function currentInputValue(kind, positionAddress = null) {
  const settings = positionAddress ? getEffectivePositionSettings(positionAddress) : getManagerSettings().global;
  if (kind === "tp") return settings.takeProfitPct;
  if (kind === "trail_trigger") return settings.trailingTriggerPct;
  if (kind === "trail_drop") return settings.trailingDropPct;
  if (kind === "range") return settings.flips.rangeTriggerPct;
  if (kind === "time") return settings.flips.intervalHours;
  if (kind === "oor_bins") return settings.outOfRangeBinsToClose;
  if (kind === "oor_wait") return settings.outOfRangePumpWaitMinutes;
  return null;
}

function inputPrompt(kind, positionAddress = null, positionLabel = null) {
  const spec = NUMBER_INPUTS[kind];
  const current = currentInputValue(kind, positionAddress);
  const scope = positionLabel ? `Position ${positionLabel}` : "Global settings";
  return [
    `✏️ INPUT ${spec.title}`,
    SEP,
    `Scope: ${scope}`,
    `Current: ${fmt(current, 2)} ${spec.unit}`,
    "",
    `Kirim angka untuk ${spec.label}.`,
    `Contoh: ${spec.example}`,
    spec.integer ? "Gunakan bilangan bulat." : "Angka desimal diperbolehkan.",
    `Batas: ${spec.min} sampai ${spec.max} ${spec.unit}.`,
    "",
    "Ketik /cancel untuk membatalkan.",
    SEP,
  ].join("\n");
}

async function requestNumberInput(message, kind, { positionAddress = null, positionIndex = null, backCallback = "ui:settings" } = {}) {
  if (!NUMBER_INPUTS[kind]) return showSettings(message);
  pendingInputs.set(inputSessionKey(message), { kind, positionAddress, positionIndex, backCallback });
  return render(message, inputPrompt(kind, positionAddress, positionIndex ? `#${positionIndex}` : null), [[{ text: "❌ Cancel", callback_data: backCallback }]]);
}

function parseNumberInput(text, spec) {
  const normalized = String(text || "").trim().replace(/%/g, "").replace(/,/g, ".");
  if (!/^-?\d+(?:\.\d+)?$/.test(normalized)) return { error: "Masukkan angka saja, contoh: 2.5" };
  const value = Number(normalized);
  if (!Number.isFinite(value)) return { error: "Angka tidak valid." };
  if (spec.integer && !Number.isInteger(value)) return { error: "Nilai ini harus berupa bilangan bulat." };
  if (value < spec.min || value > spec.max) return { error: `Nilai harus antara ${spec.min} dan ${spec.max} ${spec.unit}.` };
  return { value };
}

function applyNumberInput(pending, value) {
  const { kind, positionAddress } = pending;
  if (positionAddress) {
    const patch = kind === "tp"
      ? { takeProfitPct: value }
      : kind === "trail_trigger"
        ? { trailingTriggerPct: value }
        : kind === "trail_drop"
          ? { trailingDropPct: value }
          : {};
    updatePositionSettings(positionAddress, patch);
    return;
  }
  if (kind === "tp") updateGlobalSettings({ takeProfitPct: value });
  else if (kind === "trail_trigger") updateGlobalSettings({ trailingTriggerPct: value });
  else if (kind === "trail_drop") updateGlobalSettings({ trailingDropPct: value });
  else if (kind === "oor_bins") updateGlobalSettings({ outOfRangeBinsToClose: value });
  else if (kind === "oor_wait") updateGlobalSettings({ outOfRangePumpWaitMinutes: value });
  else if (kind === "range") updateGlobalFlips({ rangeTriggerPct: value });
  else if (kind === "time") updateGlobalFlips({ intervalHours: value });
}

async function handlePendingNumberInput(message, text) {
  const key = inputSessionKey(message);
  const pending = pendingInputs.get(key);
  if (!pending) return false;
  if (/^\/(cancel|batal)$/i.test(String(text).trim())) {
    pendingInputs.delete(key);
    await sendMessage("↩️ Input dibatalkan.");
    await (pending.positionIndex ? showPosition(message, pending.positionIndex) : showSettings(message));
    return true;
  }
  const spec = NUMBER_INPUTS[pending.kind];
  const parsed = parseNumberInput(text, spec);
  if (parsed.error) {
    await sendMessage(`❌ ${parsed.error}\n\n${inputPrompt(pending.kind, pending.positionAddress, pending.positionIndex ? `#${pending.positionIndex}` : null)}`);
    return true;
  }
  applyNumberInput(pending, parsed.value);
  pendingInputs.delete(key);
  await sendMessage(`✅ ${spec.label} disimpan: ${fmt(parsed.value, 2)} ${spec.unit}`);
  if (pending.positionIndex) await showPosition(message, pending.positionIndex);
  else await showSettings(message);
  return true;
}

async function showStrategy(message) {
  const global = getManagerSettings().global;
  return render(message, [
    "🔁 STRATEGY",
    SEP,
    `Active strategy: ${global.defaultStrategy.toUpperCase()}`,
    `FLIPS status: ${global.flips.enabled ? "🟢 ACTIVE" : "⚪ INACTIVE"}`,
    "",
    "FLIPS melakukan claim fee token non-SOL dan menambahkannya kembali ke posisi yang sama menggunakan Curve.",
    SEP,
  ].join("\n"), [
    [{ text: "🔁 FLIPS Detail", callback_data: "ui:flips" }],
    [{ text: global.flips.enabled ? "⏸ Disable FLIPS" : "▶️ Activate FLIPS", callback_data: "ui:set:flips_toggle" }],
    [{ text: "⬅️ Back", callback_data: "ui:home" }],
  ]);
}

async function showFlips(message) {
  const global = getManagerSettings().global;
  return render(message, [
    "🔁 FLIPS STRATEGY",
    SEP,
    `Status: ${global.flips.enabled ? "🟢 ACTIVE" : "⚪ INACTIVE"}`,
    `Range trigger: below ${fmt(global.flips.rangeTriggerPct, 1)}% (one time)`,
    `Time trigger: every ${fmt(global.flips.intervalHours, 2)}h`,
    `Curve: ${global.flips.curveStrategy.toUpperCase()}`,
    `Retry limit: ${global.flips.maxRetries}x`,
    "",
    "Claim: seluruh fee token non-SOL ditambahkan kembali ke posisi yang sama.",
    "SOL fee: tetap disimpan di wallet.",
    "Exit OOR/TP/Trailing: selalu lebih prioritas.",
    SEP,
  ].join("\n"), [
    [{ text: `📏 Set Range (${fmt(global.flips.rangeTriggerPct, 1)}%)`, callback_data: "ui:input:range" }],
    [{ text: `⏰ Set Time (${fmt(global.flips.intervalHours, 2)}h)`, callback_data: "ui:input:time" }],
    [{ text: global.flips.enabled ? "⏸ Disable" : "▶️ Activate", callback_data: "ui:set:flips_toggle" }],
    [{ text: "⬅️ Back", callback_data: "ui:strategy" }],
  ]);
}

async function showPositionSetting(message, index, section) {
  const positions = await freshPositions();
  const position = findPosition(positions, index);
  if (!position) return render(message, "❌ Posisi tidak ditemukan.", backRow("ui:positions"));
  const settings = getEffectivePositionSettings(position.position);
  const label = section === "tp" ? "TAKE PROFIT" : section === "trail" ? "TRAILING TP" : "POSITION STRATEGY";
  const text = section === "tp"
    ? ["🎯 TAKE PROFIT", SEP, `Position: #${index} ${position.pair}`, `Current: ${fmt(settings.takeProfitPct, 2)}%`, "Masukkan angka custom atau pilih preset:"].join("\n")
    : section === "trail"
      ? ["📉 TRAILING TP", SEP, `Position: #${index} ${position.pair}`, `Status: ${settings.trailingTakeProfit ? "ACTIVE" : "OFF"}`, `Trigger: ${fmt(settings.trailingTriggerPct, 2)}%`, `Drop: ${fmt(settings.trailingDropPct, 2)}%`].join("\n")
      : ["🔁 POSITION STRATEGY", SEP, `Position: #${index} ${position.pair}`, `Current: ${settings.strategy.toUpperCase()}`, "Strategy per-position mengalahkan default global."].join("\n");
  let buttons;
  if (section === "tp") {
    buttons = [
      [5, 10, 15].map((value) => ({ text: `${value}%`, callback_data: `ui:pos_set_tp:${index}:${value}` })),
      [20, 30, 50].map((value) => ({ text: `${value}%`, callback_data: `ui:pos_set_tp:${index}:${value}` })),
      [{ text: "✏️ Input angka TP", callback_data: `ui:pos_input:${index}:tp` }],
    ];
  } else if (section === "trail") {
    buttons = [
      [{ text: "✏️ Input Trigger", callback_data: `ui:pos_input:${index}:trail_trigger` }, { text: "✏️ Input Drop", callback_data: `ui:pos_input:${index}:trail_drop` }],
      [{ text: settings.trailingTakeProfit ? "⏸ Disable" : "▶️ Enable", callback_data: `ui:pos_toggle_trail:${index}` }],
    ];
  } else {
    buttons = [
      [{ text: "🔁 FLIPS", callback_data: `ui:pos_set_strategy:${index}:flips` }, { text: "⚪ Manual", callback_data: `ui:pos_set_strategy:${index}:manual` }],
    ];
  }
  buttons.push([{ text: "⬅️ Back", callback_data: `ui:pos:${index}` }]);
  return render(message, text, buttons);
}

async function showClose(message) {
  const positions = await freshPositions();
  const text = [
    "🔴 CLOSE POSITION",
    SEP,
    positions.length ? "Pilih posisi yang ingin ditutup:" : "Tidak ada posisi terbuka.",
    positions.length ? positions.map((p) => `${p.display_index}. ${p.pair || "Unknown-SOL"} | Value ${unit()}${fmt(p.total_value_usd)} | PnL ${positionPnlLabel(p)}`).join("\n") : "",
    SEP,
    "Close melalui menu memerlukan konfirmasi.",
  ].filter(Boolean).join("\n");
  const buttons = positions.map((position) => [{ text: `🔴 ${position.display_index}. ${position.pair || "Position"}`, callback_data: `ui:close_ask:${position.position}` }]);
  if (positions.length > 1) buttons.push([{ text: "🔴 Close ALL", callback_data: "ui:close_ask:all" }]);
  buttons.push([{ text: "⬅️ Back", callback_data: "ui:home" }]);
  return render(message, text, buttons);
}

// Pin confirmations to the addresses shown, never to a re-numbered list.
const closeRequests = new Map();
const closeBack = [[{ text: "📊 Positions", callback_data: "ui:positions" }, { text: "⬅️ Main Menu", callback_data: "ui:home" }]];

async function closeCandidates() {
  try {
    const rows = await getCloseCandidates();
    if (rows.every(row => !row.needs_refresh)) return sortPositions(rows);
  } catch {
    // Use the normal discovery path if the provider cannot serve the filtered query.
  }
  return freshPositions();
}

async function showCloseConfirmation(message, target) {
  const positions = await closeCandidates();
  const all = target === "all";
  const position = all ? null : positions.find(p => p.position === target);
  if (!positions.length || (!all && !position)) {
    return render(message, "Posisi tidak ditemukan atau tombol lama. Buka kembali menu Close.", backRow("ui:close"));
  }
  const now = Date.now();
  for (const [key, request] of closeRequests) if (request.expires <= now) closeRequests.delete(key);
  const key = randomUUID();
  closeRequests.set(key, {
    all, positions: all ? positions : [position], expires: now + 120_000,
    messageId: message.messageId, userId: message.from?.id,
  });
  const info = all
    ? ["⚠️ CONFIRM CLOSE ALL", SEP, ...positions.map(p => `#${p.display_index} ${p.pair} • ${p.position.slice(0, 8)}…`)]
    : ["⚠️ CONFIRM CLOSE", SEP, `Position #${position.display_index}: ${position.pair}`, position.position,
      `Value: ${unit()}${fmt(position.total_value_usd)}`, `PnL: ${positionPnlLabel(position)}`];
  return render(message, [...info, "", "Liquidity akan ditutup dan residual token di-swap ke SOL.", SEP].join("\n"),
    [[{ text: all ? "✅ Yes, Close ALL" : "✅ Yes, Close", callback_data: "ui:close_yes:" + key }], [{ text: "⬅️ Back", callback_data: "ui:close" }]]);
}

async function closeTargets(positions, all, message = null, started = performance.now()) {
  const lines = [];
  for (const position of positions) {
    const target = all ? "all" : String(position.display_index);
    const reason = message ? `Manual Telegram menu close ${all ? "all" : "#" + target}` : `Manual Telegram /close ${target}`;
    const result = await executeBotClose(position, reason, null, {
      messageId: all ? null : message?.messageId,
      started: all ? performance.now() : started,
    });
    if (!all) {
      if (result.progress) return null;
      const text = result.dry_run ? "🧪 DRY RUN — posisi tidak ditutup." : "❌ " + (result.error || result.reason || "Close failed");
      return message ? render(message, text, closeBack) : sendMessage(text);
    }
    const swap = result.auto_swap;
    const status = result.dry_run ? "🧪 DRY RUN" : result.close_submitted ? "⏳ Verifikasi"
      : !result.success ? "❌ " + (result.error || "Close gagal")
      : swap?.recovery_queued ? "🔁 Recovery" : !swap?.success ? "⚠️ Cek swap"
      : swap.skipped ? "✅ Closed" : "✅ Closed + SOL";
    lines.push(`#${position.display_index} ${position.pair || "Position"} — ${status}`);
  }
  const text = ["🔴 CLOSE ALL RESULT", SEP, lines.join("\n") || "Tidak ada posisi terbuka."].join("\n");
  return message ? render(message, text, closeBack) : sendMessage(text);
}

async function confirmClose(message, key) {
  const request = closeRequests.get(key);
  if (!request || request.expires <= Date.now() || request.userId !== message.from?.id || request.messageId !== message.messageId) {
    return sendMessage("Konfirmasi tidak berlaku. Buka kembali menu Close.");
  }
  closeRequests.delete(key);
  return closeTargets(request.positions, request.all, message);
}

async function showBalance(message) {
  const wallet = await getWalletBalances({ force: true });
  const tokens = (wallet.tokens || []).filter((token) => Number(token.balance) > 0).slice(0, 12);
  const text = ["💰 WALLET BALANCE", SEP, `Wallet: ${wallet.wallet || "not configured"}`, `SOL: ${fmt(wallet.sol, 6)}`, `USDC: ${fmt(wallet.usdc, 4)}`, "", ...(tokens.length ? tokens.map((token) => `${token.symbol}: ${fmt(token.balance, 6)}${token.usd != null ? ` ($${fmt(token.usd, 2)})` : ""}`) : ["Tidak ada token lain."]), SEP].join("\n");
  return render(message, text, [[{ text: "🔄 Refresh", callback_data: "ui:balance" }], [{ text: "⬅️ Back", callback_data: "ui:home" }]]);
}

async function showReports(message) {
  return render(message, [
    "📈 REPORTS", SEP,
    "💰 PnL posisi yang sudah ditutup",
    "👛 Perubahan saldo SOL dari snapshot pertama hingga terbaru",
    "", "Pilih periode harian atau bulanan (WIB).", SEP,
  ].join("\n"), [
    [{ text: "📅 Daily Briefing", callback_data: "ui:daily" }],
    [{ text: "📊 Monthly SOL Records", callback_data: "ui:monthly" }],
    [{ text: "⬅️ Back", callback_data: "ui:home" }],
  ]);
}

async function showHelp(message) {
  return render(message, ["ℹ️ DLMM MANAGER HELP", SEP, "/start — dashboard", "/positions — daftar posisi", "/position <number> — detail posisi", "/close <number> — close langsung", "/close all — close semua langsung", "/claim <number> — claim fee tanpa swap", "/settings — global settings", "/strategy — strategy menu", "/sync — jalankan management cycle", "/pause /resume — kontrol aksi bot", "/dryrun on|off — mode simulasi", SEP, "Gunakan tombol menu untuk pengaturan yang aman dan membutuhkan konfirmasi."].join("\n"), [[{ text: "⬅️ Back", callback_data: "ui:home" }]]);
}

async function applySetting(action) {
  const global = getManagerSettings().global;
  if (action === "tp_down" || action === "tp_up") {
    const next = Math.max(1, Math.min(100, global.takeProfitPct + (action === "tp_up" ? 5 : -5)));
    updateGlobalSettings({ takeProfitPct: next });
  } else if (action === "trail_toggle") {
    updateGlobalSettings({ trailingTakeProfit: !global.trailingTakeProfit });
  } else if (action === "flips_toggle") {
    updateGlobalFlips({ enabled: !global.flips.enabled });
  } else if (action === "range_down" || action === "range_up") {
    const next = Math.max(1, Math.min(99, global.flips.rangeTriggerPct + (action === "range_up" ? 5 : -5)));
    updateGlobalFlips({ rangeTriggerPct: next });
  } else if (action === "time_down" || action === "time_up") {
    const next = Math.max(0.25, Math.min(168, global.flips.intervalHours + (action === "time_up" ? 1 : -1)));
    updateGlobalFlips({ intervalHours: next });
  }
}

async function handleCallback(message) {
  const data = String(message.callbackData || message.text || "");
  const parts = data.split(":");
  const action = parts[1];
  if (action !== "close_yes") {
    for (const [key, request] of closeRequests) {
      if (request.messageId === message.messageId && request.userId === message.from?.id) closeRequests.delete(key);
    }
  }
  if (action === "home") return showHome(message);
  if (action === "positions") return showPositions(message);
  if (action === "pos") return showPosition(message, parts[2]);
  if (action === "settings") return showSettings(message);
  if (action === "strategy") return showStrategy(message);
  if (action === "flips") return showFlips(message);
  if (action === "close" || action === "close_ask" || action === "close_yes") {
    if (action === "close_ask") return showCloseConfirmation(message, parts[2]);
    if (action === "close_yes") return confirmClose(message, parts[2]);
    return showClose(message);
  }
  if (action === "balance") return showBalance(message);
  if (action === "reports") return showReports(message);
  if (action === "daily") return render(message, buildDailyBriefing(), [[{ text: "⬅️ Reports", callback_data: "ui:reports" }]]);
  if (action === "monthly") return render(message, buildMonthlySolReport(), [[{ text: "⬅️ Reports", callback_data: "ui:reports" }]]);
  if (action === "help") return showHelp(message);
  if (action === "input") return requestNumberInput(message, parts[2], { backCallback: "ui:settings" });
  if (action === "set") {
    await applySetting(parts[2]);
    return showSettings(message);
  }
  if (action === "pos_tp") return showPositionSetting(message, parts[2], "tp");
  if (action === "pos_trail") return showPositionSetting(message, parts[2], "trail");
  if (action === "pos_flips") return showPositionSetting(message, parts[2], "strategy");
  if (action === "pos_input") {
    const positions = await freshPositions();
    const position = findPosition(positions, parts[2]);
    if (!position) return render(message, "❌ Posisi tidak ditemukan.", backRow("ui:positions"));
    return requestNumberInput(message, parts[3], {
      positionAddress: position.position,
      positionIndex: parts[2],
      backCallback: parts[3].startsWith("trail") ? `ui:pos_trail:${parts[2]}` : `ui:pos_tp:${parts[2]}`,
    });
  }
  if (action === "pos_set_tp") {
    const positions = await freshPositions();
    const position = findPosition(positions, parts[2]);
    if (position) updatePositionSettings(position.position, { takeProfitPct: Number(parts[3]) });
    return showPosition(message, parts[2]);
  }
  if (action === "pos_toggle_trail") {
    const positions = await freshPositions();
    const position = findPosition(positions, parts[2]);
    if (position) {
      const settings = getEffectivePositionSettings(position.position);
      updatePositionSettings(position.position, { trailingTakeProfit: !settings.trailingTakeProfit });
    }
    return showPosition(message, parts[2]);
  }
  if (action === "pos_set_strategy") {
    const positions = await freshPositions();
    const position = findPosition(positions, parts[2]);
    if (position) setPositionStrategy(position.position, parts[3]);
    return showPosition(message, parts[2]);
  }
  if (action === "pos_claim") {
    const positions = await freshPositions();
    const position = findPosition(positions, parts[2]);
    const result = position ? await executeBotClaim(position) : { success: false, error: "Position not found" };
    return render(message, result.success ? `✅ Fee claimed for position #${parts[2]}\nToken tetap di wallet.` : `❌ Claim failed: ${result.error || "unknown"}`, [[{ text: "⬅️ Position", callback_data: `ui:pos:${parts[2]}` }]]);
  }
  return showHome(message);
}

async function directClose(argument) {
  const started = performance.now();
  const positions = await closeCandidates();
  if (argument.toLowerCase() === "all") return closeTargets(positions, true);
  const position = findPosition(positions, argument);
  if (!position) return sendMessage("❌ Nomor posisi tidak valid.");
  return closeTargets([position], false, null, started);
}

export async function handleTelegramUpdate(message, controls = {}) {
  try {
    if (message?.isCallback) {
      void answerCallbackQuery(message.callbackQueryId).catch(() => {});
      return await handleCallback(message);
    }
    const text = String(message?.text || "").trim();
    if (!text) return null;
    if (await handlePendingNumberInput(message, text)) return null;
    if (text === "/start" || text === "/menu") return showHome(message);
    if (text === "/positions" || text === "/position") return showPositions(message);
    if (text === "/settings") return showSettings(message);
    if (text === "/strategy" || text === "/strategi") return showStrategy(message);
    if (text === "/close") return showClose(message);
    if (text === "/balance") return showBalance(message);
    if (text === "/reports") return showReports(message);
    if (text === "/help") return showHelp(message);
    if (text === "/status") return showHome(message);
    if (text === "/rules") return showSettings(message);
    if (text === "/config") return sendMessage(JSON.stringify(redactStructured(getManagerSettings()), null, 2));
    if (text === "/briefing") return sendMessage(buildDailyBriefing());
    if (text === "/solreport") return sendMessage(buildMonthlySolReport());
    if (text === "/sync") {
      await sendMessage("🔄 Running management cycle...");
      await runManagementCycle();
      return null;
    }
    if (text === "/pause") {
      controls.setPaused?.(true);
      return sendMessage("⏸ Manager actions paused. Monitoring tetap tersedia.");
    }
    if (text === "/resume") {
      controls.setPaused?.(false);
      return sendMessage("▶️ Manager actions resumed.");
    }
    const dryMatch = text.match(/^\/dryrun\s+(on|off)$/i);
    if (dryMatch) {
      process.env.DRY_RUN = dryMatch[1].toLowerCase() === "on" ? "true" : "false";
      return sendMessage(`🧪 Dry-run ${process.env.DRY_RUN === "true" ? "enabled" : "disabled"}.`);
    }
    const closeMatch = text.match(/^\/close\s+(all|\d+)$/i);
    if (closeMatch) return await directClose(closeMatch[1]);
    const claimMatch = text.match(/^\/claim\s+(all|\d+)$/i);
    if (claimMatch) {
      const positions = await freshPositions();
      const targets = String(claimMatch[1]).toLowerCase() === "all" ? positions : [findPosition(positions, claimMatch[1])].filter(Boolean);
      const lines = [];
      for (const position of targets) {
        const result = await executeBotClaim(position);
        lines.push(`${result?.success ? "✅" : "❌"} #${position.display_index} ${position.pair || "Position"}`);
      }
      return sendMessage(["💰 CLAIM RESULT", SEP, lines.join("\n") || "Posisi tidak ditemukan."].join("\n"));
    }
    const positionMatch = text.match(/^\/position\s+(\d+)$/i);
    const poolMatch = text.match(/^\/pool\s+(\d+)$/i);
    if (positionMatch || poolMatch) {
      const positions = await freshPositions();
      const index = positionMatch?.[1] || poolMatch?.[1];
      const position = findPosition(positions, index);
      return sendMessage(position ? positionCard(position, index) : "❌ Posisi tidak ditemukan.");
    }
    if (text === "/health") {
      const recovery = await runSwapRecovery({ limit: 0 });
      return sendMessage(["🩺 HEALTH", SEP, `Telegram: ${telegramEnabled() ? "enabled" : "disabled"}`, `Management: ${isManagementBusy() ? "busy" : "idle"}`, `Recovery checked: ${recovery.checked ?? 0}`].join("\n"));
    }
    return sendMessage("❓ Perintah tidak dikenal. Gunakan /start untuk membuka menu.");
  } catch (error) {
    return sendMessage(`❌ Error: ${error.message}`).catch(() => null);
  }
}

