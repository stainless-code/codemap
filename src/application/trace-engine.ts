/**
 * Shared composers for MCP/HTTP `trace`, `explore`, and `node` — thin wrappers
 * over bundled `call-path` / `symbol-neighborhood` recipes plus `show` / snippet reads.
 */

import type { CodemapDatabase } from "../db";
import { closeDb, openDb } from "../db";
import {
  applySourceCharBudget,
  resolveEffectiveOutputBudget,
  resolveEffectiveSnippetBudget,
} from "./output-budget";
import { executeQuery } from "./query-engine";
import {
  getQueryRecipeActions,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import {
  buildShowResult,
  buildSnippetResult,
  findSymbolsByName,
} from "./show-engine";
import type { ShowResult, SnippetMatch, SymbolMatch } from "./show-engine";

export type TraceFailureKind = "param" | "query" | "internal";

export interface CallPathHop {
  file_path: string;
  caller_name: string;
  callee_name: string;
  line_start: number;
  hop: number;
  via: string;
}

export interface SymbolNeighborhoodRow {
  name: string;
  kind: string;
  file_path: string;
  line_start: number;
  line_end: number;
  signature: string;
  edge: string;
  depth: number;
  via: string;
}

export interface TraceTruncation {
  snippets?: boolean;
  rows?: boolean;
}

function executeBundledRecipe(opts: {
  recipeId: string;
  root: string;
  provided: Record<string, string | number | boolean>;
}):
  | { ok: true; rows: Record<string, unknown>[] }
  | { ok: false; error: string; kind: TraceFailureKind } {
  const declared = getQueryRecipeParams(opts.recipeId);
  const resolved = resolveRecipeParams({
    recipeId: opts.recipeId,
    declared,
    provided: opts.provided,
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, kind: "param" };
  }

  const sql = getQueryRecipeSql(opts.recipeId);
  if (sql === undefined) {
    return {
      ok: false,
      error: `codemap: bundled recipe "${opts.recipeId}" missing`,
      kind: "internal",
    };
  }

  const payload = executeQuery({
    sql,
    bindValues: resolved.values,
    root: opts.root,
    recipeActions: getQueryRecipeActions(opts.recipeId),
  });

  if (
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    "error" in payload
  ) {
    return {
      ok: false,
      error: String((payload as { error: string }).error),
      kind: "query",
    };
  }

  return { ok: true, rows: payload as Record<string, unknown>[] };
}

export function executeCallPath(opts: {
  root: string;
  from: string;
  to: string;
  maxDepth?: number | undefined;
  via?: string | undefined;
}):
  | { ok: true; rows: CallPathHop[] }
  | { ok: false; error: string; kind: TraceFailureKind } {
  const provided: Record<string, string | number | boolean> = {
    from: opts.from,
    to: opts.to,
  };
  if (opts.maxDepth !== undefined) provided.max_depth = opts.maxDepth;
  if (opts.via !== undefined) provided.via = opts.via;

  const result = executeBundledRecipe({
    recipeId: "call-path",
    root: opts.root,
    provided,
  });
  if (!result.ok) return result;
  return { ok: true, rows: result.rows as unknown as CallPathHop[] };
}

export function executeSymbolNeighborhood(opts: {
  root: string;
  name: string;
  depth?: number | undefined;
  kind?: string | undefined;
}):
  | { ok: true; rows: SymbolNeighborhoodRow[] }
  | { ok: false; error: string; kind: TraceFailureKind } {
  const provided: Record<string, string | number | boolean> = {
    name: opts.name,
  };
  if (opts.depth !== undefined) provided.depth = opts.depth;
  if (opts.kind !== undefined) provided.kind = opts.kind;

  const result = executeBundledRecipe({
    recipeId: "symbol-neighborhood",
    root: opts.root,
    provided,
  });
  if (!result.ok) return result;
  return { ok: true, rows: result.rows as unknown as SymbolNeighborhoodRow[] };
}

/** Preserve first-occurrence order; drop duplicate seed names. */
export function dedupeNames(names: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function symbolKey(name: string, filePath: string): string {
  return `${name}\0${filePath}`;
}

function isCallHopSnippetEligible(hop: CallPathHop): boolean {
  return hop.via !== "dependencies" && hop.line_start > 0;
}

function snippetsForSymbolMatches(opts: {
  db: CodemapDatabase;
  matches: SymbolMatch[];
  projectRoot: string;
}): SnippetMatch[] {
  if (opts.matches.length === 0) return [];
  return buildSnippetResult({
    db: opts.db,
    matches: opts.matches,
    projectRoot: opts.projectRoot,
  }).matches;
}

function lookupSymbolInFile(
  db: CodemapDatabase,
  name: string,
  filePath: string,
): SymbolMatch | undefined {
  const matches = findSymbolsByName(db, { name, inPath: filePath });
  return matches[0];
}

/** Prefer `preferredFile`, then fall back to global name lookup (cross-file callees). */
function lookupSymbolForName(
  db: CodemapDatabase,
  name: string,
  preferredFile?: string,
): SymbolMatch | undefined {
  if (preferredFile !== undefined && preferredFile.length > 0) {
    const local = lookupSymbolInFile(db, name, preferredFile);
    if (local !== undefined) return local;
  }
  return findSymbolsByName(db, { name })[0];
}

interface HopSymbols {
  caller: number | null;
  callee: number | null;
}

/**
 * The definitions on both sides of each hop. Several calls on one line can look
 * the same, so the one that fits the hops next to it counts.
 */
function hopSymbols(
  db: CodemapDatabase,
  path: readonly CallPathHop[],
): (HopSymbols | undefined)[] {
  const calls = db.query<HopSymbols>(
    `SELECT c.caller_symbol_id AS caller,
            CASE WHEN s.kind IN ('function', 'class', 'method', 'getter', 'setter', 'property')
              OR s.class_scope_id IS NOT NULL
              THEN s.id END AS callee
     FROM calls c
     LEFT JOIN symbols s ON s.id = c.callee_symbol_id
     WHERE c.file_path = ? AND c.line_start = ?
       AND c.caller_name = ? AND c.callee_name = ?
       AND c.provenance IS NOT 'heuristic'
     ORDER BY c.id`,
  );
  const hops = path.map((hop) =>
    calls.all(hop.file_path, hop.line_start, hop.caller_name, hop.callee_name),
  );
  const chosen: (HopSymbols | undefined)[] = [];
  for (const [index, options] of hops.entries()) {
    const reached = chosen[index - 1]?.callee;
    const next = hops[index + 1] ?? [];
    const fits = options.filter(
      ({ caller }) => reached == null || caller === reached,
    );
    chosen.push(
      fits.find(({ callee }) =>
        next.some(({ caller }) => callee !== null && caller === callee),
      ) ??
        fits[0] ??
        options[0],
    );
  }
  return chosen;
}

function lookupSymbolById(
  db: CodemapDatabase,
  id: number | null | undefined,
): SymbolMatch | undefined {
  if (id == null) return undefined;
  const symbol = db
    .query<{ name: string; file_path: string; line_start: number }>(
      "SELECT name, file_path, line_start FROM symbols WHERE id = ?",
    )
    .get(id);
  if (!symbol) return undefined;
  return findSymbolsByName(db, {
    name: symbol.name,
    inPath: symbol.file_path,
  }).find((match) => match.line_start === symbol.line_start);
}

function snippetsForNeighborhoodRows(opts: {
  db: CodemapDatabase;
  rows: SymbolNeighborhoodRow[];
  projectRoot: string;
}): SnippetMatch[] {
  const seen = new Set<string>();
  const matches: SymbolMatch[] = [];
  for (const row of opts.rows) {
    const key = symbolKey(row.name, row.file_path);
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push({
      name: row.name,
      kind: row.kind,
      file_path: row.file_path,
      line_start: row.line_start,
      line_end: row.line_end,
      signature: row.signature,
      is_exported: 0,
      parent_name: null,
      visibility: null,
    });
  }
  return snippetsForSymbolMatches({
    db: opts.db,
    matches,
    projectRoot: opts.projectRoot,
  });
}

function mergeSnippetMatches(
  primary: SnippetMatch[],
  secondary: SnippetMatch[],
): SnippetMatch[] {
  const seen = new Set<string>();
  const out: SnippetMatch[] = [];
  for (const item of [...primary, ...secondary]) {
    const key = symbolKey(item.name, item.file_path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** Files connected to a scoped center symbol (call sites + definition files + deps). */
function collectNeighborFilesForCenter(
  db: CodemapDatabase,
  center: SymbolMatch,
): Set<string> {
  const files = new Set<string>([center.file_path]);
  const calls = db
    .query<{ file_path: string; caller_name: string; callee_name: string }>(
      `SELECT file_path, caller_name, callee_name FROM calls
       WHERE (provenance IS NULL OR provenance = 'ast')
         AND file_path = ? AND (caller_name = ? OR callee_name = ?)
       UNION
       SELECT c.file_path, c.caller_name, s.name
       FROM symbols s JOIN calls c ON c.callee_symbol_id = s.id
       WHERE c.provenance = 'ast'
         AND s.file_path = ? AND s.name = ? AND s.line_start = ?
       UNION
       SELECT t.file_path, c.caller_name, t.name
       FROM calls c JOIN symbols t ON t.id = c.callee_symbol_id
       WHERE c.provenance = 'ast' AND c.file_path = ? AND c.caller_name = ?`,
    )
    .all(
      center.file_path,
      center.name,
      center.name,
      center.file_path,
      center.name,
      center.line_start,
      center.file_path,
      center.name,
    ) as {
    file_path: string;
    caller_name: string;
    callee_name: string;
  }[];
  for (const call of calls) {
    files.add(call.file_path);
    for (const otherName of [call.caller_name, call.callee_name]) {
      if (otherName === center.name) continue;
      for (const def of findSymbolsByName(db, { name: otherName })) {
        files.add(def.file_path);
      }
    }
  }
  const deps = db
    .query<{ from_path: string; to_path: string }>(
      `SELECT from_path, to_path FROM dependencies
       WHERE from_path = ? OR to_path = ?`,
    )
    .all(center.file_path, center.file_path) as {
    from_path: string;
    to_path: string;
  }[];
  for (const dep of deps) {
    files.add(dep.from_path);
    files.add(dep.to_path);
  }
  return files;
}

function filterNeighborhoodForCenter(
  db: CodemapDatabase,
  centerMatches: SymbolMatch[],
  rows: SymbolNeighborhoodRow[],
): SymbolNeighborhoodRow[] {
  if (centerMatches.length !== 1) return rows;
  const allowed = collectNeighborFilesForCenter(db, centerMatches[0]!);
  return rows.filter((row) => allowed.has(row.file_path));
}

function traceSnippetsSkippedReason(
  path: CallPathHop[],
  snippetCount: number,
): string | undefined {
  if (path.length === 0 || snippetCount > 0) return undefined;
  if (path.every((hop) => !isCallHopSnippetEligible(hop))) {
    return "Path uses file-level dependency hops; use query_recipe call-path rows with show/snippet per hop.";
  }
  return "No indexed symbol definitions matched hop names; path rows are still valid.";
}

function applyRowCap<T>(
  rows: T[],
  limit: number,
): { rows: T[]; rowsTruncated: boolean } {
  if (rows.length <= limit) return { rows, rowsTruncated: false };
  return { rows: rows.slice(0, limit), rowsTruncated: true };
}

export interface TraceComposeResult {
  from: string;
  to: string;
  via?: string | undefined;
  path: CallPathHop[];
  snippets: SnippetMatch[];
  truncated: boolean;
  truncation?: TraceTruncation;
  snippets_skipped_reason?: string;
  /**
   * Set when the call path is empty and the index's unresolved import ratio
   * is high enough to explain it. Omitted for non-empty paths and healthy graphs.
   */
  warning?: string;
}

export function composeTraceResult(opts: {
  root: string;
  from: string;
  to: string;
  via?: string | undefined;
  path: CallPathHop[];
  budgetChars?: number | undefined;
}): TraceComposeResult {
  const db = openDb();
  try {
    const budget = resolveEffectiveSnippetBudget(db, opts.budgetChars);
    const seen = new Set<string>();
    const matches: SymbolMatch[] = [];
    const symbols = hopSymbols(db, opts.path);
    for (const [index, hop] of opts.path.entries()) {
      if (!isCallHopSnippetEligible(hop)) continue;
      // The next hop's call sits in the file that defines this hop's callee.
      const calleeFile = opts.path[index + 1]?.file_path ?? hop.file_path;
      for (const match of [
        lookupSymbolById(db, symbols[index]?.caller) ??
          lookupSymbolForName(db, hop.caller_name, hop.file_path),
        lookupSymbolById(db, symbols[index]?.callee) ??
          lookupSymbolForName(db, hop.callee_name, calleeFile),
      ]) {
        if (match === undefined) continue;
        const key = `${symbolKey(match.name, match.file_path)}\0${match.line_start}`;
        if (seen.has(key)) continue;
        seen.add(key);
        matches.push(match);
      }
    }
    const allSnippets = snippetsForSymbolMatches({
      db,
      matches,
      projectRoot: opts.root,
    });
    const budgeted = applySourceCharBudget(allSnippets, budget);
    const snippetsSkippedReason = traceSnippetsSkippedReason(
      opts.path,
      budgeted.items.length,
    );
    const warning =
      opts.path.length === 0
        ? graphEmptyWarning(readResolutionCoverage(db))
        : null;
    return {
      from: opts.from,
      to: opts.to,
      via: opts.via,
      path: opts.path,
      snippets: budgeted.items,
      truncated: budgeted.truncated,
      ...(budgeted.truncated
        ? { truncation: { snippets: true } satisfies TraceTruncation }
        : {}),
      ...(snippetsSkippedReason !== undefined
        ? { snippets_skipped_reason: snippetsSkippedReason }
        : {}),
      ...(warning !== null ? { warning } : {}),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}

export interface ExploreComposeResult {
  names: string[];
  rows: SymbolNeighborhoodRow[];
  snippets: SnippetMatch[];
  truncated: boolean;
  truncation?: TraceTruncation;
}

export function composeExploreResult(opts: {
  root: string;
  names: string[];
  depth?: number | undefined;
  kind?: string | undefined;
  budgetChars?: number | undefined;
  rowLimit?: number | undefined;
}):
  | { ok: true; result: ExploreComposeResult }
  | { ok: false; error: string; kind: TraceFailureKind } {
  const names = dedupeNames(opts.names);
  const merged: SymbolNeighborhoodRow[] = [];
  const seenRows = new Set<string>();
  for (const name of names) {
    const neighborhood = executeSymbolNeighborhood({
      root: opts.root,
      name,
      depth: opts.depth,
      kind: opts.kind,
    });
    if (!neighborhood.ok) return neighborhood;
    for (const row of neighborhood.rows) {
      const key = `${row.name}\0${row.file_path}\0${row.edge}\0${row.depth}\0${row.via}`;
      if (seenRows.has(key)) continue;
      seenRows.add(key);
      merged.push(row);
    }
  }

  const rowLimit = opts.rowLimit;
  const db = openDb();
  try {
    const effective = resolveEffectiveOutputBudget(db, {
      budgetChars: opts.budgetChars,
      rowLimit,
    });
    const rowCapped = applyRowCap(merged, effective.explore_row_limit);

    const budget = effective.snippet_char_budget;
    const allSnippets = snippetsForNeighborhoodRows({
      db,
      rows: rowCapped.rows,
      projectRoot: opts.root,
    });
    const budgeted = applySourceCharBudget(allSnippets, budget);
    const truncation: TraceTruncation = {};
    if (budgeted.truncated) truncation.snippets = true;
    if (rowCapped.rowsTruncated) truncation.rows = true;
    return {
      ok: true,
      result: {
        names,
        rows: rowCapped.rows,
        snippets: budgeted.items,
        truncated: budgeted.truncated || rowCapped.rowsTruncated,
        ...(Object.keys(truncation).length > 0 ? { truncation } : {}),
      },
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}

export interface NodeComposeResult {
  center: ShowResult;
  neighborhood: SymbolNeighborhoodRow[];
  snippets: SnippetMatch[];
  truncated: boolean;
  truncation?: TraceTruncation;
}

export function composeNodeResult(opts: {
  root: string;
  name: string;
  kind?: string | undefined;
  inPath?: string | undefined;
  includeSnippets?: boolean | undefined;
  budgetChars?: number | undefined;
}):
  | { ok: true; result: NodeComposeResult }
  | { ok: false; error: string; kind: TraceFailureKind } {
  const neighborhood = executeSymbolNeighborhood({
    root: opts.root,
    name: opts.name,
    depth: 1,
    kind: opts.kind,
  });
  if (!neighborhood.ok) return neighborhood;

  const db = openDb();
  try {
    const matches = findSymbolsByName(db, {
      name: opts.name,
      kind: opts.kind,
      inPath: opts.inPath,
    });
    const center = buildShowResult(matches);
    const scopedNeighborhood = filterNeighborhoodForCenter(
      db,
      matches,
      neighborhood.rows,
    );

    let snippets: SnippetMatch[] = [];
    let truncated = false;
    if (opts.includeSnippets === true) {
      const budget = resolveEffectiveSnippetBudget(db, opts.budgetChars);
      const centerSnippets = snippetsForSymbolMatches({
        db,
        matches,
        projectRoot: opts.root,
      });
      const neighborSnippets = snippetsForNeighborhoodRows({
        db,
        rows: scopedNeighborhood,
        projectRoot: opts.root,
      });
      const merged = mergeSnippetMatches(centerSnippets, neighborSnippets);
      const budgeted = applySourceCharBudget(merged, budget);
      snippets = budgeted.items;
      truncated = budgeted.truncated;
    }

    return {
      ok: true,
      result: {
        center,
        neighborhood: scopedNeighborhood,
        snippets,
        truncated,
        ...(truncated ? { truncation: { snippets: true } } : {}),
      },
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}
