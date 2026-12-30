import { isDeepStrictEqual } from "node:util";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig, GateConfig } from "../config";
import type { CountedGate, GateEnvelope } from "./gate-engine";
import { describeGrownCycle } from "./import-cycles";
import type { LoadedRecipes } from "./recipes-loader";

/** A setting of a gate. `recipe_file` is the project recipe behind it. */
export type GateSetting =
  | "level"
  | "scope"
  | "max"
  | "recipe"
  | "params"
  | "sql"
  | "message"
  | "recipe_file";

/** Without `from` and `to` for text and SQL: the diff shows these better. */
export interface GateSettingChange {
  setting: GateSetting;
  /** At the merge base. `null` when it isn't set there. */
  from?: unknown;
  /** In this change. `null` when it isn't set there. */
  to?: unknown;
}

/** The new version, tried on the code of this change. It doesn't count yet. */
export type GateTrial =
  | { count: number; counted?: string; max: number; warnings?: string[] }
  | { error: string };

export type GateChange =
  | { name: string; change: "removed" }
  | { name: string; change: "added"; after_merge?: GateTrial }
  | {
      name: string;
      change: "changed";
      settings: GateSettingChange[];
      after_merge?: GateTrial;
    };

/**
 * What a change does to the gates and to the other settings that decide what
 * they count. `unread` says why Codemap can't tell.
 */
export type GateChanges =
  | { gates: GateChange[]; settings: string[] }
  | { unread: string };

export interface GateSource {
  config: CodemapUserConfig;
  recipes: LoadedRecipes;
}

function countedSettings(
  root: string,
  { tsconfigPath, ...user }: CodemapUserConfig,
) {
  const config = resolveCodemapConfig(root, user);
  return {
    include: config.include,
    excludeDirNames: [config.excludeDirNames, config.excludeTrackedDirNames],
    skipBundledFiles: config.skipBundledFiles,
    tsconfigPath,
    clones: config.clones,
    churn: config.churn,
    boundaries: config.boundaries,
    rules: config.rules,
    entryFiles: config.entryFiles,
  };
}

export function changedSettings(
  root: string,
  from: CodemapUserConfig,
  to: CodemapUserConfig,
): string[] {
  const after = new Map(Object.entries(countedSettings(root, to)));
  return Object.entries(countedSettings(root, from))
    .filter(([key, value]) => !isDeepStrictEqual(value, after.get(key)))
    .map(([key]) => key);
}

export function compareGates(
  root: string,
  base: GateSource,
  head: GateSource,
): GateChanges {
  const before = new Map(base.config.gates?.map((gate) => [gate.name, gate]));
  const after = new Map(head.config.gates?.map((gate) => [gate.name, gate]));
  const gates: GateChange[] = [];
  for (const [name, gate] of before) {
    const next = after.get(name);
    if (next === undefined) {
      gates.push({ name, change: "removed" });
      continue;
    }
    const settings = compareSettings(
      settingsOf(gate, base.recipes),
      settingsOf(next, head.recipes),
    );
    if (settings.length > 0) gates.push({ name, change: "changed", settings });
  }
  for (const name of after.keys()) {
    if (!before.has(name)) gates.push({ name, change: "added" });
  }
  return { gates, settings: changedSettings(root, base.config, head.config) };
}

export function newGates(
  changes: GateChanges,
  gates: readonly GateConfig[] = [],
): GateConfig[] {
  if ("unread" in changes) return [];
  const names = new Set(changes.gates.map(({ name }) => name));
  return gates.filter(({ name }) => names.has(name));
}

function settingsOf(
  gate: GateConfig,
  { recipes }: LoadedRecipes,
): Record<GateSetting, unknown> {
  const recipe = recipes.find(({ id }) => id === gate.recipe);
  return {
    level: gate.level,
    scope: gate.scope ?? "all",
    max: gate.max ?? 0,
    recipe: gate.recipe,
    params: gate.params,
    sql: gate.sql,
    message: gate.message,
    recipe_file: recipe && [
      recipe.sql.replaceAll("\r\n", "\n"),
      recipe.params,
      recipe.identity,
      recipe.group,
    ],
  };
}

const TEXT_SETTINGS: Partial<Record<GateSetting, string>> = {
  sql: "SQL",
  message: "message",
  recipe_file: "recipe file",
};

function compareSettings(
  before: Record<GateSetting, unknown>,
  after: Record<GateSetting, unknown>,
): GateSettingChange[] {
  const isSameRecipe = before.recipe === after.recipe;
  return (Object.keys(before) as GateSetting[])
    .filter((setting) => isSameRecipe || setting !== "recipe_file")
    .filter((setting) => !isDeepStrictEqual(before[setting], after[setting]))
    .map((setting) =>
      setting in TEXT_SETTINGS
        ? { setting }
        : {
            setting,
            from: before[setting] ?? null,
            to: after[setting] ?? null,
          },
    );
}

export function describeGateCount({
  count,
  counted = `${count} found`,
  max,
}: Pick<CountedGate, "count" | "counted" | "max">): string {
  return `${counted}, your limit is ${max}`;
}

export const describeBrokenGates = ({ gates }: GateEnvelope): string[] =>
  gates
    .filter((gate) => "error" in gate)
    .map(({ name, error }) => `Gate "${name}" can't run: ${error}`);

function describeSetting({ setting, from, to }: GateSettingChange): string {
  const text = TEXT_SETTINGS[setting];
  if (text !== undefined) return `${text} changed`;
  const show = (value: unknown) =>
    typeof value === "string" ? value : JSON.stringify(value);
  return `${setting === "max" ? "limit" : setting} ${show(from)} → ${show(to)}`;
}

function describeTrial(trial: GateTrial | undefined, hasOldSettings: boolean) {
  const how = hasOldSettings ? " (tried with the old settings)" : "";
  if (trial === undefined) return "It counts after the merge.";
  if ("error" in trial) return `It can't run${how}: ${trial.error}`;
  const { count, counted = `${count} found`, max, warnings = [] } = trial;
  const result = `It counts after the merge${how}: ${counted}, limit ${max}.`;
  return [result, ...warnings].join(" ");
}

export function describeGateChanges(
  changes: GateChanges | undefined,
): string[] {
  if (changes === undefined) return [];
  if ("unread" in changes) return [changes.unread];
  const { gates, settings } = changes;
  const lines = gates.map((gate) => {
    if (gate.change === "removed") {
      return `Gate "${gate.name}" removed in this change. It counts until the merge.`;
    }
    const what =
      gate.change === "added"
        ? " added"
        : `: ${gate.settings.map(describeSetting).join(", ")}`;
    const trial = describeTrial(gate.after_merge, settings.length > 0);
    return `Gate "${gate.name}"${what} in this change. ${trial}`;
  });
  if (settings.length > 0) {
    lines.push(
      `This change alters ${settings.join(", ")} in the config. The new version counts after the merge.`,
    );
  }
  return lines;
}

export const describeGateNotes = ({
  grown_cycles = [],
  warnings = [],
}: Pick<CountedGate, "grown_cycles" | "warnings">): string[] => [
  ...grown_cycles.map((cycle) => describeGrownCycle(cycle)),
  ...warnings,
];

function describeGateWarnings(gates: GateEnvelope["gates"]): string[] {
  const namesByWarning = new Map<string, string[]>();
  for (const { name, ...gate } of gates) {
    if ("error" in gate) continue;
    for (const warning of describeGateNotes(gate)) {
      const names = namesByWarning.get(warning) ?? [];
      namesByWarning.set(warning, [...names, `"${name}"`]);
    }
  }
  return [...namesByWarning].map(
    ([warning, names]) =>
      `Gate${names.length === 1 ? "" : "s"} ${names.join(", ")}: ${warning}`,
  );
}

export const describeGateNotices = (result: GateEnvelope): string[] => [
  ...(result.generalWarning === undefined ? [] : [result.generalWarning]),
  ...describeGateWarnings(result.gates),
  ...describeGateChanges(result.changes),
];
