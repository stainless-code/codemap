import { isDeepStrictEqual } from "node:util";

import type { CodemapUserConfig, GateConfig } from "../config";
import type { GateEnvelope } from "./gate-engine";
import type { LoadedRecipes } from "./recipes-loader";

/** A setting of a gate, or a part of the project recipe behind it. */
export type GateSetting =
  | "level"
  | "scope"
  | "max"
  | "recipe"
  | "params"
  | "sql"
  | "message"
  | "recipe_sql"
  | "recipe_params"
  | "recipe_identity";

export interface GateSettingChange {
  setting: GateSetting;
  /** At the merge base. `null` when it isn't set there. */
  from: unknown;
  /** In this change. `null` when it isn't set there. */
  to: unknown;
}

export type GateChange =
  | { name: string; change: "added" | "removed" }
  | { name: string; change: "changed"; settings: GateSettingChange[] };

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

const COUNTED_SETTINGS = [
  "include",
  "excludeDirNames",
  "skipBundledFiles",
  "tsconfigPath",
  "fts5",
  "clones",
  "churn",
  "synthesis",
  "boundaries",
  "rules",
] as const satisfies readonly (keyof CodemapUserConfig)[];

export function changedSettings(
  from: CodemapUserConfig,
  to: CodemapUserConfig,
): string[] {
  return COUNTED_SETTINGS.filter(
    (key) => !isDeepStrictEqual(from[key], to[key]),
  );
}

export function compareGates(base: GateSource, head: GateSource): GateChanges {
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
  return { gates, settings: changedSettings(base.config, head.config) };
}

function settingsOf(
  gate: GateConfig,
  { recipes }: LoadedRecipes,
): Record<GateSetting | Exclude<keyof GateConfig, "name">, unknown> {
  const recipe = recipes.find(({ id }) => id === gate.recipe);
  return {
    level: gate.level,
    scope: gate.scope ?? "all",
    max: gate.max ?? 0,
    recipe: gate.recipe,
    params: gate.params,
    sql: gate.sql,
    message: gate.message,
    recipe_sql: recipe?.sql.replaceAll("\r\n", "\n"),
    recipe_params: recipe?.params,
    recipe_identity: recipe?.identity,
  };
}

function compareSettings(
  before: Record<GateSetting, unknown>,
  after: Record<GateSetting, unknown>,
): GateSettingChange[] {
  const isOtherRecipe = before.recipe !== after.recipe;
  return (Object.keys(before) as GateSetting[])
    .filter((setting) => !(isOtherRecipe && setting.startsWith("recipe_")))
    .filter((setting) => !isDeepStrictEqual(before[setting], after[setting]))
    .map((setting) => ({
      setting,
      from: before[setting] ?? null,
      to: after[setting] ?? null,
    }));
}

export function describeGateCount({
  count,
  max,
}: Pick<GateEnvelope["gates"][number], "count" | "max">): string {
  return `${count} found, your limit is ${max}`;
}

const LONG_SETTINGS: Partial<Record<GateSetting, string>> = {
  sql: "SQL",
  message: "message",
  recipe_sql: "SQL of the recipe",
  recipe_params: "params of the recipe",
  recipe_identity: "identity of the recipe",
};

function describeSetting({ setting, from, to }: GateSettingChange): string {
  const long = LONG_SETTINGS[setting];
  if (long !== undefined) return `${long} changed`;
  const show = (value: unknown) =>
    value === null
      ? "none"
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  return `${setting === "max" ? "limit" : setting} ${show(from)} → ${show(to)}`;
}

function describeGateChange(gate: GateChange): string {
  switch (gate.change) {
    case "added": {
      return `Gate "${gate.name}" added in this change. It counts after the merge.`;
    }
    case "removed": {
      return `Gate "${gate.name}" removed in this change. It counts until the merge.`;
    }
    case "changed": {
      return `Gate "${gate.name}": ${gate.settings.map(describeSetting).join(", ")} in this change. The new version counts after the merge.`;
    }
  }
}

export function describeGateChanges(
  changes: GateChanges | undefined,
): string[] {
  if (changes === undefined) return [];
  if ("unread" in changes) return [changes.unread];
  const settings =
    changes.settings.length === 0
      ? []
      : [
          `This change alters ${changes.settings.join(", ")} in the config. The new version counts after the merge.`,
        ];
  return [...changes.gates.map(describeGateChange), ...settings];
}
