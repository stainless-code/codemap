import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CodemapUserConfig } from "../config-schema";
import { REMOVED_SETTING_REASONS } from "../renames";
import { STATE_CONFIG_BASENAMES, writeToStateDir } from "./state-dir";

export interface EnsureStateConfigResult {
  found: (typeof STATE_CONFIG_BASENAMES)[number] | undefined;
  written: boolean;
  warnings: string[];
}

export async function ensureStateConfig(
  stateDir: string,
): Promise<EnsureStateConfigResult> {
  for (const basename of STATE_CONFIG_BASENAMES) {
    const path = join(stateDir, basename);
    if (!existsSync(path)) continue;

    if (basename !== "config.json") {
      return { found: basename, written: false, warnings: [] };
    }

    const raw = readFileSync(path, "utf-8");
    const warnings: string[] = [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      warnings.push(
        `${path}: invalid JSON, leaving file alone (${err instanceof Error ? err.message : String(err)})`,
      );
      for (const w of warnings) console.warn(w);
      return { found: basename, written: false, warnings };
    }

    const { codemapUserConfigSchema } = await import("../config-schema");
    const result = codemapUserConfigSchema.passthrough().safeParse(parsed);
    if (!result.success) {
      for (const issue of result.error.issues) {
        warnings.push(
          `${path}: ${issue.path.join(".") || "(root)"} — ${issue.message}`,
        );
      }
      for (const w of warnings) console.warn(w);
      return { found: basename, written: false, warnings };
    }

    const known = pickKnown(
      result.data,
      new Set(Object.keys(codemapUserConfigSchema.shape)),
    );
    const droppedKeys = Object.keys(result.data).filter((k) => !(k in known));
    for (const k of droppedKeys) {
      const reason = REMOVED_SETTING_REASONS.get(k);
      warnings.push(
        `${path}: unknown key "${k}" pruned${reason ? `. ${reason}.` : ""}`,
      );
    }
    const sorted = sortKeys(known);
    const next = `${JSON.stringify(sorted, null, 2)}\n`;
    if (next === raw) {
      return { found: basename, written: false, warnings };
    }
    for (const w of warnings) console.warn(w);
    writeToStateDir(stateDir, () => writeFileSync(path, next, "utf-8"));
    return { found: basename, written: true, warnings };
  }
  return { found: undefined, written: false, warnings: [] };
}

function pickKnown(
  obj: Record<string, unknown>,
  known: ReadonlySet<string>,
): CodemapUserConfig {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (known.has(k)) out[k] = v;
  }
  return out as CodemapUserConfig;
}

function sortKeys<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(
    Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)),
  ) as T;
}
