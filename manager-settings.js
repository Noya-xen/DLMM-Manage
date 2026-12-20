import path from "path";
import { fileURLToPath } from "url";
import { config } from "./config.js";
import { loadRecoverableJson, saveJsonAtomic } from "./json-store.js";
import { log } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_FILE = process.env.BOT_SETTINGS_FILE || path.join(__dirname, "bot-settings.json");

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function booleanOr(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return fallback;
}

function defaults() {
  return {
    version: 1,
    global: {
      takeProfitPct: numberOr(config.management.takeProfitPct, 20),
      trailingTakeProfit: booleanOr(config.management.trailingTakeProfit, true),
      trailingTriggerPct: numberOr(config.management.trailingTriggerPct, 2.5),
      trailingDropPct: numberOr(config.management.trailingDropPct, 0.5),
      trailingProfitFloorPct: numberOr(config.management.trailingProfitFloorPct, 0),
      outOfRangeBinsToClose: numberOr(config.management.outOfRangeBinsToClose, 10),
      outOfRangePumpWaitMinutes: numberOr(config.management.outOfRangePumpWaitMinutes, 30),
      defaultStrategy: config.flips?.enabled ? "flips" : "manual",
      flips: {
        enabled: booleanOr(config.flips?.enabled, false),
        rangeTriggerPct: numberOr(config.flips?.rangeTriggerPct, 50),
        intervalHours: numberOr(config.flips?.intervalHours, 5),
        curveStrategy: "curve",
        maxRetries: Math.max(1, Math.round(numberOr(config.flips?.maxRetries, 3))),
        applyToExisting: booleanOr(config.flips?.applyToExisting, true),
      },
    },
    positions: {},
  };
}

function normalize(raw) {
  const base = defaults();
  const source = raw && typeof raw === "object" ? raw : {};
  const global = source.global && typeof source.global === "object" ? source.global : {};
  const flips = global.flips && typeof global.flips === "object" ? global.flips : {};
  const positions = source.positions && typeof source.positions === "object" && !Array.isArray(source.positions)
    ? source.positions
    : {};

  return {
    version: 1,
    global: {
      ...base.global,
      ...global,
      takeProfitPct: Math.max(0, numberOr(global.takeProfitPct, base.global.takeProfitPct)),
      trailingTakeProfit: booleanOr(global.trailingTakeProfit, base.global.trailingTakeProfit),
      trailingTriggerPct: Math.max(0, numberOr(global.trailingTriggerPct, base.global.trailingTriggerPct)),
      trailingDropPct: Math.max(0, numberOr(global.trailingDropPct, base.global.trailingDropPct)),
      trailingProfitFloorPct: Math.max(0, numberOr(global.trailingProfitFloorPct, base.global.trailingProfitFloorPct)),
      outOfRangeBinsToClose: Math.max(0, Math.round(numberOr(global.outOfRangeBinsToClose, base.global.outOfRangeBinsToClose))),
      outOfRangePumpWaitMinutes: Math.max(0, Math.round(numberOr(global.outOfRangePumpWaitMinutes, base.global.outOfRangePumpWaitMinutes))),
      defaultStrategy: global.defaultStrategy === "flips" ? "flips" : "manual",
      flips: {
        ...base.global.flips,
        ...flips,
        enabled: booleanOr(flips.enabled, base.global.flips.enabled),
        rangeTriggerPct: Math.max(0, Math.min(100, numberOr(flips.rangeTriggerPct, base.global.flips.rangeTriggerPct))),
        intervalHours: Math.max(0.01, numberOr(flips.intervalHours, base.global.flips.intervalHours)),
        curveStrategy: "curve",
        maxRetries: Math.max(1, Math.min(5, Math.round(numberOr(flips.maxRetries, base.global.flips.maxRetries)))),
        applyToExisting: booleanOr(flips.applyToExisting, base.global.flips.applyToExisting),
      },
    },
    positions,
  };
}

function load() {
  const loaded = loadRecoverableJson(
    SETTINGS_FILE,
    defaults,
    { label: "bot-settings.json", log: (message) => log("settings_recovery", message) },
  );
  const normalized = normalize(loaded);
  if (JSON.stringify(loaded) !== JSON.stringify(normalized)) saveJsonAtomic(SETTINGS_FILE, normalized);
  return normalized;
}

function save(settings) {
  saveJsonAtomic(SETTINGS_FILE, normalize(settings));
}

export function getManagerSettings() {
  return load();
}

export function getGlobalSettings() {
  return load().global;
}

export function getPositionOverride(positionAddress) {
  if (!positionAddress) return {};
  return load().positions[positionAddress] || {};
}

export function getEffectivePositionSettings(positionAddress) {
  const settings = load();
  const override = positionAddress ? settings.positions[positionAddress] || {} : {};
  const global = settings.global;
  const selectedStrategy = override.strategy || (global.flips.enabled && global.defaultStrategy === "flips" ? "flips" : "manual");
  return {
    ...global,
    ...override,
    strategy: selectedStrategy,
    flips: {
      ...global.flips,
      ...(override.flips || {}),
    },
  };
}

export function updateGlobalSettings(patch = {}) {
  const settings = load();
  settings.global = normalize({ global: { ...settings.global, ...patch }, positions: settings.positions }).global;
  save(settings);
  return settings.global;
}

export function updateGlobalFlips(patch = {}) {
  const settings = load();
  settings.global = normalize({
    global: { ...settings.global, flips: { ...settings.global.flips, ...patch } },
    positions: settings.positions,
  }).global;
  if (settings.global.flips.enabled) settings.global.defaultStrategy = "flips";
  save(settings);
  return settings.global;
}

export function updatePositionSettings(positionAddress, patch = {}) {
  if (!positionAddress) throw new Error("Position address is required");
  const settings = load();
  settings.positions[positionAddress] = {
    ...(settings.positions[positionAddress] || {}),
    ...patch,
  };
  save(settings);
  return settings.positions[positionAddress];
}

export function setPositionStrategy(positionAddress, strategy) {
  const normalized = strategy === "flips" ? "flips" : "manual";
  return updatePositionSettings(positionAddress, { strategy: normalized });
}

