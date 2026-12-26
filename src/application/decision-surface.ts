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
import { isListLimit, recipeParamValuesFromResolved } from "./recipe-params";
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
 */

export const DECISION_SURFACE_VERSION = 1;

export type DecisionSurfaceVersion = typeof DECISION_SURFACE_VERSION;

export interface DecisionSurfaceIndexRevision {
  commit: string;
  last_indexed_commit: string | null;
  schema_version: number;
  fingerprint: string | null;
}

export interface DecisionSurfaceReferencedFile {
  path: string;
  content_hash: string | null;
}

export interface DecisionSurfaceRow {
  signal_id: string;
  evidence_hash: string;
  row_key: string;
  row: Record<string, unknown>;
  files: DecisionSurfaceReferencedFile[];
}

export interface DecisionSurfaceRecipe {
  id: string | null;
  sql: string;
  identity: string[] | null;
}

export interface DecisionSurfaceDocument {
  version: DecisionSurfaceVersion;
  recipe: DecisionSurfaceRecipe;
  params: Record<string, string>;
  param_order: string[];
  index: DecisionSurfaceIndexRevision;
  row_count: number;
  rows: DecisionSurfaceRow[];
}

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

const ANCHOR_COLUMNS: ReadonlySet<string> = new Set([
  "signal_id",
  "evidence_hash",
  "row_key",
  "if_hash",
  "actions",
]);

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

const FILE_COLUMN = /^(?:file|path|.*_file_path|.*_path)$/i;

export function referencedFiles(row: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  for (const [column, value] of Object.entries(row)) {
    if (!FILE_COLUMN.test(column)) continue;
    if (typeof value !== "string" || value.length === 0) continue;
    paths.add(value);
  }
  return [...paths].sort();
}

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

export function signalRecipeKey(recipeId: string | null, sql: string): string {
  return recipeId ?? `sql:${hashContent(sql.trim())}`;
}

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
      params: Object.fromEntries(
        Object.entries(opts.params).filter(([name]) => !isListLimit(name)),
      ),
      row_key: opts.rowKey,
    }),
  );
  return `sig_${digest.slice(0, 32)}`;
}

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

const VARIABLE_LIMIT_SAFE_CHUNK = 500;

export function getFileHashesForPaths(
  db: CodemapDatabase,
  paths: Iterable<string>,
): Map<string, string> {
  const unique = [...new Set(paths)].filter((path) => path.length > 0);
  const map = new Map<string, string>();
  if (unique.length === 0) return map;
  const table = db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'",
    )
    .get();
  if (table == null) return map;
  for (let i = 0; i < unique.length; i += VARIABLE_LIMIT_SAFE_CHUNK) {
    const chunk = unique.slice(i, i + VARIABLE_LIMIT_SAFE_CHUNK);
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

export function getFileHashesForRows(
  db: CodemapDatabase,
  rows: readonly Record<string, unknown>[],
): Map<string, string> {
  const paths = new Set<string>();
  for (const row of rows)
    for (const path of referencedFiles(row)) paths.add(path);
  return getFileHashesForPaths(db, paths);
}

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

export function buildDecisionSurface(opts: {
  recipeId: string | null;
  sql: string;
  identity?: readonly string[] | undefined;
  params: Record<string, string>;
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

export function serialiseDecisionSurface(doc: DecisionSurfaceDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Write the artifact atomically: a sibling temp file, then `rename`. */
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
    removeFileQuietly(temp);
    throw err;
  }
}

function removeFileQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {}
}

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
      doc: DecisionSurfaceDocument;
      rows: Record<string, unknown>[];
    }
  | { ok: false; error: string };

export function buildDecisionSurfaceForQuery(opts: {
  sql: string;
  bindValues?: QueryBindValue[] | undefined;
  changedFiles?: Set<string> | undefined;
  recipeId: string | null;
  declaredParams?: RecipeParam[] | undefined;
  resolvedParams?: ResolvedRecipeParamValue[] | undefined;
  identity?: readonly string[] | undefined;
  root?: string | undefined;
  commit: string;
}): BuildDecisionSurfaceResult {
  const params = normaliseRecipeParams(
    opts.declaredParams,
    opts.resolvedParams,
  );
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
      rows: Record<string, unknown>[];
    }
  | { ok: false; error: string };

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
