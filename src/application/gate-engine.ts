import { join } from "node:path";

import type { GateConfig } from "../config";
import { diffRows } from "../diff-rows";
import {
  filterRowsByChangedFiles,
  getFilesChangedSince,
  PATH_COLUMNS,
} from "../git-changed";
import { gitSpawnEnv } from "../git-env";
import { getStateDir, isEphemeralMode } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import type { CodemapDatabase } from "../sqlite-db";
import { answerActions } from "./answer-notes";
import { makeWorktreeReindex } from "./audit-engine";
import { resolveMergeBase, withWorktreeSnapshot } from "./audit-worktree";
import {
  getFileHashesForRows,
  normaliseRecipeParams,
  withSignalIds,
} from "./decision-surface";
import { hydrateEditRows } from "./edit-rows";
import { withQueryRows } from "./index-engine";
import { findMissingData } from "./missing-data";
import { formatGateAnnotations, formatGateSarif } from "./output-formatters";
import { renderGateComment } from "./pr-comment-engine";
import type { QueryBindValue } from "./query-engine";
import {
  getQueryRecipeActionsRendered,
  getQueryRecipeIdentity,
  getQueryRecipeParams,
  getQueryRecipeSql,
  brokenRecipeError,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import { validateRecipeSql } from "./recipes-loader";
import type { RecipeAction } from "./recipes-loader";
import { queryRowKey } from "./row-identity";
import { STATE_CONFIG_BASENAMES } from "./state-dir";

export function noGatesWarning(stateDir: string): string {
  const looked = STATE_CONFIG_BASENAMES.map((basename) =>
    join(stateDir, basename),
  ).join(", ");
  return `No gates are configured (looked in ${looked}).`;
}

export interface GateEnvelope {
  status: "pass" | "warn" | "fail";
  generalWarning?: string;
  gates: {
    name: string;
    level: "error" | "warning" | "note";
    status: "pass" | "fail";
    count: number;
    max: number;
    /** What to do with a row, from the recipe. */
    actions?: readonly RecipeAction[];
    rows: Record<string, unknown>[];
  }[];
}

function isGateRow(row: unknown): row is Record<string, unknown> {
  return typeof row === "object" && row !== null && !Array.isArray(row);
}

/**
 * The first gate whose scope makes `runGates` need a base: `introduced`
 * snapshots it, `changed` diffs the live index against it. Every other gate
 * evaluates without one.
 */
export function findScopedGate(
  config: readonly GateConfig[],
): GateConfig | undefined {
  return (
    config.find((gate) => gate.scope === "introduced") ??
    config.find((gate) => gate.scope === "changed")
  );
}

/**
 * The `base` a scoped gate requires, or the refusal naming it.
 *
 * Shared with `Codemap#gate()`, which runs it before its in-memory build: the
 * requirement is decided by the config and the argument alone, so neither path
 * pays for a whole index to learn `--base` is missing.
 */
export function requireGateBase(
  gate: GateConfig,
  base: string | undefined,
): string {
  if (base === undefined) {
    throw new Error(
      `Gate "${gate.name}" scope "${gate.scope}" requires --base <ref>.`,
    );
  }
  return base;
}

/**
 * True when this gate set needs a base snapshot: at least one
 * `introduced`-scoped gate makes `runGates` materialise the base and reindex it
 * under `<state-dir>/audit-cache/`. A `changed`-scoped gate with `--base` only
 * filters the live index against `getFilesChangedSince` and needs no snapshot.
 */
export function requiresBaseSnapshot(config: readonly GateConfig[]): boolean {
  return config.some((gate) => gate.scope === "introduced");
}

/**
 * Refuse a gate set that needs a base snapshot in ephemeral mode, before any
 * git process or in-memory build: the snapshot is exactly the `<state-dir>`
 * write ephemeral mode promises not to make. An absent `base` is left to
 * `runGates`'s own `--base` requirement, so that error is the one reported.
 */
export function assertBaseSnapshotGateAllowed(
  config: readonly GateConfig[],
  base: string | undefined,
): void {
  if (base === undefined || !requiresBaseSnapshot(config)) return;
  if (!isEphemeralMode()) return;
  throw new Error(
    `ephemeral mode can't evaluate base-scoped gates (they snapshot the base into ${getStateDir()}/audit-cache/); run without ephemeral`,
  );
}

function evaluateGate(
  gate: GateConfig,
  baseDb: CodemapDatabase | undefined,
  changedFiles: Set<string> | undefined,
  root: string,
): GateEnvelope["gates"][number] {
  const { name, level, recipe, params } = gate;
  const max = gate.max ?? 0;
  const sql = recipe === undefined ? gate.sql : getQueryRecipeSql(recipe);
  if (sql === undefined)
    throw new Error(
      `Gate "${name}" recipe: ${brokenRecipeError(recipe!) ?? `unknown recipe "${recipe}".`}`,
    );

  const source = recipe === undefined ? "sql" : "recipe";
  let bindValues: QueryBindValue[] | undefined;
  let signalParams: Record<string, string> = {};
  let signalIdentity: readonly string[] | undefined;
  if (recipe === undefined) {
    try {
      validateRecipeSql(name, "gates config", sql);
    } catch (error) {
      throw new Error(
        `Gate "${name}" sql: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    const declared = getQueryRecipeParams(recipe);
    const resolved = resolveRecipeParams({
      recipeId: recipe,
      declared,
      provided: params,
    });
    if (!resolved.ok)
      throw new Error(`Gate "${name}" params: ${resolved.error}`);
    bindValues = resolved.values;
    signalParams = normaliseRecipeParams(declared, resolved.values);
    signalIdentity = getQueryRecipeIdentity(recipe);
  }

  let baseRows: unknown[] | undefined;
  if (gate.scope === "introduced" && baseDb !== undefined) {
    try {
      baseRows = baseDb.query(sql).all(...(bindValues ?? []));
    } catch (error) {
      throw new Error(
        `Gate "${name}" comparison: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  let rows: unknown[] = [];
  let invalidRows = false;
  try {
    // One snapshot: an index commit in between would pair rows with the wrong hashes.
    const evaluated = withQueryRows(
      sql,
      bindValues,
      (
        found,
        db,
      ): {
        invalid: boolean;
        rows: unknown[];
      } => {
        const missing = findMissingData(db, {
          sql,
          recipeId: recipe,
          bindValues: bindValues ?? [],
        }).find(({ isBlind }) => isBlind);
        if (missing !== undefined) throw new Error(missing.message);
        let selected: unknown[] = found;
        if (baseRows !== undefined) {
          const identity =
            recipe === undefined ? undefined : getQueryRecipeIdentity(recipe);
          selected = diffRows(baseRows, selected, (row) =>
            queryRowKey(row, identity),
          ).added;
        }
        if (gate.scope === "changed" && changedFiles !== undefined) {
          // Query's changed-file filter preserves rows without paths. Gates require a match.
          const located = selected.filter(
            (row) =>
              typeof row === "object" &&
              row !== null &&
              PATH_COLUMNS.some(
                (column) =>
                  column in row && typeof Reflect.get(row, column) === "string",
              ),
          );
          selected = filterRowsByChangedFiles(located, changedFiles);
        }
        if (!selected.every(isGateRow)) {
          return { invalid: true, rows: selected };
        }
        const hydrated = hydrateEditRows(selected, db, {
          recipeId: recipe,
          root,
        });
        const withIds = withSignalIds({
          rows: hydrated,
          recipeId: recipe ?? null,
          sql,
          params: signalParams,
          identity: signalIdentity,
          fileHashes: getFileHashesForRows(db, hydrated),
        });
        return { invalid: false, rows: withIds };
      },
    );
    invalidRows = evaluated.invalid;
    rows = evaluated.rows;
  } catch (error) {
    throw new Error(
      `Gate "${name}" ${source}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (invalidRows)
    throw new Error(`Gate "${name}" ${source}: expected row objects.`);
  const actions =
    recipe === undefined
      ? undefined
      : getQueryRecipeActionsRendered(recipe, params);
  const count = rows.length;
  const status = count > max ? "fail" : "pass";
  return {
    name,
    level,
    status,
    count,
    max,
    ...answerActions(rows, actions),
    rows: rows as Record<string, unknown>[],
  };
}

export type GateReadLock = <T>(read: () => T | Promise<T>) => Promise<T>;

export async function runGates(
  config: readonly GateConfig[],
  root: string,
  base?: string,
  lock?: GateReadLock,
): Promise<GateEnvelope> {
  const introduced = config.find((gate) => gate.scope === "introduced");
  const changed = config.find((gate) => gate.scope === "changed");
  const scoped = findScopedGate(config);
  let changedFiles: Set<string> | undefined;
  function evaluate(baseDb?: CodemapDatabase): GateEnvelope {
    const gates = config.map((gate) =>
      evaluateGate(gate, baseDb, changedFiles, root),
    );
    const failed = gates.filter((gate) => gate.status === "fail");
    const status = failed.some((gate) => gate.level === "error")
      ? "fail"
      : failed.length > 0
        ? "warn"
        : "pass";
    return { status, gates };
  }
  const evaluateLocked = async (
    baseDb?: CodemapDatabase,
  ): Promise<GateEnvelope> => {
    const run = () => evaluate(baseDb);
    return lock === undefined ? run() : await lock(run);
  };

  if (scoped === undefined) return await evaluateLocked();
  // Argument check first: the same `--base` requirement `Codemap#gate()`
  // applies before it builds the in-memory index.
  const baseRef = requireGateBase(scoped, base);
  // Only an `introduced`-scoped gate snapshots the base. Refuse that case before
  // resolving the ref or the changed-file set, so a fresh ephemeral handle fails
  // fast without starting a git process; a `changed`-scoped gate reads the live
  // index and still evaluates.
  assertBaseSnapshotGateAllowed(config, baseRef);
  const resolved = resolveMergeBase(baseRef, root);
  if ("error" in resolved) {
    throw new Error(
      `Gate "${scoped.name}": ${resolved.error.replace(/^codemap audit: /, "")}`,
    );
  }
  if (changed !== undefined) {
    const files = getFilesChangedSince(resolved.sha, root, gitSpawnEnv(root));
    if (!files.ok)
      throw new Error(
        `Gate "${changed.name}": ${files.error.replace(/^--changed-since/, "--base")}`,
      );
    changedFiles = files.files;
  }
  if (introduced === undefined) return await evaluateLocked();

  const result = await withWorktreeSnapshot(
    {
      projectRoot: root,
      sha: resolved.sha,
      reindex: makeWorktreeReindex({
        pinDatabaseToCache: true,
        headRoot: root,
      }),
    },
    async (entry) => {
      const baseDb = openCodemapDatabase(entry.dbPath);
      try {
        baseDb.run("PRAGMA query_only = 1");
        return await evaluateLocked(baseDb);
      } finally {
        baseDb.close();
      }
    },
  );
  if ("error" in result) {
    throw new Error(
      `Gate "${introduced.name}" --base: ${result.error.replace(/^codemap audit: /, "")}`,
    );
  }
  return result;
}

export type GateFormat = "sarif" | "annotations" | "markdown";
export const GATE_FORMATS: readonly [GateFormat, ...GateFormat[]] = [
  "sarif",
  "annotations",
  "markdown",
];

export function formatGateResult(
  result: GateEnvelope,
  format: GateFormat,
): string {
  const failed = result.gates.filter((gate) => gate.status === "fail");
  switch (format) {
    case "sarif": {
      return formatGateSarif(failed);
    }
    case "annotations": {
      return formatGateAnnotations(failed);
    }
    case "markdown": {
      return renderGateComment(result.status, [
        ...failed,
        ...result.gates.filter((gate) => gate.status === "pass"),
      ]);
    }
  }
}
