import fs from "fs";

function cloneDefault(defaultValue) {
  return typeof defaultValue === "function"
    ? defaultValue()
    : structuredClone(defaultValue);
}

function atomicWriteJson(filePath, data) {
  const tempFile = `${filePath}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2));
  fs.renameSync(tempFile, filePath);
}

export function loadRecoverableJson(filePath, defaultValue, { label, log } = {}) {
  const fresh = () => cloneDefault(defaultValue);
  if (!fs.existsSync(filePath)) {
    const initial = fresh();
    atomicWriteJson(filePath, initial);
    return initial;
  }

  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.trim()) {
    const initial = fresh();
    atomicWriteJson(filePath, initial);
    log?.(`${label || filePath} was empty; initialized a fresh data file`);
    return initial;
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JSON root must be an object");
    }
    return parsed;
  } catch (error) {
    const backupPath = `${filePath}.corrupt-${Date.now()}`;
    fs.copyFileSync(filePath, backupPath);
    const initial = fresh();
    atomicWriteJson(filePath, initial);
    log?.(`${label || filePath} was invalid; backed up to ${backupPath} and initialized fresh data (${error.message})`);
    return initial;
  }
}

export function saveJsonAtomic(filePath, data) {
  atomicWriteJson(filePath, data);
}
