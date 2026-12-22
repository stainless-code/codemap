import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveStateDir } from "./state-dir";

/**
 * Shared version-pin rules for the CLI launcher and the Action's resolver.
 * `scripts/codemap-invocation.mjs` mirrors these; keep them in sync.
 */

export const VERSION_PIN_FILENAME = "version";

export const VERSION_PIN_RE =
  /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?(?:\+[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;

export interface VersionPinPathOptions {
  /** Action `state-dir` / CLI `--state-dir`. */
  stateDir?: string | undefined;
  /** `CODEMAP_STATE_DIR` value; defaults to `process.env.CODEMAP_STATE_DIR`. */
  env?: string | undefined;
}

/** Resolve `<state-dir>/version` with the same rule everywhere. */
export function resolveVersionPinPath(
  projectRoot: string,
  opts: VersionPinPathOptions = {},
): string {
  return join(
    resolveStateDir({
      root: projectRoot,
      cliFlag: opts.stateDir,
      env: opts.env ?? process.env.CODEMAP_STATE_DIR,
    }),
    VERSION_PIN_FILENAME,
  );
}

/** Validate and normalise one pin file's contents. */
export function parseVersionPin(raw: string, pinPath: string): string {
  const pin = raw.trim().replace(/^v/, "");
  if (/[\s]/.test(pin) || !VERSION_PIN_RE.test(pin)) {
    throw new Error(
      `invalid version pin in ${pinPath}: ${JSON.stringify(raw.trim().slice(0, 60))} is not one exact version (expected e.g. 0.12.0)`,
    );
  }
  return pin;
}

/** Read a project pin; `undefined` when the file does not exist. */
export function readVersionPin(pinPath: string): string | undefined {
  if (!existsSync(pinPath)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(pinPath, "utf8");
  } catch (err) {
    throw new Error(
      `could not read the version pin in ${pinPath} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return parseVersionPin(raw, pinPath);
}
