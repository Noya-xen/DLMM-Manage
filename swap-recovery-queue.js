import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { log, redactLogText } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUEUE_FILE = process.env.SWAP_RECOVERY_FILE || path.join(__dirname, "swap-recovery.json");

function freshQueue() {
  return { pending: {}, completed: [] };
}

function saveJsonAtomic(filePath, data) {
  const tempFile = `${filePath}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tempFile, filePath);
}

function load() {
  let data;
  try {
    if (!fs.existsSync(QUEUE_FILE) || !fs.readFileSync(QUEUE_FILE, "utf8").trim()) {
      data = freshQueue();
      saveJsonAtomic(QUEUE_FILE, data);
    } else {
      data = JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"));
    }
  } catch {
    if (fs.existsSync(QUEUE_FILE)) {
      fs.copyFileSync(QUEUE_FILE, `${QUEUE_FILE}.corrupt-${Date.now()}`);
    }
    data = freshQueue();
    saveJsonAtomic(QUEUE_FILE, data);
    log("swap_recovery", "Recovered invalid swap-recovery.json");
  }
  if (!data.pending || typeof data.pending !== "object" || Array.isArray(data.pending)) data.pending = {};
  if (!Array.isArray(data.completed)) data.completed = [];
  return data;
}

function save(data) {
  data.completed = data.completed.slice(-100);
  saveJsonAtomic(QUEUE_FILE, data);
}

function jobId({ position, pool, base_mint }) {
  return position || `${pool || "unknown"}:${base_mint || "unknown"}`;
}

export function enqueueSwapRecovery({
  position = null,
  pool = null,
  pool_name = null,
  base_mint = null,
  amount = null,
  amount_raw = null,
  before_raw = null,
  close_slot = null,
  swap_mode = "full_balance",
  reason = null,
  error = null,
  delay_ms = 0,
} = {}) {
  const data = load();
  const id = jobId({ position, pool, base_mint });
  const previous = data.pending[id] || {};
  const now = new Date().toISOString();
  data.pending[id] = {
    id,
    position: position || previous.position || null,
    pool: pool || previous.pool || null,
    pool_name: pool_name || previous.pool_name || null,
    base_mint: base_mint || previous.base_mint || null,
    amount: amount != null && Number.isFinite(Number(amount)) ? Number(amount) : (previous.amount ?? null),
    amount_raw,
    before_raw,
    close_slot,
    swap_mode: swap_mode || previous.swap_mode || "full_balance",
    reason: reason || previous.reason || null,
    last_error: redactLogText(error || previous.last_error) || null,
    attempts: previous.attempts || 0,
    created_at: previous.created_at || now,
    updated_at: now,
    next_retry_at: new Date(Date.now() + Math.max(0, Number(delay_ms) || 0)).toISOString(),
  };
  save(data);
  log("swap_recovery", `Queued ${id.slice(0, 12)} for persistent post-close swap recovery`);
  return data.pending[id];
}

export function getDueSwapRecoveries({ limit = 5, now = Date.now() } = {}) {
  return Object.values(load().pending)
    .filter((job) => !job.next_retry_at || new Date(job.next_retry_at).getTime() <= now)
    .sort((a, b) => String(a.next_retry_at || "").localeCompare(String(b.next_retry_at || "")))
    .slice(0, limit);
}

export function recordSwapRecoveryFailure(id, {
  base_mint = null,
  error = null,
  remaining_balance = null,
  retry_delay_ms = 60_000,
} = {}) {
  const data = load();
  const job = data.pending[id];
  if (!job) return null;
  job.base_mint = base_mint || job.base_mint || null;
  job.last_error = redactLogText(error || "Recovery attempt failed");
  job.remaining_balance = remaining_balance;
  job.attempts = (job.attempts || 0) + 1;
  job.updated_at = new Date().toISOString();
  job.next_retry_at = new Date(Date.now() + Math.max(1_000, Number(retry_delay_ms) || 60_000)).toISOString();
  save(data);
  return job;
}

export function completeSwapRecovery(id, result = {}) {
  const data = load();
  const job = data.pending[id];
  if (!job) return false;
  delete data.pending[id];
  data.completed.push({
    ...job,
    completed_at: new Date().toISOString(),
    result,
  });
  save(data);
  return true;
}

export function getSwapRecoveryQueue() {
  return load();
}
