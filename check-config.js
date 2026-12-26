import { config, getConfigWarnings } from "./config.js";
import { getCredentialErrors, getCredentialWarnings, jupiterApiKey } from "./credentials.js";

// Run before any bot workers are imported. This also serves as an offline
// preflight for a VPS update while the previous process is still running.
for (const warning of [...getConfigWarnings(), ...getCredentialWarnings()]) console.warn("[config]", warning);
const errors = getCredentialErrors();
if (errors.length) {
  for (const message of errors) console.error("[config]", message);
  process.exit(1);
}
if (!jupiterApiKey) console.warn("[config] JUPITER_API_KEY is empty. Swaps will use keyless requests.");
console.log(`[config] Local checks passed (${config.runtime.dryRun ? "DRY RUN" : "LIVE"}).`);
