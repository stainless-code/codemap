import type { GateConfig } from "../config";
import {
  getMeta,
  iterateCloneTokenStreams,
  META_CLONES_ENABLED_KEY,
  SCHEMA_VERSION,
} from "../db";
import { diffRows } from "../diff-rows";
import { CLONE_TOKEN_VERSION } from "../extractors/clone-tokens";
import {
  filterRowsByChangedFiles,
  getAddedLinesSince,
  getFilesChangedSince,
  PATH_COLUMNS,
} from "../git-changed";
import { getStateDir, isEphemeralMode } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import type { CodemapDatabase } from "../sqlite-db";
import { makeWorktreeReindex } from "./audit-engine";
import {
  gitSpawnEnv,
  resolveMergeBase,
  withWorktreeSnapshot,
} from "./audit-worktree";
import {
  getFileHashesForRows,
  normaliseRecipeParams,
  withSignalIds,
} from "./decision-surface";
import { withQueryRows } from "./index-engine";
import { computeNewCopies, NEW_COPIES_RECIPE_ID } from "./new-copies";
import { formatGateAnnotations, formatGateSarif } from "./output-formatters";
import { renderGateComment } from "./pr-comment-engine";
import { attachActions } from "./query-engine";
import {
  getQueryRecipeActionsRendered,
  getQueryRecipeIdentity,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import { validateRecipeSql } from "./recipes-loader";
import { queryRowKey } from "./row-identity";
import { META_CLONES_SETTINGS_KEY } from "./run-index";

export interface GateEnvelope {
  status: "pass" | "warn" | "fail";
  gates: {
    name: string;
    level: "error" | "warning" | "note";
    status: "pass" | "fail";
    count: number;
    max: number;
    rows: Record<string, unknown>[];
    error?: string;
  }[];
}

function isGateRow(row: unknown): row is Record<string, unknown> {
  return typeof row === "object" && row !== null && !Array.isArray(row);
}

const CLONES_OFF_MESSAGE =
  "clone detection is not enabled in the current index. Enable clones.enabled in config and run codemap again to build the token streams this gate counts.";

/**
 * A cached base may serve the new-copies gate only when its token streams
 * were built in the current format: clones enabled, the current
 * `CLONE_TOKEN_VERSION` in the recorded settings, and the current schema.
 * Anything else (including a corrupt index.db) is rebuilt. The open sits
 * inside the try so a corrupt header counts as not reusable, not a crash.
 */
function baseStreamsReusable(dbPath: string): boolean {
  let db: CodemapDatabase | undefined;
  try {
    db = openCodemapDatabase(dbPath);
    if (getMeta(db, META_CLONES_ENABLED_KEY) !== "1") return false;
    if (getMeta(db, "schema_version") !== String(SCHEMA_VERSION)) return false;
    const settings = getMeta(db, META_CLONES_SETTINGS_KEY);
    if (settings === undefined) return false;
    const parsed: unknown = JSON.parse(settings);
    return (
      Array.isArray(parsed) &&
      parsed[0] === true &&
      parsed[3] === CLONE_TOKEN_VERSION
    );
  } catch {
    return false;
  } finally {
    db?.close();
  }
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
  addedInfo:
    | {
        addedLines: ReadonlyMap<string, ReadonlySet<number>>;
        addedFiles: ReadonlySet<string>;
      }
    | undefined,
): GateEnvelope["gates"][number] {
  const { name, level, recipe, params } = gate;
  const max = gate.max ?? 0;
  const sql = recipe === undefined ? gate.sql : getQueryRecipeSql(recipe);
  if (sql === undefined)
    throw new Error(`Gate "${name}" recipe: unknown recipe "${recipe}".`);

  const source = recipe === undefined ? "sql" : "recipe";
  let bindValues;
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

  if (recipe === NEW_COPIES_RECIPE_ID) {
    const clonesOff = withQueryRows(
      "SELECT 1 AS ok",
      undefined,
      (_found, db) => getMeta(db, META_CLONES_ENABLED_KEY) !== "1",
    );
    if (clonesOff)
      return {
        name,
        level,
        status: "fail",
        count: 0,
        max,
        rows: [],
        error: CLONES_OFF_MESSAGE,
      };
  }
  const newCopies =
    recipe === NEW_COPIES_RECIPE_ID &&
    gate.scope === "introduced" &&
    baseDb !== undefined;
  let rows: unknown[];
  let fileHashes: ReadonlyMap<string, string>;
  if (newCopies) {
    const minTokens = bindValues?.[0];
    if (
      typeof minTokens !== "number" ||
      !Number.isInteger(minTokens) ||
      minTokens < 1
    )
      throw new Error(
        `Gate "${name}" params: min_tokens must be a positive integer.`,
      );
    try {
      const base = baseDb;
      [rows, fileHashes] = withQueryRows(
        "SELECT 1 AS ok",
        undefined,
        (_found, db): [unknown[], ReadonlyMap<string, string>] => {
          function* toStreams(source: CodemapDatabase) {
            for (const row of iterateCloneTokenStreams(source, "strict")) {
              yield {
                filePath: row.file_path,
                tokens: row.tokens,
                lines: row.lines,
              };
            }
          }
          const found = computeNewCopies({
            baseStreams: toStreams(base),
            headStreams: toStreams(db),
            addedLines: addedInfo?.addedLines ?? new Map(),
            addedFiles: addedInfo?.addedFiles,
            minTokens,
          });
          return [
            found,
            getFileHashesForRows(
              db,
              found as unknown as Record<string, unknown>[],
            ),
          ];
        },
      );
    } catch (error) {
      throw new Error(
        `Gate "${name}" comparison: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    try {
      // One snapshot: an index commit in between would pair rows with the wrong hashes.
      [rows, fileHashes] = withQueryRows(
        sql,
        bindValues,
        (found, db): [unknown[], ReadonlyMap<string, string>] => [
          found,
          getFileHashesForRows(db, found),
        ],
      );
    } catch (error) {
      throw new Error(
        `Gate "${name}" ${source}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!newCopies && gate.scope === "introduced" && baseDb !== undefined) {
    try {
      const identity =
        recipe === undefined ? undefined : getQueryRecipeIdentity(recipe);
      const baseRows = baseDb.query(sql).all(...(bindValues ?? []));
      rows = diffRows(baseRows, rows, (row) =>
        queryRowKey(row, identity),
      ).added;
    } catch (error) {
      throw new Error(
        `Gate "${name}" comparison: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (gate.scope === "changed" && changedFiles !== undefined) {
    // Query's changed-file filter preserves rows without paths. Gates require a match.
    const located = rows.filter(
      (row) =>
        typeof row === "object" &&
        row !== null &&
        PATH_COLUMNS.some(
          (column) =>
            column in row && typeof Reflect.get(row, column) === "string",
        ),
    );
    rows = filterRowsByChangedFiles(located, changedFiles);
  }
  if (!rows.every(isGateRow))
    throw new Error(`Gate "${name}" ${source}: expected row objects.`);
  rows = withSignalIds({
    rows,
    recipeId: recipe ?? null,
    sql,
    params: signalParams,
    identity: signalIdentity,
    fileHashes,
  });
  if (recipe !== undefined) {
    const actions = getQueryRecipeActionsRendered(recipe, params);
    if (actions !== undefined && actions.length > 0) {
      rows = rows.map((row) => attachActions(row, actions));
    }
  }
  const count = rows.length;
  const status = count > max ? "fail" : "pass";
  return {
    name,
    level,
    status,
    count,
    max,
    rows: rows as Record<string, unknown>[],
  };
}

export async function runGates(
  config: readonly GateConfig[],
  root: string,
  base?: string,
): Promise<GateEnvelope> {
  const introduced = config.find((gate) => gate.scope === "introduced");
  const changed = config.find((gate) => gate.scope === "changed");
  const newCopiesGate = config.find(
    (gate) =>
      gate.recipe === NEW_COPIES_RECIPE_ID && gate.scope === "introduced",
  );
  const scoped = findScopedGate(config);
  let changedFiles: Set<string> | undefined;
  let addedInfo:
    | {
        addedLines: ReadonlyMap<string, ReadonlySet<number>>;
        addedFiles: ReadonlySet<string>;
      }
    | undefined;
  function evaluate(baseDb?: CodemapDatabase): GateEnvelope {
    const gates = config.map((gate) =>
      evaluateGate(gate, baseDb, changedFiles, addedInfo),
    );
    const failed = gates.filter((gate) => gate.status === "fail");
    const status = failed.some((gate) => gate.level === "error")
      ? "fail"
      : failed.length > 0
        ? "warn"
        : "pass";
    return { status, gates };
  }

  if (scoped === undefined) return evaluate();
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
    const files = getFilesChangedSince(resolved.sha, root, gitSpawnEnv());
    if (!files.ok)
      throw new Error(
        `Gate "${changed.name}": ${files.error.replace(/^--changed-since/, "--base")}`,
      );
    changedFiles = files.files;
  }
  if (newCopiesGate !== undefined) {
    const added = getAddedLinesSince(resolved.sha, root, gitSpawnEnv());
    if (!added.ok)
      throw new Error(
        `Gate "${newCopiesGate.name}": ${added.error.replace(/^--changed-since/, "--base")}`,
      );
    addedInfo = added;
  }
  if (introduced === undefined) return evaluate();

  const result = await withWorktreeSnapshot(
    {
      projectRoot: root,
      sha: resolved.sha,
      reindex: makeWorktreeReindex({
        pinDatabaseToCache: true,
        withClones: newCopiesGate !== undefined,
        streamsOnly: newCopiesGate !== undefined,
      }),
      ...(newCopiesGate !== undefined
        ? {
            reuse: (entry: { dbPath: string }) =>
              baseStreamsReusable(entry.dbPath),
          }
        : {}),
    },
    (entry) => {
      const baseDb = openCodemapDatabase(entry.dbPath);
      try {
        baseDb.run("PRAGMA query_only = 1");
        return evaluate(baseDb);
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
