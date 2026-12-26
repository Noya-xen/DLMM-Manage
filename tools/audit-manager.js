import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runtimeFiles = [
  "index.js",
  "manager.js",
  "manager-settings.js",
  "telegram-ui.js",
  "telegram.js",
  "flips.js",
  "exit-rules.js",
  "liquidity-guard.js",
  "tools/pnl.js",
  "execution.js",
  "state.js",
  "tools/dlmm.js",
  "recovery.js",
  "wallet-history.js",
  "wallet-activity.js",
  "briefing.js",
  "config.js",
];
const forbiddenImports = [
  /from\s+["']\.\/?agent\.js["']/,
  /from\s+["']\.\/?hivemind\.js["']/,
  /from\s+["']\.\/?pool-memory\.js["']/,
  /from\s+["'][^"']*token-blacklist\.js["']/,
  /from\s+["'][^"']*screening\.js["']/,
  /from\s+["'][^"']*executor\.js["']/,
];

const exported = new Map();
const errors = [];
for (const file of runtimeFiles) {
  const full = path.join(root, file);
  const source = fs.readFileSync(full, "utf8");
  for (const pattern of forbiddenImports) {
    if (pattern.test(source)) errors.push(`${file}: forbidden dependency ${pattern}`);
  }
  if (/agentLoop|openai/i.test(source)) errors.push(`${file}: AI runtime reference found`);
  for (const match of source.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) {
    const name = match[1];
    if (exported.has(name)) errors.push(`duplicate exported function ${name}: ${exported.get(name)} and ${file}`);
    else exported.set(name, file);
  }
}

// Verify that every relative import reachable from the actual entrypoint
// exists after the legacy AI/screener modules were removed.
const queue = ["index.js"];
const reachable = new Set();
while (queue.length) {
  const file = queue.shift();
  if (reachable.has(file)) continue;
  reachable.add(file);
  const full = path.join(root, file);
  if (!fs.existsSync(full)) {
    errors.push(`missing reachable import: ${file}`);
    continue;
  }
  const source = fs.readFileSync(full, "utf8");
  for (const match of source.matchAll(/(?:import|export)\s+(?:[^'\"]*?from\s+)?['\"](\.\.?\/[^'\"]+)['\"]/g)) {
    let dependency = path.normalize(path.join(path.dirname(file), match[1]));
    if (!path.extname(dependency)) dependency += ".js";
    queue.push(dependency);
  }
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`manager audit: ok (${runtimeFiles.length} runtime files, ${reachable.size} reachable files, ${exported.size} unique exports)`);
}
