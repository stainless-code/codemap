import type { GateConfig } from "../config";
import {
  filterRowsByChangedFiles,
  getFilesChangedSince,
  movedPaths,
  PATH_COLUMNS,
  readFilesChangedToWorkingTree,
} from "../git-changed";
import { gitSpawnEnv } from "../git-env";
import { RENAMED_RECIPES, renamedMessage } from "../renames";
import { getStateDir, isEphemeralMode } from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { answerActions } from "./answer-notes";
import { withBaseIndex } from "./base-index";
import {
  getFileHashesForRows,
  normaliseRecipeParams,
  withSignalIds,
} from "./decision-surface";
import { hydrateEditRows } from "./edit-rows";
import { describeBrokenGates, describeGateNotices } from "./gate-changes";
import type { GateChange, GateChanges, GateTrial } from "./gate-changes";
import type { GateLimits } from "./gate-limits";
import {
  fillTablesOfCommit,
  findHitsOfRecipe,
  withQueryTables,
} from "./hits-table";
import type { UnpackedCommit } from "./hits-table";
import { compareCycles, isCycleRow } from "./import-cycles";
import type { GrownCycle } from "./import-cycles";
import { withQueryRows } from "./index-engine";
import { findMissingData, whyNoBase } from "./missing-data";
import { formatGateAnnotations, formatGateSarif } from "./output-formatters";
import { renderGateComment } from "./pr-comment-engine";
import type { QueryBindValue } from "./query-engine";
import { renderRecipeActions } from "./query-recipes";
import {
  createUnsafeListNotices,
  cutNotice,
  findAnswerNotices,
} from "./recipe-notices";
import type { UnsafeListNotices } from "./recipe-notices";
import { isListLimit, noLimits, resolveRecipeParams } from "./recipe-params";
import { validateRecipeSql } from "./recipes-loader";
import type {
  LoadedRecipe,
  LoadedRecipes,
  RecipeAction,
} from "./recipes-loader";
import { countFindings, findIntroducedRows } from "./row-groups";
import type { FindingCount } from "./row-groups";
import { throwIfCallEnded } from "./server-call";

export interface CountedGate {
  name: string;
  level: "error" | "warning" | "note";
  /** From the config: what to do when it fails. */
  message?: string;
  status: "pass" | "fail";
  count: number;
  /** `count` in words when several rows are one finding, such as "2 cycles, 7 rows". */
  counted?: string;
  max: number;
  /** Import cycles of the base that got more files, with the scope `introduced`. They don't count. */
  grown_cycles?: GrownCycle[];
  /** What the rows can't say, as `query` does: for example that data is missing, or that a list is unsafe or cut. */
  warnings?: string[];
  /** What to do with a row, from the recipe. */
  actions?: readonly RecipeAction[];
  rows: Record<string, unknown>[];
}

/** A gate that can't run, such as one with a broken query. The result is `fail`, whatever its level. */
export interface BrokenGate {
  name: string;
  level: "error" | "warning" | "note";
  status: "fail";
  error: string;
}

export interface GateEnvelope {
  status: "pass" | "warn" | "fail";
  generalWarning?: string;
  /** With `--base`: what this change does to the gates. */
  changes?: GateChanges;
  gates: (CountedGate | BrokenGate)[];
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function isGateRow(row: unknown): row is Record<string, unknown> {
  return typeof row === "object" && row !== null && !Array.isArray(row);
}

function isAboutFileOf(files: ReadonlySet<string>, row: unknown): boolean {
  return (
    isGateRow(row) &&
    PATH_COLUMNS.some((column) => files.has(row[column] as string))
  );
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
 * The base a scoped gate requires, or the refusal naming it.
 *
 * Shared with `Codemap#gate()`, which runs it before its in-memory build: the
 * requirement is decided by the config and the argument alone, so neither path
 * pays for a whole index to learn `--base` is missing.
 */
export function requireGateBase(
  gate: GateConfig,
  base: GateLimits["base"],
): NonNullable<GateLimits["base"]> {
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
  base: GateLimits["base"],
): void {
  if (base === undefined || !requiresBaseSnapshot(config)) return;
  if (!isEphemeralMode()) return;
  throw new Error(
    `ephemeral mode can't evaluate base-scoped gates (they snapshot the base into ${getStateDir()}/audit-cache/); run without ephemeral`,
  );
}

function findGateRecipe(
  { recipe: id }: GateConfig,
  { recipes, brokenProjectRecipes }: LoadedRecipes,
): LoadedRecipe | undefined {
  if (id === undefined) return undefined;
  const recipe = recipes.find((candidate) => candidate.id === id);
  if (recipe === undefined) {
    const reason =
      brokenProjectRecipes.get(id) ??
      renamedMessage(RENAMED_RECIPES, id) ??
      `unknown recipe "${id}".`;
    throw new Error(`recipe: ${reason}`);
  }
  return recipe;
}

async function evaluateGate(
  gate: GateConfig,
  recipes: LoadedRecipes,
  baseCommit: UnpackedCommit | undefined,
  changedFiles: Set<string> | undefined,
  root: string,
  unsafeListNotices: UnsafeListNotices,
  readMovedFiles: () => ReadonlyMap<string, string>,
): Promise<CountedGate> {
  const { name, level, message, params } = gate;
  const max = gate.max ?? 0;
  const recipe = findGateRecipe(gate, recipes);
  const sql = recipe?.sql ?? gate.sql;
  if (sql === undefined) throw new Error("it has no query.");

  const source = recipe === undefined ? "sql" : "recipe";
  let bindValues: QueryBindValue[] | undefined;
  let signalParams: Record<string, string> = {};
  if (recipe === undefined) {
    try {
      validateRecipeSql(name, "gates config", sql);
    } catch (error) {
      throw new Error(`sql: ${messageOf(error)}`);
    }
  } else {
    const resolved = resolveRecipeParams({
      recipeId: recipe.id,
      declared: recipe.params,
      provided: {
        ...noLimits(recipe.params?.filter(({ name }) => isListLimit(name))),
        ...params,
      },
    });
    if (!resolved.ok) throw new Error(`params: ${resolved.error}`);
    bindValues = resolved.values;
    signalParams = normaliseRecipeParams(recipe.params, resolved.values);
  }

  const introducedCommit = gate.scope === "introduced" ? baseCommit : undefined;
  const introducedBase = introducedCommit?.db;
  const reason = introducedBase && whyNoBase(sql);
  if (reason !== undefined) {
    throw new Error(
      `scope "introduced": ${reason}, so there is nothing to compare with. Use scope "changed" or "all".`,
    );
  }
  const run = { sql, params: recipe?.params, bindValues: bindValues ?? [] };
  const findCut = (
    db: CodemapDatabase,
    listed: unknown[],
    onlyFiles?: Set<string>,
  ) =>
    recipe &&
    cutNotice(
      db,
      {
        ...run,
        recipeId: recipe.id,
        group: recipe.group,
        changedFiles: onlyFiles,
      },
      listed,
    );
  let rows: unknown[] = [];
  let warnings: string[] = [];
  let grown: GrownCycle[] = [];
  let invalidRows = false;
  let found: FindingCount;
  try {
    const hits = await findHitsOfRecipe(run, { allowNoFiles: true });
    const { gaps: baseGaps, unwritten } =
      introducedCommit === undefined
        ? { gaps: [], unwritten: [] }
        : await fillTablesOfCommit(run, introducedCommit);
    const notInBase = new Set(unwritten);
    // One snapshot: an index commit in between would pair rows with the wrong hashes.
    const evaluated = withQueryTables(sql, hits, (gaps) =>
      withQueryRows(
        sql,
        bindValues,
        (
          found,
          db,
        ): {
          invalid: boolean;
          rows: unknown[];
          warnings: string[];
        } => {
          const query = { ...run, recipeId: recipe?.id, gaps };
          const { messages, notMeasured } = findAnswerNotices(
            db,
            query,
            unsafeListNotices,
          );
          if (notMeasured !== undefined) throw new Error(notMeasured);
          let selected: unknown[] = found;
          let cut = findCut(
            db,
            found,
            gate.scope === "changed" ? changedFiles : undefined,
          );
          if (introducedBase !== undefined) {
            const missingAtBase = findMissingData(introducedBase, query).find(
              ({ isBlind }) => isBlind,
            )?.message;
            if (missingAtBase !== undefined) {
              throw new Error(
                `the merge base can't be compared. ${missingAtBase} Or use scope "changed" or "all".`,
              );
            }
            const baseRows: unknown[] = introducedBase
              .query(sql)
              .all(...(bindValues ?? []));
            const known = found.filter((row) => !isAboutFileOf(notInBase, row));
            if (
              recipe?.id === "circular-imports" &&
              baseRows.every(isCycleRow) &&
              known.every(isCycleRow)
            ) {
              const cycles = compareCycles(baseRows, known, readMovedFiles);
              selected = cycles.added;
              grown = cycles.grown;
            } else {
              selected = findIntroducedRows(
                baseRows,
                known,
                recipe,
                readMovedFiles,
              );
            }
            if (cut === undefined) {
              const cutAtBase = findCut(introducedBase, baseRows);
              cut = cutAtBase && `At the merge base, ${cutAtBase}`;
            }
          }
          if (gate.scope === "changed" && changedFiles !== undefined) {
            // Query's changed-file filter preserves rows without paths. Gates require a match.
            const located = selected.filter(
              (row) =>
                typeof row === "object" &&
                row !== null &&
                PATH_COLUMNS.some(
                  (column) =>
                    column in row &&
                    typeof Reflect.get(row, column) === "string",
                ),
            );
            selected = filterRowsByChangedFiles(located, changedFiles);
          }
          if (!selected.every(isGateRow)) {
            return { invalid: true, rows: selected, warnings: [] };
          }
          const hydrated = hydrateEditRows(selected, db, {
            recipeId: recipe?.id,
            recipeSource: recipe?.source,
            root,
          });
          const withIds = withSignalIds({
            rows: hydrated,
            recipeId: recipe?.id ?? null,
            sql,
            params: signalParams,
            identity: recipe?.identity,
            fileHashes: getFileHashesForRows(db, hydrated),
          });
          return {
            invalid: false,
            rows: withIds,
            warnings: [
              ...messages,
              ...baseGaps
                .filter((gap) => !messages.includes(gap))
                .map((gap) => `At the merge base: ${gap}`),
              ...(cut === undefined ? [] : [cut]),
            ],
          };
        },
      ),
    );
    invalidRows = evaluated.invalid;
    rows = evaluated.rows;
    found = countFindings(rows, recipe?.group);
    warnings = evaluated.warnings;
  } catch (error) {
    throw new Error(`${source}: ${messageOf(error)}`);
  }
  if (invalidRows) throw new Error(`${source}: expected row objects.`);
  const actions = recipe && renderRecipeActions(recipe, params);
  const status = found.count > max ? "fail" : "pass";
  return {
    name,
    level,
    ...(message !== undefined && { message }),
    status,
    ...found,
    max,
    ...(grown.length > 0 && { grown_cycles: grown }),
    ...(warnings.length > 0 && { warnings }),
    ...answerActions(rows, actions),
    rows: rows as Record<string, unknown>[],
  };
}

export const STARTER_GATES_HINT =
  "`codemap gate --init` shows gates to start with.";

export function noGatesAtBase(sha: string): string {
  return `No gates are configured at the merge base ${sha.slice(0, 10)}, so nothing counted.`;
}

export function gatesToRun({ gates, base }: GateLimits): GateConfig[] {
  return [...gates, ...(base?.afterMerge.gates ?? [])];
}

async function tryNewGates(
  { changes, afterMerge }: NonNullable<GateLimits["base"]>,
  run: (
    gate: GateConfig,
    recipes: LoadedRecipes,
  ) => Promise<CountedGate | BrokenGate>,
): Promise<GateChanges> {
  if ("unread" in changes) return changes;
  const tryGate = async (gate: GateConfig): Promise<GateTrial> => {
    const tried = await run(gate, afterMerge.recipes);
    if ("error" in tried) return { error: tried.error };
    const { count, counted, max, warnings } = tried;
    return {
      count,
      ...(counted && { counted }),
      max,
      ...(warnings && { warnings }),
    };
  };
  const gates: GateChange[] = [];
  for (const change of changes.gates) {
    const gate = afterMerge.gates.find(({ name }) => name === change.name);
    gates.push(
      gate === undefined || change.change === "removed"
        ? change
        : { ...change, after_merge: await tryGate(gate) },
    );
  }
  return { ...changes, gates };
}

export type GateReadLock = <T>(read: () => T | Promise<T>) => Promise<T>;

export async function runGates(
  limits: GateLimits,
  root: string,
  lock?: GateReadLock,
): Promise<GateEnvelope> {
  const { gates: counted, recipes, base } = limits;
  const config = gatesToRun(limits);
  const introduced = config.find((gate) => gate.scope === "introduced");
  const changed = config.find((gate) => gate.scope === "changed");
  const scoped = findScopedGate(config);
  let changedFiles: Set<string> | undefined;
  let movedFiles: Map<string, string> | undefined;
  const scopeErrors = new Map<GateConfig["scope"], string>();
  async function evaluate(baseCommit?: UnpackedCommit): Promise<GateEnvelope> {
    const unsafeListNotices = createUnsafeListNotices(root);
    const run = async (
      gate: GateConfig,
      from = recipes,
    ): Promise<CountedGate | BrokenGate> => {
      try {
        const error = scopeErrors.get(gate.scope);
        if (error !== undefined) throw new Error(error);
        return await evaluateGate(
          gate,
          from,
          baseCommit,
          changedFiles,
          root,
          unsafeListNotices,
          () =>
            (movedFiles ??= movedPaths(
              readFilesChangedToWorkingTree(
                requireGateBase(gate, base).sha,
                root,
              ).files,
            )),
        );
      } catch (error) {
        throwIfCallEnded();
        const { name, level } = gate;
        return { name, level, status: "fail", error: messageOf(error) };
      }
    };
    const gates: GateEnvelope["gates"] = [];
    for (const gate of counted) gates.push(await run(gate));
    const failed = gates.filter((gate) => gate.status === "fail");
    const status = failed.some(
      (gate) => gate.level === "error" || "error" in gate,
    )
      ? "fail"
      : failed.length > 0
        ? "warn"
        : "pass";
    return {
      status,
      ...(base &&
        counted.length === 0 && { generalWarning: noGatesAtBase(base.sha) }),
      ...(base && { changes: await tryNewGates(base, run) }),
      gates,
    };
  }
  const evaluateLocked = async (
    baseCommit?: UnpackedCommit,
  ): Promise<GateEnvelope> => {
    const run = () => evaluate(baseCommit);
    return lock === undefined ? run() : await lock(run);
  };

  if (scoped === undefined) return await evaluateLocked();
  // Argument check first: the same `--base` requirement `Codemap#gate()`
  // applies before it builds the in-memory index.
  const { sha, config: userConfig } = requireGateBase(scoped, base);
  if (changed !== undefined) {
    const files = getFilesChangedSince(sha, root, gitSpawnEnv(root));
    if (files.ok) changedFiles = files.files;
    else {
      const reason = files.error.replace(/^--changed-since/, "--base");
      scopeErrors.set("changed", reason);
    }
  }
  if (introduced === undefined) return await evaluateLocked();

  const result = await withBaseIndex(
    { sha, userConfig },
    (db, baseRoot, databasePath, unwritten) =>
      evaluateLocked({
        sha,
        userConfig,
        root: baseRoot,
        databasePath,
        db,
        unwritten,
      }),
  );
  if (!("error" in result)) return result;
  scopeErrors.set("introduced", `--base: ${result.error}`);
  return await evaluateLocked();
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
  const counted = result.gates.filter((gate) => "count" in gate);
  const failed = counted.filter((gate) => gate.status === "fail");
  const errors = describeBrokenGates(result);
  const notices = describeGateNotices(result);
  switch (format) {
    case "sarif": {
      return formatGateSarif(failed, notices, errors);
    }
    case "annotations": {
      return formatGateAnnotations(failed, notices, errors);
    }
    case "markdown": {
      return renderGateComment(result);
    }
  }
}
