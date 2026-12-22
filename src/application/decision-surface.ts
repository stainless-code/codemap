import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { getAllFileHashes, getMeta, SCHEMA_VERSION } from "../db";
import { filterRowsByChangedFiles } from "../git-changed";
import { hashContent } from "../hash";
import type { CodemapDatabase } from "../sqlite-db";
import { hydrateEditRows } from "./edit-rows";
import { withQueryRows } from "./index-engine";
import type { QueryBindValue } from "./query-engine";
import { recipeParamValuesFromResolved } from "./recipe-params";
import type { ResolvedRecipeParamValue } from "./recipe-params";
import type { RecipeParam } from "./recipes-loader";
import {
  isIntegerIdColumn,
  isPositionColumn,
  queryRowKey,
} from "./row-identity";

/**
 * Decision surface — the artifact `codemap query --surface <file>` writes.
 *
 * Contract: [`.agents`/architecture → decision surface](../../docs/architecture.md#decision-surface-signal-ids-and-evidence-hashes).
 * Spec: [#324](https://github.com/stainless-code/codemap/issues/324) (parent),
 * [verify #338](https://github.com/stainless-code/codemap/issues/338) consumes
 * this file: for every row it needs the row identity (`row_key`), the recipe +
 * normalised params (to re-run the same SQL), the `signal_id` an agent cites
 * and the `evidence_hash` that decides valid / stale.
 *
 * Two rules keep the artifact byte-identical on unchanged input:
 *
 * 1. No timestamps anywhere. Index revision uses only the values listed on
 *    {@link DecisionSurfaceIndexRevision}, never `meta.indexed_at`.
 * 2. Every hash runs over a canonical serialisation — {@link stableStringify}
 *    sorts object keys, {@link normaliseRecipeParams} sorts param names and
 *    renders values canonically.
 */

/** Bumping this invalidates every previously written surface file. */
export const DECISION_SURFACE_VERSION = 1;

/** Full-surface version marker, `version: 1`. */
export type DecisionSurfaceVersion = typeof DECISION_SURFACE_VERSION;

/**
 * Which build of the index answered the query. `commit` is `git rev-parse HEAD`
 * at generation time (`""` when git is unavailable), `last_indexed_commit` is
 * what the index recorded (`meta.last_indexed_commit`), and `fingerprint` is the
 * persisted extraction/boundaries/rules/churn fingerprint (`meta.index_fingerprint`).
 *
 * Deliberately no `file_count` and no `meta.indexed_at`: a surface written
 * inside the project can itself be indexed (a `.json` in a non-git tree), and a
 * revision that counts files would then change on the next run — the artifact
 * would invalidate itself. These four values only move when the index inputs do.
 */
export interface DecisionSurfaceIndexRevision {
  commit: string;
  last_indexed_commit: string | null;
  schema_version: number;
  fingerprint: string | null;
}

/** A file a row cites, plus the content hash the index holds for it. */
export interface DecisionSurfaceReferencedFile {
  path: string;
  /** `files.content_hash`, or `null` when the path is not indexed. */
  content_hash: string | null;
}

/** One result row, anchored by a stable id and an evidence hash. */
export interface DecisionSurfaceRow {
  /** `sig_` + 32 hex chars of sha256(recipe key, normalised params, row_key). */
  signal_id: string;
  /** sha256 hex over the cited columns + referenced files' content hashes. */
  evidence_hash: string;
  /** The row identity ({@link queryRowKey}) `signal_id` was built from. */
  row_key: string;
  row: Record<string, unknown>;
  files: DecisionSurfaceReferencedFile[];
}

/** The recipe that produced the surface. `id: null` means ad-hoc SQL. */
export interface DecisionSurfaceRecipe {
  id: string | null;
  /** The SQL that ran, verbatim — verify re-runs it with `params` bound. */
  sql: string;
  /** Declared `identity:` columns, or `null` for the derived default. */
  identity: string[] | null;
}

export interface DecisionSurfaceDocument {
  version: DecisionSurfaceVersion;
  recipe: DecisionSurfaceRecipe;
  /** Normalised params: sorted keys, canonical value strings. */
  params: Record<string, string>;
  /**
   * The declared param names in the binding order of `recipe.sql`'s `?`
   * placeholders — the order {@link resolveRecipeParams} bound them when the
   * surface was written. `params` alone cannot recover it (sorted keys lose
   * positions), so `verify` replays in this order even if the recipe's
   * declaration has since been reordered. Always recorded, including the
   * zero/one-param cases, for uniformity.
   */
  param_order: string[];
  index: DecisionSurfaceIndexRevision;
  row_count: number;
  rows: DecisionSurfaceRow[];
}

/**
 * Column names that never count as evidence: line / column positions (a
 * position is not evidence — `signal_id` already drops it), integer surrogate
 * ids (a rebuild may renumber them), and the derived `row_key` itself.
 */
const VOLATILE_COLUMNS: ReadonlySet<string> = new Set([
  "indexed_at",
  "created_at",
  "updated_at",
  "generated_at",
  "last_modified",
  "last_run_at",
  "mtime",
  "run_count",
]);

function isVolatileColumn(column: string): boolean {
  const lower = column.toLowerCase();
  return VOLATILE_COLUMNS.has(lower) || lower.endsWith("_at");
}

/**
 * The anchor itself, never evidence: the citation id, the evidence hash and
 * the derived `row_key`. `if_hash` is an apply control (a phase-1 freshness
 * guard), not a recipe column: a recipe may emit it, but it is still not
 * evidence, so it is excluded here — once, in the producer — and never in
 * `apply`'s recomputation, which then hashes the same columns the surface
 * did. Skipped by {@link citedColumns} so an anchored row (a surface row, or
 * a flattened apply row that carries the same two columns) hashes exactly
 * like the row the surface was built from — which is what lets `apply`
 * recompute a row's evidence with {@link computeEvidenceHash} instead of
 * re-running the recipe ([#341](https://github.com/stainless-code/codemap/issues/341)).
 * `actions` is a presentation hint attached after the hash is computed, so a
 * row carrying it (a gate row, or recipe JSON piped back into `apply --rows`)
 * hashes exactly like the row it came from.
 *
 * Hashing the anchor would also be circular: `evidence_hash` cannot be an
 * input to itself.
 */
const ANCHOR_COLUMNS: ReadonlySet<string> = new Set([
  "signal_id",
  "evidence_hash",
  "row_key",
  "if_hash",
  "actions",
]);

/**
 * "Cited columns" — the deterministic definition the evidence hash uses:
 * every column of the result row **except** line / column positions,
 * volatility-stamped columns ({@link VOLATILE_COLUMNS}, anything ending
 * `_at`), integer `id` / `*_id` surrogates, and the anchor columns
 * ({@link ANCHOR_COLUMNS}). Sorted by name, so column order in the SQL never
 * changes the hash.
 */
export function citedColumns(row: Record<string, unknown>): string[] {
  return Object.entries(row)
    .filter(
      ([column, value]) =>
        !isPositionColumn(column) &&
        !isVolatileColumn(column) &&
        !isIntegerIdColumn(column, value) &&
        !ANCHOR_COLUMNS.has(column.toLowerCase()),
    )
    .map(([column]) => column)
    .sort();
}

/**
 * Column names that name a file the row cites. Deterministic predicate, so a
 * recipe author can predict what gets hashed: `file`, `path`, or any name
 * ending in `file_path` / `_path`.
 */
const FILE_COLUMN = /^(?:file|path|.*_file_path|.*_path)$/i;

/** Project-relative file paths the row references, sorted + deduped. */
export function referencedFiles(row: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  for (const [column, value] of Object.entries(row)) {
    if (!FILE_COLUMN.test(column)) continue;
    if (typeof value !== "string" || value.length === 0) continue;
    paths.add(value);
  }
  return [...paths].sort();
}

/**
 * JSON with object keys sorted at every depth. Arrays keep their order (row
 * order and file order are meaningful), `undefined` members drop out, and the
 * result has no insignificant whitespace — so hashing it is reproducible
 * across runs, transports and runtimes.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item ?? null)).join(",")}]`;
  }
  const source = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(source).sort()) {
    const entry = source[key];
    if (entry === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(entry)}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * Normalised params: declared param names in sorted order, values rendered as
 * canonical strings (`1` and `"1"` are the same for a `number` param because
 * `resolveRecipeParams` already coerced; booleans arrive as `1` / `0`).
 * Omitted optional params stay out of the map.
 */
export function normaliseRecipeParams(
  declared: readonly RecipeParam[] | undefined,
  values: readonly ResolvedRecipeParamValue[] | undefined,
): Record<string, string> {
  if (declared === undefined) return {};
  const resolved = recipeParamValuesFromResolved(
    [...declared],
    [...(values ?? [])],
  );
  const out: Record<string, string> = {};
  for (const name of Object.keys(resolved).sort()) {
    out[name] = canonicalParamValue(resolved[name]);
  }
  return out;
}

function canonicalParamValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * The recipe component of a `signal_id`. A recipe id survives SQL edits on
 * purpose (the identity of the finding is "this recipe, these params, this
 * row", not "this exact SQL text"); ad-hoc SQL has no id, so its normalised
 * statement text stands in.
 */
export function signalRecipeKey(recipeId: string | null, sql: string): string {
  return recipeId ?? `sql:${hashContent(sql.trim())}`;
}

/**
 * Stable citation id: `sig_` + the first 32 hex chars of
 * sha256(stableStringify({v, recipe, params, row_key})). Line shifts do not
 * change `row_key`, so they do not change the id.
 */
export function computeSignalId(opts: {
  recipeId: string | null;
  sql: string;
  params: Record<string, string>;
  rowKey: string;
}): string {
  const digest = hashContent(
    stableStringify({
      v: DECISION_SURFACE_VERSION,
      recipe: signalRecipeKey(opts.recipeId, opts.sql),
      params: opts.params,
      row_key: opts.rowKey,
    }),
  );
  return `sig_${digest.slice(0, 32)}`;
}

/**
 * Evidence hash: sha256 over the cited columns of the row plus the content
 * hashes of every file the row references. Positions are excluded, so a
 * renumbered line never enters the hash by itself; but a move rewrites the
 * file, and the new `content_hash` does change this hash. Editing a cited
 * file's content changes it the same way, which is what `verify` reports as
 * stale.
 */
export function computeEvidenceHash(opts: {
  row: Record<string, unknown>;
  fileHashes: ReadonlyMap<string, string>;
}): string {
  const columns = citedColumns(opts.row);
  const cited: Record<string, unknown> = {};
  for (const column of columns) cited[column] = opts.row[column];
  const files = referencedFiles(opts.row).map((path) => ({
    path,
    content_hash: opts.fileHashes.get(path) ?? null,
  }));
  return hashContent(
    stableStringify({ v: DECISION_SURFACE_VERSION, row: cited, files }),
  );
}

/** Chunk size for the `IN (...)` lookups below — under SQLite's variable limit. */
const FILE_HASH_CHUNK = 500;

/**
 * Content hashes for only the given project-relative paths, in one query per
 * chunk — never one query per row, never a full-table scan. Missing paths
 * simply absent from the map, so {@link computeEvidenceHash} records `null`
 * for them exactly like {@link buildDecisionSurface} does with
 * {@link getAllFileHashes}.
 */
export function getFileHashesForPaths(
  db: CodemapDatabase,
  paths: Iterable<string>,
): Map<string, string> {
  const unique = [...new Set(paths)].filter((path) => path.length > 0);
  const map = new Map<string, string>();
  if (unique.length === 0) return map;
  // Before the first index there is no `files` table, so no file has a hash.
  const table = db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'",
    )
    .get();
  if (table == null) return map;
  for (let i = 0; i < unique.length; i += FILE_HASH_CHUNK) {
    const chunk = unique.slice(i, i + FILE_HASH_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db
      .query<{ path: string; content_hash: string }>(
        `SELECT path, content_hash FROM files WHERE path IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) map.set(row.path, row.content_hash);
  }
  return map;
}

/** Hashes for every file the rows cite — the batched twin of `getAllFileHashes`. */
export function getFileHashesForRows(
  db: CodemapDatabase,
  rows: readonly Record<string, unknown>[],
): Map<string, string> {
  const paths = new Set<string>();
  for (const row of rows)
    for (const path of referencedFiles(row)) paths.add(path);
  return getFileHashesForPaths(db, paths);
}

/**
 * Flat gate rows with `signal_id` and `evidence_hash` computed from the
 * hydrated (filled) row before `actions` are attached, using the surface
 * builder's helpers so gate, `query --surface`, `decision_surface` and
 * `verify` agree. A recipe
 * column named `signal_id` / `evidence_hash` is overwritten with the
 * computed values — an anchor is never evidence, and the spoofed value must
 * never win (a wrong fact is worse than a missing one).
 */
export function withSignalIds(opts: {
  rows: readonly Record<string, unknown>[];
  recipeId: string | null;
  sql: string;
  params: Record<string, string>;
  identity?: readonly string[] | undefined;
  fileHashes: ReadonlyMap<string, string>;
}): Record<string, unknown>[] {
  return opts.rows.map((row) => {
    const rowKey = queryRowKey(row, opts.identity);
    return {
      ...row,
      signal_id: computeSignalId({
        recipeId: opts.recipeId,
        sql: opts.sql,
        params: opts.params,
        rowKey,
      }),
      evidence_hash: computeEvidenceHash({
        row,
        fileHashes: opts.fileHashes,
      }),
    };
  });
}

/** Build the document — pure, no I/O, no DB access. */
export function buildDecisionSurface(opts: {
  recipeId: string | null;
  sql: string;
  identity?: readonly string[] | undefined;
  params: Record<string, string>;
  /** Declared param names in `?` binding order; see {@link DecisionSurfaceDocument}. */
  param_order: readonly string[];
  rows: readonly unknown[];
  fileHashes: ReadonlyMap<string, string>;
  index: DecisionSurfaceIndexRevision;
}): DecisionSurfaceDocument {
  const rows: DecisionSurfaceRow[] = [];
  for (const raw of opts.rows) {
    const row: Record<string, unknown> =
      typeof raw === "object" && raw !== null
        ? (raw as Record<string, unknown>)
        : { value: raw };
    const key = queryRowKey(row, opts.identity);
    const files = referencedFiles(row).map((path) => ({
      path,
      content_hash: opts.fileHashes.get(path) ?? null,
    }));
    rows.push({
      signal_id: computeSignalId({
        recipeId: opts.recipeId,
        sql: opts.sql,
        params: opts.params,
        rowKey: key,
      }),
      evidence_hash: computeEvidenceHash({ row, fileHashes: opts.fileHashes }),
      row_key: key,
      row,
      files,
    });
  }
  return {
    version: DECISION_SURFACE_VERSION,
    recipe: {
      id: opts.recipeId,
      sql: opts.sql,
      identity: opts.identity === undefined ? null : [...opts.identity],
    },
    params: opts.params,
    param_order: [...opts.param_order],
    index: opts.index,
    row_count: rows.length,
    rows,
  };
}

/** Pretty-printed JSON with a trailing newline — greppable, diff-friendly. */
export function serialiseDecisionSurface(doc: DecisionSurfaceDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Write the artifact atomically: a sibling temp file, then `rename`. A reader
 * (or a crashed run) sees either the previous surface or the new one, never a
 * half-written file. Missing parent directories are created (`mkdir -p`
 * semantics — the caller named the path); the temp file is removed if the
 * rename fails.
 */
export function writeDecisionSurfaceFile(
  path: string,
  doc: DecisionSurfaceDocument,
): void {
  const target = resolve(path);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const temp = `${dir}/.${basename(target)}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(temp, serialiseDecisionSurface(doc), { flag: "wx" });
    renameSync(temp, target);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // best effort — the temp file is ignored by every reader either way
    }
    throw err;
  }
}

/** Index revision read from the same snapshot the rows came from. */
export function readIndexRevision(
  db: CodemapDatabase,
  commit: string,
): DecisionSurfaceIndexRevision {
  return {
    commit,
    last_indexed_commit: getMeta(db, "last_indexed_commit") ?? null,
    schema_version: SCHEMA_VERSION,
    fingerprint: getMeta(db, "index_fingerprint") ?? null,
  };
}

export type BuildDecisionSurfaceResult =
  | {
      ok: true;
      /** The document, identical to what the CLI writes for the same run. */
      doc: DecisionSurfaceDocument;
      /**
       * The rows the surface was built from, `--changed-since` filtering
       * applied. Callers render stdout from these instead of re-running the
       * statement, so the artifact and the printed rows cannot disagree.
       */
      rows: Record<string, unknown>[];
    }
  | { ok: false; error: string };

/**
 * Run one statement on the current index and build the decision surface.
 *
 * Reads rows, file hashes and index revision from a single transaction, so the
 * hashes anchor exactly the rows they describe. The caller owns argument
 * validation (recipe params, output flags); this function owns the artifact.
 *
 * The rows come back on the success branch: one execution serves both the
 * artifact and stdout (a second run could see a refreshed index, or return
 * different rows for a non-deterministic statement). Writes no file — the MCP
 * `decision_surface` tool returns {@link BuildDecisionSurfaceResult.doc}
 * inline (issue #339, parent spec #324).
 */
export function buildDecisionSurfaceForQuery(opts: {
  sql: string;
  bindValues?: QueryBindValue[] | undefined;
  changedFiles?: Set<string> | undefined;
  recipeId: string | null;
  declaredParams?: RecipeParam[] | undefined;
  resolvedParams?: ResolvedRecipeParamValue[] | undefined;
  identity?: readonly string[] | undefined;
  /** Project root for recipe edit-row hydration; defaults to the active runtime root. */
  root?: string | undefined;
  /** `git rev-parse HEAD`; callers pass it so the engine stays git-agnostic. */
  commit: string;
}): BuildDecisionSurfaceResult {
  const params = normaliseRecipeParams(
    opts.declaredParams,
    opts.resolvedParams,
  );
  // `?` placeholders bind positionally in declaration order (resolveRecipeParams
  // iterates `declared`), so the recorded order is the declaration itself.
  const param_order = (opts.declaredParams ?? []).map((param) => param.name);
  let doc: DecisionSurfaceDocument;
  let surfaceRows: Record<string, unknown>[] = [];
  try {
    doc = withQueryRows(opts.sql, opts.bindValues, (rows, db) => {
      const filtered: Record<string, unknown>[] =
        opts.changedFiles === undefined
          ? rows
          : (filterRowsByChangedFiles(rows, opts.changedFiles) as Record<
              string,
              unknown
            >[]);
      const hydrated = hydrateEditRows(filtered, db, {
        recipeId: opts.recipeId,
        root: opts.root,
      });
      surfaceRows = hydrated;
      return buildDecisionSurface({
        recipeId: opts.recipeId,
        sql: opts.sql,
        identity: opts.identity,
        params,
        param_order,
        rows: hydrated,
        fileHashes: getAllFileHashes(db),
        index: readIndexRevision(db, opts.commit),
      });
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return { ok: true, doc, rows: surfaceRows };
}

export type WriteDecisionSurfaceResult =
  | {
      ok: true;
      path: string;
      version: DecisionSurfaceVersion;
      row_count: number;
      /**
       * The rows the surface was built from, `--changed-since` filtering
       * applied. Callers render stdout from these instead of re-running the
       * statement, so the artifact and the printed rows cannot disagree.
       */
      rows: Record<string, unknown>[];
    }
  | { ok: false; error: string };

/**
 * Run one statement on the current index and write the decision surface.
 * Thin file-writing wrapper over {@link buildDecisionSurfaceForQuery} — the
 * CLI and the MCP `decision_surface` tool share the one build, so the
 * document returned inline is deep-equal to what this writes.
 */
export function writeDecisionSurfaceForQuery(opts: {
  path: string;
  sql: string;
  bindValues?: QueryBindValue[] | undefined;
  changedFiles?: Set<string> | undefined;
  recipeId: string | null;
  declaredParams?: RecipeParam[] | undefined;
  resolvedParams?: ResolvedRecipeParamValue[] | undefined;
  identity?: readonly string[] | undefined;
  root?: string | undefined;
  /** `git rev-parse HEAD`; callers pass it so the engine stays git-agnostic. */
  commit: string;
}): WriteDecisionSurfaceResult {
  const built = buildDecisionSurfaceForQuery(opts);
  if (!built.ok) return built;

  try {
    writeDecisionSurfaceFile(opts.path, built.doc);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return {
    ok: true,
    path: opts.path,
    version: built.doc.version,
    row_count: built.doc.row_count,
    rows: built.rows,
  };
}

/**
 * Read a surface back. Used by tests today and by `verify` (#338) next, which
 * loads the artifact before re-running each cited recipe.
 */
export function readDecisionSurface(path: string): DecisionSurfaceDocument {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(
      `codemap: decision surface "${path}" is not a JSON object.`,
    );
  }
  const doc = parsed as DecisionSurfaceDocument;
  if (doc.version !== DECISION_SURFACE_VERSION) {
    throw new Error(
      `codemap: decision surface "${path}" has version ${String(doc.version)}; this build writes and reads version ${DECISION_SURFACE_VERSION}. Regenerate it with \`codemap query --surface\`.`,
    );
  }
  return doc;
}
