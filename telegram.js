import path from "path";
import { fileURLToPath } from "url";
import { log, redactLogText } from "./logger.js";
import { telegramBotToken as TOKEN, telegramChatId as chatId, telegramAllowedUserIds } from "./credentials.js";
import { loadRecoverableJson, saveJsonAtomic } from "./json-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TELEGRAM_OUTBOX_PATH = path.join(__dirname, "telegram-outbox.json");

const BASE  = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : null;
const ALLOWED_USER_IDS = new Set(telegramAllowedUserIds);

let _offset  = 0;
let _polling = false;
let _liveMessageDepth = 0;
let _warnedMissingChatId = false;
let _warnedMissingAllowedUsers = false;
let _telegramRetryAfterMs = 0;
let _criticalOutboxTimer = null;
let _criticalOutboxFlushPromise = null;
const _criticalNotificationsInFlight = new Set();

function isAuthorizedIncomingMessage(msg) {
  const incomingChatId = String(msg.chat?.id || "");
  const senderUserId = msg.from?.id != null ? String(msg.from.id) : null;
  const chatType = msg.chat?.type || "unknown";

  if (!chatId) {
    if (!_warnedMissingChatId) {
      log("telegram_warn", "Ignoring incoming messages because TELEGRAM_CHAT_ID is missing in .env.");
      _warnedMissingChatId = true;
    }
    return false;
  }

  if (incomingChatId !== chatId) return false;

  if (chatType !== "private" && ALLOWED_USER_IDS.size === 0) {
    if (!_warnedMissingAllowedUsers) {
      log("telegram_warn", "Ignoring group Telegram messages because TELEGRAM_ALLOWED_USER_IDS is not configured. Set explicit allowed user IDs for command/control.");
      _warnedMissingAllowedUsers = true;
    }
    return false;
  }

  if (ALLOWED_USER_IDS.size > 0) {
    if (!senderUserId || !ALLOWED_USER_IDS.has(senderUserId)) return false;
  }

  return true;
}

// ─── Core send ───────────────────────────────────────────────────
export function isEnabled() {
  return !!TOKEN;
}

async function postTelegram(method, body) {
  if (!TOKEN || !chatId) return null;
  try {
    const res = await fetch(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const err = await res.text();
      try {
        const parsed = JSON.parse(err);
        const retryAfterSec = Number(parsed?.parameters?.retry_after);
        _telegramRetryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : 0;
      } catch {
        _telegramRetryAfterMs = 0;
      }
      log("telegram_error", `${method} ${res.status}: ${redactLogText(err).slice(0, 200)}`);
      return null;
    }
    _telegramRetryAfterMs = 0;
    return await res.json();
  } catch (e) {
    _telegramRetryAfterMs = 0;
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

async function postTelegramRaw(method, body) {
  if (!TOKEN) return null;
  try {
    const res = await fetch(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const err = await res.text();
      log("telegram_error", `${method} ${res.status}: ${redactLogText(err).slice(0, 200)}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

export async function sendMessage(text) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: redactLogText(text).slice(0, 4096) });
}

export async function sendMessageWithButtons(text, inlineKeyboard) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", {
    text: redactLogText(text).slice(0, 4096),
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function sendHTML(html) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: redactLogText(html).slice(0, 4096), parse_mode: "HTML" });
}

async function sendCriticalHTML(html, label, attempts = 5) {
  if (!TOKEN || !chatId) {
    log("telegram_warn", `${label} notification not sent because Telegram is not configured`);
    return null;
  }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const sent = await sendHTML(html);
    if (sent) return sent;
    if (attempt < attempts) {
      const backoffMs = Math.min(30_000, 1000 * (2 ** (attempt - 1)));
      await sleep(Math.max(backoffMs, _telegramRetryAfterMs));
    }
  }
  const plainText = String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  const fallback = await sendMessage(plainText);
  if (fallback) {
    log("telegram_warn", `${label} notification used plain-text fallback after HTML delivery failed`);
    return fallback;
  }
  log("telegram_error", `${label} notification failed after ${attempts} attempts`);
  return null;
}

function loadCriticalOutbox() {
  return loadRecoverableJson(
    TELEGRAM_OUTBOX_PATH,
    { items: {} },
    {
      label: "telegram-outbox.json",
      log: (message) => log("telegram_warn", message),
    },
  );
}

function queueCriticalNotification(id, html, label) {
  if (!id || !TOKEN || !chatId) return null;
  const outbox = loadCriticalOutbox();
  outbox.items ||= {};
  outbox.items[id] = {
    id,
    html: redactLogText(html),
    label,
    queued_at: outbox.items[id]?.queued_at || new Date().toISOString(),
    attempts: outbox.items[id]?.attempts || 0,
    last_attempt_at: outbox.items[id]?.last_attempt_at || null,
  };
  saveJsonAtomic(TELEGRAM_OUTBOX_PATH, outbox);
  return id;
}

function completeCriticalNotification(id) {
  if (!id) return;
  const outbox = loadCriticalOutbox();
  if (!outbox.items?.[id]) return;
  delete outbox.items[id];
  saveJsonAtomic(TELEGRAM_OUTBOX_PATH, outbox);
}

function markCriticalNotificationAttempt(id) {
  const outbox = loadCriticalOutbox();
  const item = outbox.items?.[id];
  if (!item) return;
  item.attempts = Number(item.attempts || 0) + 1;
  item.last_attempt_at = new Date().toISOString();
  saveJsonAtomic(TELEGRAM_OUTBOX_PATH, outbox);
}

async function flushCriticalOutbox() {
  if (!TOKEN || !chatId) return 0;
  if (_criticalOutboxFlushPromise) return _criticalOutboxFlushPromise;
  _criticalOutboxFlushPromise = (async () => {
    const snapshot = loadCriticalOutbox();
    const items = Object.values(snapshot.items || {})
      .sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)));
    let delivered = 0;
    for (const item of items) {
      if (_criticalNotificationsInFlight.has(item.id)) continue;
      _criticalNotificationsInFlight.add(item.id);
      markCriticalNotificationAttempt(item.id);
      try {
        const sent = await sendCriticalHTML(item.html, item.label || "Queued close", 2);
        if (!sent) continue;
        completeCriticalNotification(item.id);
        delivered++;
        log("telegram", `Delivered queued critical notification ${item.id}`);
      } finally {
        _criticalNotificationsInFlight.delete(item.id);
      }
    }
    return delivered;
  })().finally(() => {
    _criticalOutboxFlushPromise = null;
  });
  return _criticalOutboxFlushPromise;
}

export async function editMessage(text, messageId) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: redactLogText(text).slice(0, 4096),
  });
}

export async function editMessageWithButtons(text, messageId, inlineKeyboard) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: redactLogText(text).slice(0, 4096),
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function answerCallbackQuery(callbackQueryId, text = "") {
  if (!TOKEN || !callbackQueryId) return null;
  return postTelegramRaw("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: redactLogText(text).slice(0, 200) } : {}),
  });
}

export function hasActiveLiveMessage() {
  return _liveMessageDepth > 0;
}

function createTypingIndicator() {
  if (!TOKEN || !chatId) {
    return { stop() {} };
  }

  let stopped = false;
  let timer = null;

  async function tick() {
    if (stopped) return;
    await postTelegram("sendChatAction", { action: "typing" });
    timer = setTimeout(() => {
      tick().catch(() => null);
    }, 4000);
  }

  tick().catch(() => null);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function toolLabel(name) {
  const labels = {
    get_token_info: "get token info",
    get_token_narrative: "get token narrative",
    get_token_holders: "get token holders",
    get_top_candidates: "get top candidates",
    get_pool_detail: "get pool detail",
    get_active_bin: "get active bin",
    deploy_position: "deploy position",
    close_position: "close position",
    claim_fees: "claim fees",
    swap_token: "swap token",
    update_config: "update config",
    get_my_positions: "get positions",
    get_wallet_balance: "get wallet balance",
    check_smart_wallets_on_pool: "check smart wallets",
    study_top_lpers: "study top LPers",
    get_top_lpers: "get top LPers",
    search_pools: "search pools",
    discover_pools: "discover pools",
  };
  return labels[name] || name.replace(/_/g, " ");
}

function summarizeToolResult(name, result) {
  if (!result) return "";
  if (result.error) return result.error;
  if (result.reason && result.blocked) return result.reason;
  switch (name) {
    case "deploy_position":
      return result.position ? `position ${String(result.position).slice(0, 8)}...` : "submitted";
    case "close_position":
      return result.success ? "closed" : (result.reason || "failed");
    case "claim_fees":
      return result.claimed_amount != null ? `claimed ${result.claimed_amount}` : "done";
    case "update_config":
      return Object.keys(result.applied || {}).join(", ") || "updated";
    case "get_top_candidates":
      return `${result.candidates?.length ?? 0} candidates`;
    case "get_my_positions":
      return `${result.total_positions ?? result.positions?.length ?? 0} positions`;
    case "get_wallet_balance":
      return `${result.sol ?? "?"} SOL`;
    case "study_top_lpers":
    case "get_top_lpers":
      return `${result.lpers?.length ?? 0} LPers`;
    default:
      return result.success === false ? "failed" : "done";
  }
}

export async function createLiveMessage(title, intro = "Starting...") {
  if (!TOKEN || !chatId) return null;
  const typing = createTypingIndicator();

  const state = {
    title,
    intro,
    toolLines: [],
    footer: "",
    messageId: null,
    flushTimer: null,
    flushPromise: null,
    flushRequested: false,
  };

  function render() {
    const sections = [state.title];
    if (state.intro) sections.push(state.intro);
    if (state.toolLines.length > 0) sections.push(state.toolLines.join("\n"));
    if (state.footer) sections.push(state.footer);
    return sections.join("\n\n");
  }

  async function flushNow() {
    state.flushTimer = null;
    state.flushRequested = false;
    const text = render();
    if (!state.messageId) {
      const sent = await sendMessage(text);
      state.messageId = sent?.result?.message_id ?? null;
      return;
    }
    await editMessage(text, state.messageId);
  }

  function scheduleFlush(delay = 300) {
    if (state.flushTimer) {
      state.flushRequested = true;
      return;
    }
    state.flushTimer = setTimeout(() => {
      state.flushPromise = flushNow().catch(() => null);
    }, delay);
  }

  async function upsertToolLine(name, icon, suffix = "") {
    const label = toolLabel(name);
    const line = `${icon} ${label}${suffix ? ` ${suffix}` : ""}`;
    const idx = state.toolLines.findIndex((entry) => entry.includes(` ${label}`));
    if (idx >= 0) state.toolLines[idx] = line;
    else state.toolLines.push(line);
    scheduleFlush();
  }

  _liveMessageDepth += 1;
  await flushNow();

  return {
    async toolStart(name) {
      await upsertToolLine(name, "ℹ️", "...");
    },
    async toolFinish(name, result, success) {
      const icon = success ? "✅" : "❌";
      const summary = summarizeToolResult(name, result);
      await upsertToolLine(name, icon, summary ? `— ${summary}` : "");
    },
    async note(text) {
      state.intro = text;
      scheduleFlush();
    },
    async finalize(finalText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = finalText;
      await flushNow();
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
    },
    async fail(errorText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = `❌ ${errorText}`;
      await flushNow();
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
    },
  };
}


// ─── Long polling ────────────────────────────────────────────────
async function poll(onMessage) {
  while (_polling) {
    try {
      const res = await fetch(
        `${BASE}/getUpdates?offset=${_offset}&timeout=30`,
        { signal: AbortSignal.timeout(35_000) }
      );
      if (!res.ok) { await sleep(5000); continue; }
      const data = await res.json();
      for (const update of data.result || []) {
        _offset = update.update_id + 1;
        const callback = update.callback_query;
        if (callback?.data && callback?.message) {
          const callbackMsg = {
            chat: callback.message.chat,
            from: callback.from,
            text: callback.data,
          };
          if (!isAuthorizedIncomingMessage(callbackMsg)) continue;
          await onMessage({
            ...callbackMsg,
            isCallback: true,
            callbackQueryId: callback.id,
            callbackData: callback.data,
            messageId: callback.message.message_id,
          });
          continue;
        }
        const msg = update.message;
        if (!msg?.text) continue;
        if (!isAuthorizedIncomingMessage(msg)) continue;
        await onMessage(msg);
      }
    } catch (e) {
      if (!e.message?.includes("aborted")) {
        log("telegram_error", `Poll error: ${e.message}`);
      }
      await sleep(5000);
    }
  }
}

export function startPolling(onMessage) {
  if (!TOKEN) return;
  _polling = true;
  poll(onMessage); // fire-and-forget
  flushCriticalOutbox().catch((error) => {
    log("telegram_error", `Critical notification outbox startup flush failed: ${error.message}`);
  });
  if (!_criticalOutboxTimer) {
    _criticalOutboxTimer = setInterval(() => {
      flushCriticalOutbox().catch((error) => {
        log("telegram_error", `Critical notification outbox retry failed: ${error.message}`);
      });
    }, 60_000);
  }
  log("telegram", "Bot polling started");
}

export function stopPolling() {
  _polling = false;
  if (_criticalOutboxTimer) clearInterval(_criticalOutboxTimer);
  _criticalOutboxTimer = null;
}

// ─── Notification helpers ────────────────────────────────────────
export async function notifyDeploy({ pair, amountSol, position, tx, priceRange, rangeCoverage, rangePolicy, binStep, baseFee, okxRisk, signalSource, market = {} }) {
  if (hasActiveLiveMessage()) return;
  const priceStr = priceRange
    ? `Price range: ${priceRange.min < 0.0001 ? priceRange.min.toExponential(3) : priceRange.min.toFixed(6)} – ${priceRange.max < 0.0001 ? priceRange.max.toExponential(3) : priceRange.max.toFixed(6)}\n`
    : "";
  const coverageStr = rangeCoverage
    ? `Range cover: ${fmtPct(rangeCoverage.downside_pct)} downside | ${fmtPct(rangeCoverage.upside_pct)} upside | ${fmtPct(rangeCoverage.width_pct)} total\n`
    : "";
  const adaptiveStr = rangePolicy?.enabled
    ? `Adaptive range: ${rangePolicy.downsidePct}% (${rangePolicy.summary})\n` +
      `Range context: chart=${rangePolicy.chartTrend || rangePolicy.chartMode || "neutral"} | quality=${rangePolicy.qualitySignalCount || 0}/${rangePolicy.qualitySignalsNeeded || 3}` +
      `${rangePolicy.riskSignals?.length ? ` | risk=${rangePolicy.riskSignals.join(", ")}` : ""}\n`
    : "";
  const poolStr = (binStep || baseFee)
    ? `Bin step: ${binStep ?? "?"}  |  Base fee: ${baseFee != null ? baseFee + "%" : "?"}\n`
    : "";
  const okxParts = [
    okxRisk?.bundlePct != null ? `bundle=${okxRisk.bundlePct}% (limit ${okxRisk.maxBundlePct}%)` : null,
    okxRisk?.rugpull != null ? `rugpull=${okxRisk.rugpull ? "YES" : "NO"}` : null,
    okxRisk?.wash != null ? `wash=${okxRisk.wash ? "YES" : "NO"}` : null,
  ].filter(Boolean);
  const okxStr = okxRisk?.disabled
    ? "OKX: filter disabled\n"
    : okxParts.length > 0
      ? `OKX: ${okxParts.join(", ")}\n`
      : "OKX: unavailable (deploy allowed)\n";
  const signalLabels = {
    discord: "Discord",
    gmgn: "GMGN",
    meteora: "Meteora discovery",
  };
  const signalStr = signalSource
    ? `Signal source: ${signalLabels[signalSource] || signalSource} (metrics validated by Meteora)\n`
    : "Signal source: manual/unknown\n";
  const metricParts = [
    market.feeTvl != null ? `Fee/TVL: ${market.feeTvl}%` : null,
    market.volume != null ? `Volume: $${market.volume}` : null,
    market.tvl != null ? `TVL: $${market.tvl}` : null,
    market.volatility != null ? `Volatility: ${market.volatility}` : null,
    market.organic != null ? `Organic: ${market.organic}` : null,
    market.mcap != null ? `Mcap: $${market.mcap}` : null,
    market.ageHours != null ? `Age: ${market.ageHours}h` : null,
  ].filter(Boolean);
  const marketStr = metricParts.length ? `Market: ${metricParts.join(" | ")}\n` : "";
  return sendCriticalHTML(
    `✅ <b>Deployed</b> ${pair}\n` +
    `Amount: ${amountSol} SOL\n` +
    signalStr +
    priceStr +
    coverageStr +
    adaptiveStr +
    marketStr +
    poolStr +
    okxStr +
    `Position: <code>${position?.slice(0, 8)}...</code>\n` +
    `Tx: <code>${tx?.slice(0, 16)}...</code>`,
    `Deploy ${pair}`,
  );
}

function fmtCloseNumber(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "?";
  return n.toFixed(decimals).replace(/\.?0+$/, "");
}

function fmtClosePct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2).replace(/\.?0+$/, "")}%` : "?";
}

function fmtCloseDuration(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n)) return "?";
  if (n < 60) return `${Math.max(0, Math.round(n))}m`;
  const h = Math.floor(n / 60);
  const m = Math.round(n % 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function fmtRangeHealth(meta = {}) {
  const pct = Number(meta.rangePct ?? meta.inRangePct);
  if (Number.isFinite(pct)) return `${Math.max(0, Math.min(100, Math.round(pct)))}% In-Range`;
  if (meta.inRange === true) return "IN";
  if (meta.inRange === false) return `OOR ${meta.minutesOor ?? 0}m`;
  return "?";
}

function fmtCooldownUntil(until) {
  if (!until) return "";
  const t = new Date(until).getTime();
  if (!Number.isFinite(t)) return "";
  const minutes = Math.max(0, Math.round((t - Date.now()) / 60000));
  if (minutes <= 0) return "";
  if (minutes < 60) return ` (${minutes}m)`;
  const hours = minutes / 60;
  return ` (${hours >= 10 ? Math.round(hours) : Number(hours.toFixed(1))}h)`;
}

function fmtCooldownSummary(cooldowns = []) {
  const rows = Array.isArray(cooldowns) ? cooldowns : [];
  if (!rows.length) return "";
  const seen = new Set();
  const parts = [];
  for (const item of rows) {
    const scope = item.scope === "token" ? "token" : item.scope === "pool" ? "pool" : item.scope || "rule";
    const type = item.type === "blacklist" ? "blacklist" : "cooldown";
    const reason = String(item.reason || type)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const label = `${scope} ${type}: ${reason}${fmtCooldownUntil(item.until)}`;
    if (seen.has(label)) continue;
    seen.add(label);
    parts.push(label);
    if (parts.length >= 3) break;
  }
  return parts.length ? `\n⏸ Cooldown: <b>${parts.join(" | ")}</b>` : "";
}

function fmtPerformanceEvent(event = null) {
  if (!event?.type) return "";
  const entries = event.entries != null ? ` | ${event.entries} entries` : "";
  const winRate = event.win_rate_pct != null ? ` | win ${Number(event.win_rate_pct).toFixed(1)}%` : "";
  const avgPnl = event.avg_pnl_pct != null ? ` | avg PnL ${Number(event.avg_pnl_pct).toFixed(2)}%` : "";
  const reason = event.reason
    ? `: ${String(event.reason).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}`
    : "";

  if (event.type === "lifetime_performance_exempted") {
    return `\n🌟 <b>Performance bagus</b>: lifetime deploy limit exempted${entries}${winRate}${avgPnl}${reason}`;
  }
  if (event.type === "lifetime_blacklist" || event.type === "performance_trust_revoked_blacklist") {
    return `\n🚫 <b>Blacklist baru</b>${reason}`;
  }
  return "";
}

// Serialize edits to one status message, without making the swap wait for Telegram.
export function startCloseProgress(position, reason, messageId = null) {
  const returnButtons = messageId ? [[
    { text: "📊 Positions", callback_data: "ui:positions" },
    { text: "⬅️ Main Menu", callback_data: "ui:home" },
  ]] : null;
  const label = [position.display_index ? "#" + position.display_index : "", position.pair || position.position.slice(0, 8)]
    .filter(Boolean).join(" ");
  let chain = Promise.resolve();
  function update(status, detail, done = false) {
    const text = [status + " | " + label, detail, "⚡ " + reason].join("\n");
    chain = chain.then(async () => {
      if (messageId && await editMessageWithButtons(text, messageId, done && returnButtons ? returnButtons : [])) return;
      const sent = await sendMessage(text);
      messageId = sent?.result?.message_id ?? null;
    }).catch(error => log("telegram_error", error.message));
    return chain;
  }
  update("🔴 CLOSING", "⏳ Memeriksa posisi dan menarik liquidity…");
  return {
    update,
    finish: data => chain.then(() => notifyClose({ ...data, messageId, returnButtons })),
  };
}

export async function notifyClose({ position = null, pair, pnlValue, pnlUsd, pnlPct, pnlUnit = "USD", reason, autoSwap, meta = {}, cooldowns = [], performanceEvent = null, messageId = null, timing = null, estimated = false, returnButtons = null }) {
  const value = pnlValue ?? pnlUsd ?? 0;
  const sign = value >= 0 ? "+" : "";
  const valueLabel = pnlUnit === "SOL"
    ? `◎${sign}${fmtCloseNumber(value, 4)}`
    : `${sign}$${Number(value).toFixed(2)}`;
  const pctSign = Number(pnlPct ?? 0) >= 0 ? "+" : "";
  const isPumpExit = /pumped far above range/i.test(String(reason || ""));
  const isLoss = Number(value) < 0 || Number(pnlPct) < 0;
  const isProfit = Number(value) > 0 || Number(pnlPct) > 0;
  const statusIcon = isLoss ? "🔴" : isProfit ? "🟢" : isPumpExit ? "⚪" : "🟢";
  const safeReason = String(reason || "Unspecified")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const swapLine = autoSwap
    ? autoSwap.manual
      ? `⏸️ Swap: <b>not executed — manual Meteora close</b>`
      : autoSwap.success
        ? `✅ Swap: <b>${autoSwap.dust_ignored ? `dust ignored${autoSwap.remaining_usd != null ? ` ($${autoSwap.remaining_usd} <= $${autoSwap.dust_usd_threshold})` : ""}` : autoSwap.skipped ? (autoSwap.reason || "no residual token found") : "confirmed"}</b>`
      : `❌ Swap: <b>FAILED</b> (${redactLogText(autoSwap.error || "residual token remains").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")})`
    : "✅ Swap: status unavailable";
  const recoveryLine = autoSwap?.recovery_queued
    ? "\n🔁 Recovery: <b>queued for persistent recheck</b>"
    : "";
  const metaParts = [
    meta.volatility != null ? `vol ${fmtCloseNumber(meta.volatility, 4)}` : null,
    meta.binStep != null ? `step ${fmtCloseNumber(meta.binStep, 0)}` : null,
    meta.feeTvl != null ? `fee/TVL ${fmtClosePct(meta.feeTvl)}` : null,
  ].filter(Boolean);
  const metaLine = metaParts.length ? `\n📈 Meta: ${metaParts.join(" | ")}` : "";
  const cooldownLine = fmtCooldownSummary(cooldowns);
  const performanceLine = fmtPerformanceEvent(performanceEvent);
  const timingLine = timing
    ? `\n⏱ Close ${timing.close}s | ${autoSwap?.success && !autoSwap.skipped ? "Close + swap" : "Proses"} ${timing.total}s`
    : "";
  const safePair = String(pair).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html =
    `${statusIcon} <b>CLOSED</b> | ${safePair}\n` +
    `💵 PnL${estimated ? " (estimasi)" : ""}: ${valueLabel} (${pctSign}${fmtClosePct(pnlPct ?? 0)})\n` +
    `⚡ Exit: <b>${safeReason}</b>\n` +
    `🕒 Duration: ${fmtCloseDuration(meta.durationMinutes)} | ${fmtRangeHealth(meta)}` +
    metaLine +
    cooldownLine +
    performanceLine +
    `\n${swapLine}` +
    recoveryLine + timingLine;
  const outboxId = queueCriticalNotification(
    position ? `close:${position}` : `close:${pair}:${Date.now()}`,
    html,
    `Close ${pair}`,
  );
  if (outboxId) _criticalNotificationsInFlight.add(outboxId);
  try {
    const edited = messageId && await postTelegram("editMessageText", {
      message_id: messageId, text: redactLogText(html).slice(0, 4096), parse_mode: "HTML",
      ...(returnButtons ? { reply_markup: { inline_keyboard: returnButtons } } : {}),
    });
    const sent = edited || await sendCriticalHTML(html, `Close ${pair}`);
    if (sent) completeCriticalNotification(outboxId);
    else if (outboxId) log("telegram_warn", `Close notification queued for retry: ${outboxId}`);
    return sent;
  } finally {
    if (outboxId) _criticalNotificationsInFlight.delete(outboxId);
  }
}

async function notifyCloseLegacy({ pair, pnlValue, pnlUsd, pnlPct, pnlUnit = "USD", reason, autoSwap }) {
  const value = pnlValue ?? pnlUsd ?? 0;
  const sign = value >= 0 ? "+" : "";
  const valueLabel = pnlUnit === "SOL"
    ? `${sign}${value.toFixed(4)} SOL`
    : `${sign}$${value.toFixed(2)}`;
  const safeReason = String(reason || "Unspecified")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const swapLine = autoSwap
    ? autoSwap.success
      ? `\nSwap to SOL: <b>${autoSwap.dust_ignored ? "dust ignored" : autoSwap.skipped ? "no residual token found" : "confirmed"}</b>`
      : `\nSwap to SOL: <b>FAILED</b> (${redactLogText(autoSwap.error || "residual token remains").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")})`
    : "";
  const recoveryLine = autoSwap?.recovery_queued
    ? "\nRecovery: <b>queued for persistent recheck</b>"
    : "";
  return sendCriticalHTML(
    `🔒 <b>Closed</b> ${pair}\n` +
    `PnL: ${valueLabel} (${sign}${(pnlPct ?? 0).toFixed(2)}%) [${pnlUnit} mode]\n` +
    `Reason: <b>${safeReason}</b>` +
    swapLine +
    recoveryLine,
    `Close ${pair}`,
  );
}

export async function notifySwap({ inputSymbol, outputSymbol, amountIn, amountOut, tx }) {
  if (hasActiveLiveMessage()) return;
  await sendHTML(
    `🔄 <b>Swapped</b> ${inputSymbol} → ${outputSymbol}\n` +
    `In: ${amountIn ?? "?"} | Out: ${amountOut ?? "?"}\n` +
    `Tx: <code>${tx?.slice(0, 16)}...</code>`
  );
}

export async function notifyFlips({ position = null, trigger = "time", triggerReason = "FLIPS trigger", claim = null, add = null, retry = false, claimedAmount = null, phase = "result" }) {
  const pair = position?.pair || position?.pool || position?.position?.slice(0, 8) || "position";
  const number = position?.display_index != null ? `#${position.display_index} ` : "";
  const safe = (value) => String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const active = Number(position?.active_bin);
  const lower = Number(position?.lower_bin);
  const upper = Number(position?.upper_bin);
  const rangeProgress = Number.isFinite(active) && Number.isFinite(lower) && Number.isFinite(upper) && upper > lower
    ? Math.max(0, Math.min(100, ((active - lower) / (upper - lower)) * 100))
    : null;
  const rangeLine = rangeProgress == null
    ? "📏 Range: unavailable"
    : `📏 Range: ${lower} → ${upper} | active ${active} | ${rangeProgress.toFixed(1)}%`;
  if (phase === "triggered") {
    return sendHTML(
      `🔁 <b>FLIPS TRIGGERED</b>\n` +
      `Position: <b>${number}${safe(pair)}</b>\n` +
      `🎯 Trigger: <b>${safe(String(trigger).toUpperCase())}</b> — ${safe(triggerReason)}\n` +
      `${rangeLine}\n` +
      `💰 Unclaimed fee: ${position?.unclaimed_fees_usd != null ? `◎${fmtCloseNumber(position.unclaimed_fees_usd, 6)}` : "?"}\n` +
      "⚙️ Action: claim seluruh fee → add token non-SOL → CURVE\n" +
      "🔒 OOR exit tetap lebih prioritas\n" +
      "📍 Position: tetap terbuka\n" +
      "⏳ Status: PROCESSING",
    );
  }
  const claimLine = claim?.success
    ? claim?.dry_run
      ? "🧪 Claim: DRY RUN — no transaction sent"
      : `✅ Claim: completed${claimedAmount != null ? ` | token +${fmtCloseNumber(claimedAmount, 6)}` : ""}`
    : claim?.dry_run
      ? "🧪 Claim: DRY RUN — no transaction sent"
    : retry
      ? "ℹ️ Claim: not repeated; pending token add is being retried"
      : claim
      ? `❌ Claim: FAILED (${safe(redactLogText(claim.error || "unknown error").slice(0, 160))})`
      : "ℹ️ Claim: not executed";
  const addMint = add?.token_mint ? ` (${safe(String(add.token_mint).slice(0, 8))}...)` : "";
  const addLine = add?.success
    ? add?.dry_run
      ? "🧪 Add: DRY RUN — no transaction sent"
      : add?.skipped
        ? `ℹ️ Add: ${add.reason || "no non-SOL token received"}`
        : `✅ Add: ${fmtCloseNumber(add.amount ?? claimedAmount, 6)} token${addMint} added with CURVE`
    : add
      ? `❌ Add: FAILED (${safe(redactLogText(add.error || "unknown error").slice(0, 160))})`
      : "ℹ️ Add: waiting";
  const retryLine = retry || add?.recovery_required
    ? `\n🔁 Retry: ${add?.attempts ?? add?.attempt ?? "?"}/${add?.attempts ?? "3"}${add?.recovery_required ? " — limit reached, manual recovery required" : ""}`
    : "";
  const title = add?.recovery_required
    ? "FLIPS RECOVERY REQUIRED"
    : add?.success || add?.skipped
      ? "FLIPS COMPLETED"
      : claim?.success || retry
        ? "FLIPS STATUS"
        : "FLIPS FAILED";
  return sendHTML(
    `🔁 <b>${title}</b>\n` +
    `Position: <b>${number}${safe(pair)}</b>\n` +
    `🎯 Trigger: <b>${safe(String(trigger).toUpperCase())}</b> — ${safe(triggerReason)}\n` +
    `${rangeLine}\n` +
    `💰 Unclaimed fee: ${position?.unclaimed_fees_usd != null ? `◎${fmtCloseNumber(position.unclaimed_fees_usd, 6)}` : "?"}\n` +
    `⚙️ Action: claim fee → add token → CURVE\n` +
    `${claimLine}\n` +
    `${addLine}\n` +
    `💼 SOL fee: retained in wallet\n` +
    `📍 Position: unchanged` +
    retryLine,
  );
}

export async function notifyOutOfRange({ pair, minutesOOR }) {
  if (hasActiveLiveMessage()) return;
  await sendHTML(
    `⚠️ <b>Out of Range</b> ${pair}\n` +
    `Been OOR for ${minutesOOR} minutes`
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}
