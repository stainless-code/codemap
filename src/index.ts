import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { LegacyChurnRefusalError } from "./application/index-engine";
import { main } from "./cli/index.js";

export * from "./api";
export { BUILTIN_ADAPTERS, getAdapterForExtension } from "./adapters/builtin";
export type {
  LanguageAdapter,
  ParsedFilePayload,
  ParseContext,
} from "./adapters/types";
export {
  codemapUserConfigSchema,
  defineConfig,
  parseCodemapUserConfig,
  type CodemapUserConfig,
  type ResolvedCodemapConfig,
  type ResolvedRulePack,
} from "./config";
export type {
  ResolutionCoverage,
  UnresolvedSpecifier,
} from "./application/resolution-coverage";
export type { ParsedFile } from "./parsed-types";
export type { CssImportRow } from "./css-parser";
export { CODEMAP_VERSION } from "./version";

function isMainModule(): boolean {
  if (
    typeof import.meta !== "undefined" &&
    (import.meta as { main?: boolean }).main
  ) {
    return true;
  }
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const modulePath = fileURLToPath(import.meta.url);
    const argPath = resolve(arg1);
    if (modulePath === argPath) return true;
    return realpathSync(modulePath) === realpathSync(argPath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    // A legacy-churn refusal stops the rebuild with nothing dropped: it is a
    // user-facing stop with a recovery message, not a crash, so print the
    // message alone instead of a stack trace. Reached from the auto-index path
    // too (`codemap query` / `context` / `affected`), which has no catch of its
    // own; `codemap index` maps it the same way.
    if (err instanceof LegacyChurnRefusalError) {
      console.error(`codemap: ${err.message}`);
      process.exit(1);
    }
    console.error(err);
    process.exit(1);
  });
}
