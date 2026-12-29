import type { CodemapDatabase } from "../db";
import { closeDb, openDb, openReadonlyDb } from "../db";
import {
  compareCertainty,
  findWalkedImpact,
  ImpactScopeError,
  notDefined,
  resolveTarget,
} from "./impact-engine";
import type { ImpactNode, WalkedNode } from "./impact-engine";
import { placeOf } from "./impact-notes";
import { whyNoMember } from "./member-name";
import {
  applySourceCharBudget,
  cutToJsonLength,
  resolveEffectiveAnswerBudget,
  resolveEffectiveSnippetBudget,
  takeWithinBudget,
} from "./output-budget";
import { executeQuery } from "./query-engine";
import {
  brokenRecipeError,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { readSnapshot } from "./read-snapshot";
import { resolveRecipeParams } from "./recipe-params";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { findSymbolsByName, withSource } from "./show-engine";
import type { SnippetMatch, SymbolMatch } from "./show-engine";

export type TraceFailureKind = "param" | "query" | "internal";

export interface CallPathHop {
  file_path: string;
  caller_name: string;
  callee_name: string;
  line_start: number | null;
  hop: number;
  via: string;
}

/** A caller, a callee or a neighbouring file, with its definition if known. */
export interface Neighbour {
  /** Absent for a file. */
  name?: string;
  edge: ImpactNode["edge"];
  depth: number;
  via_base?: true;
  by_name?: true;
  not_followed?: true;
  /** `file`, the kind of the symbol, or absent when no definition is known. */
  kind?: string;
  /** Where it is defined, else where the call is. */
  file_path: string;
  line_start?: number;
  line_end?: number;
  signature?: string;
}

export interface TraceTruncation {
  snippets?: boolean;
}

function executeBundledRecipe(opts: {
  recipeId: string;
  root: string;
  provided: Record<string, string | number | boolean>;
}):
  | { ok: true; rows: Record<string, unknown>[] }
  | { ok: false; error: string; kind: TraceFailureKind } {
  const sql = getQueryRecipeSql(opts.recipeId);
  if (sql === undefined) {
    return {
      ok: false,
      error:
        brokenRecipeError(opts.recipeId) ??
        `codemap: bundled recipe "${opts.recipeId}" missing`,
      kind: "internal",
    };
  }

  const declared = getQueryRecipeParams(opts.recipeId);
  const resolved = resolveRecipeParams({
    recipeId: opts.recipeId,
    declared,
    provided: opts.provided,
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, kind: "param" };
  }

  const payload = executeQuery({
    sql,
    bindValues: resolved.values,
    root: opts.root,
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

const DEFAULT_MAX_DEPTH = 10;

const EDGES_BY_VIA = {
  calls: "calls",
  dependencies: "file imports",
  all: "calls or file imports",
};

interface TraceSearch {
  from: string;
  to: string;
  maxDepth?: number | undefined;
  via?: keyof typeof EDGES_BY_VIA | undefined;
}

export function readTraceNames({
  from,
  to,
}: Pick<TraceSearch, "from" | "to">): Pick<TraceSearch, "from" | "to"> {
  const db = openReadonlyDb();
  try {
    return { from: traceNameOf(db, from), to: traceNameOf(db, to) };
  } finally {
    closeDb(db, { readonly: true });
  }
}

function traceNameOf(db: CodemapDatabase, asked: string): string {
  const { name, member_of, matched_in } = resolveTarget(db, asked);
  if (member_of === undefined) return asked;
  const other = findSymbolsByName(db, { name }).find(
    ({ kind, parent_name, file_path }) =>
      kind !== "param" &&
      (parent_name !== member_of || file_path !== matched_in[0]),
  );
  if (other === undefined) return name;
  throw new ImpactScopeError(
    `trace can't pick \`${asked}\`: it finds functions by \`${name}\` alone, and ${placeOf(other)} has another \`${name}\`. \`impact\` for \`${asked}\` lists its callers and what it calls.`,
  );
}

export function executeCallPath(
  opts: TraceSearch & { root: string },
):
  | { ok: true; rows: CallPathHop[] }
  | { ok: false; error: string; kind: TraceFailureKind } {
  const { root, from, to, maxDepth = DEFAULT_MAX_DEPTH, via = "calls" } = opts;
  const result = executeBundledRecipe({
    recipeId: "call-path",
    root,
    provided: { from, to, max_depth: maxDepth, via },
  });
  if (!result.ok) return result;
  return { ok: true, rows: result.rows as unknown as CallPathHop[] };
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
  return hop.via !== "dependencies";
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

function traceSnippetsSkippedReason(
  path: CallPathHop[],
  snippetCount: number,
): string | undefined {
  if (path.length === 0 || snippetCount > 0) return undefined;
  if (path.every((hop) => !isCallHopSnippetEligible(hop))) {
    return "Path uses file-level dependency hops; use query_recipe call-path rows with `show` and `source` per hop.";
  }
  return "No indexed symbol definitions matched hop names; path rows are still valid.";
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
  note?: string;
}

function assertKnownNames(db: CodemapDatabase, names: string[]): void {
  const unknown = db
    .query<{ name: string }>(
      `SELECT wanted.value AS name FROM json_each(?) wanted
       WHERE NOT EXISTS (SELECT 1 FROM symbols WHERE name = wanted.value)
         AND NOT EXISTS (SELECT 1 FROM calls WHERE caller_name = wanted.value)
         AND NOT EXISTS (SELECT 1 FROM calls WHERE callee_name = wanted.value)`,
    )
    .all(JSON.stringify(dedupeNames(names)))
    .map(({ name }) => name);
  if (unknown.length > 0) throw notDefined(db, ...unknown);
}

function callWayNote(
  db: CodemapDatabase,
  from: string,
  to: string,
  maxDepth: number,
): string | undefined {
  const { matches } = findWalkedImpact(db, {
    target: to,
    direction: "up",
    depth: 0,
    limit: Number.MAX_SAFE_INTEGER,
  });
  const callers = matches.filter(
    ({ name, by_name }) => name === from && !by_name,
  );
  const steps = callers
    .filter(({ via_base }) => !via_base)
    .map(({ depth }) => depth);
  if (callers.length > 0 && steps.length === 0) {
    return `\`${from}\` reaches \`${to}\` only through a call of an interface or a base class, which trace doesn't follow. impact for \`${to}\` with direction up does, and marks these callers with \`via_base\`.`;
  }
  const nearest = Math.min(...steps);
  if (steps.length > 0 && nearest > maxDepth) {
    return `\`${from}\` reaches \`${to}\` in ${nearest} steps according to impact, more than \`max_depth\` ${maxDepth}. Try \`max_depth\` ${nearest}.`;
  }
  if (steps.length > 0 && isCalledInObject(db, matches)) {
    return `\`${from}\` reaches \`${to}\` through a call of a function in an object, which trace doesn't follow. impact for \`${to}\` with direction up does.`;
  }
  return undefined;
}

function isCalledInObject(
  db: CodemapDatabase,
  callers: readonly WalkedNode[],
): boolean {
  const called = callers.flatMap(({ depth, calls }) =>
    depth === 1 && calls ? [...calls.callee_ids] : [],
  );
  return (
    db
      .query(
        `SELECT 1 FROM json_each(?) called
         CROSS JOIN symbols s ON s.id = called.value AND s.object_path IS NOT NULL`,
      )
      .get(JSON.stringify(called)) != null
  );
}

function noPathNote(
  db: CodemapDatabase,
  { from, to, maxDepth = DEFAULT_MAX_DEPTH, via = "calls" }: TraceSearch,
): string {
  if (via !== "dependencies") {
    const note = callWayNote(db, from, to, maxDepth);
    if (note !== undefined) return note;
  }
  const doubt =
    "It can't see every call or import, so this doesn't prove that there is none.";
  if (from === to && via !== "dependencies") {
    return `Codemap found no direct call of \`${from}\` to itself, and trace doesn't look for a longer way back. ${doubt}`;
  }
  const hint =
    via === "calls" ? " `via` `all` looks through file imports too." : "";
  return `Codemap found no path from \`${from}\` to \`${to}\` through ${EDGES_BY_VIA[via]} with \`max_depth\` ${maxDepth}. ${doubt}${hint}`;
}

export function composeTraceResult(
  opts: TraceSearch & {
    root: string;
    path: CallPathHop[];
    budgetChars?: number | undefined;
  },
): TraceComposeResult {
  const db = openDb();
  try {
    const hasPath = opts.path.length > 0;
    if (!hasPath) assertKnownNames(db, [opts.from, opts.to]);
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
    const allSnippets = withSource(db, matches, opts.root);
    const budgeted = applySourceCharBudget(allSnippets, budget);
    const snippetsSkippedReason = traceSnippetsSkippedReason(
      opts.path,
      budgeted.items.length,
    );
    const warning = hasPath
      ? null
      : graphEmptyWarning(readResolutionCoverage(db));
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
      ...(!hasPath && { note: noPathNote(db, opts) }),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}

/** Neighbours that a hub can have too many of to be worth a row each. */
const MAX_FILES_PER_EDGE = 20;
/** Enough for "how many are there"; `impact` has the full list. */
const MAX_WALKED_NODES = 5_000;
const MAX_SIGNATURE_CHARS = 200;

/** One item of each list in turn, so that a cut hits all lists alike. */
function interleave<T>(lists: readonly T[][]): T[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  return Array.from({ length: longest }, (_, index) =>
    lists.flatMap((list) => list.slice(index, index + 1)),
  ).flat();
}

/** The order of an answer: callers, callees, files, near before far. */
const EDGE_ORDER: readonly Neighbour["edge"][] = [
  "called_by",
  "called_via_base",
  "called_by_name",
  "created_by",
  "calls",
  "creates",
  "depends_on",
  "depended_on_by",
];

const byDepthAndEdge = (a: Neighbour, b: Neighbour): number =>
  Number(a.kind === "file") - Number(b.kind === "file") ||
  compareCertainty(a, b) ||
  a.depth - b.depth ||
  EDGE_ORDER.indexOf(a.edge) - EDGE_ORDER.indexOf(b.edge);

interface Neighbourhood {
  calls: Neighbour[];
  files: Neighbour[];
  /** Neighbouring files before {@link MAX_FILES_PER_EDGE}. */
  fileCount: number;
  /** There are more calls than the walk returned. */
  isOpen: boolean;
  warning: string | undefined;
}

function findNeighbourhood(
  db: CodemapDatabase,
  opts: {
    name: string;
    depth: number;
    /** Only the definitions in these files. */
    files?: readonly string[] | undefined;
  },
): Neighbourhood {
  if (opts.files?.length === 0) {
    return {
      calls: [],
      files: [],
      fileCount: 0,
      isOpen: false,
      warning: undefined,
    };
  }
  const { matches, summary, target, warning } = findWalkedImpact(db, {
    target: opts.name,
    via: "calls",
    depth: opts.depth,
    limit: MAX_WALKED_NODES,
    files: opts.files,
  });
  const definitions = new Map(
    db
      .query<
        Required<Omit<Neighbour, "name" | "edge" | "depth">> & { id: number }
      >(
        `SELECT s.id, s.kind, s.file_path, s.line_start, s.line_end, s.signature
         FROM json_each(?) wanted CROSS JOIN symbols s ON s.id = wanted.value`,
      )
      .all(
        JSON.stringify(
          matches.flatMap(({ symbolId }) =>
            symbolId === undefined ? [] : [symbolId],
          ),
        ),
      )
      .map(({ id, signature, ...place }) => [
        id,
        { ...place, signature: shorten(signature) },
      ]),
  );
  const toNeighbours = (direction: "up" | "down"): Neighbour[] =>
    matches
      .filter((match) => match.direction === direction)
      .map(({ name, edge, depth, via_base, by_name, not_followed, ...at }) => ({
        ...(name === undefined ? {} : { name }),
        edge,
        depth,
        ...(via_base && { via_base }),
        ...(by_name && { by_name }),
        ...(not_followed && { not_followed }),
        ...((at.symbolId === undefined
          ? undefined
          : definitions.get(at.symbolId)) ?? {
          file_path: at.file_path,
        }),
      }));
  const files = target.kind === "symbol" ? target.matched_in : [];
  const outward = neighbouringFiles(db, files, "depends_on");
  const inward = neighbouringFiles(db, files, "depended_on_by");
  return {
    // A cut must not hide the callers behind the callees.
    calls: interleave([toNeighbours("up"), toNeighbours("down")]),
    files: [outward, inward].flatMap((list) =>
      list.slice(0, MAX_FILES_PER_EDGE),
    ),
    fileCount: outward.length + inward.length,
    isOpen: summary.terminated_by === "limit",
    warning,
  };
}

function neighbouringFiles(
  db: CodemapDatabase,
  files: readonly string[],
  edge: "depends_on" | "depended_on_by",
): Neighbour[] {
  const [own, other] =
    edge === "depends_on" ? ["from_path", "to_path"] : ["to_path", "from_path"];
  return db
    .query<{ file_path: string }>(
      `SELECT DISTINCT d.${other} AS file_path
       FROM json_each(?) wanted CROSS JOIN dependencies d ON d.${own} = wanted.value
       ORDER BY 1`,
    )
    .all(JSON.stringify(files))
    .map(({ file_path }) => ({ edge, depth: 1, kind: "file", file_path }));
}

function shorten(signature: string): string {
  return signature.length > MAX_SIGNATURE_CHARS
    ? `${signature.slice(0, MAX_SIGNATURE_CHARS - 1).toWellFormed()}…`
    : signature;
}

function definitionsOf(
  db: CodemapDatabase,
  neighbours: readonly Neighbour[],
): SymbolMatch[] {
  return neighbours.flatMap(({ name, kind, file_path, line_start }) => {
    if (name === undefined || kind === undefined) return [];
    const match = findSymbolsByName(db, {
      name,
      kind,
      inPath: file_path,
    }).find((found) => found.line_start === line_start);
    return match === undefined ? [] : [match];
  });
}

function uniqueDefinitions(matches: readonly SymbolMatch[]): SymbolMatch[] {
  const byPlace = new Map<string, SymbolMatch>();
  for (const match of matches) {
    const key = `${symbolKey(match.name, match.file_path)}\0${match.line_start}`;
    if (!byPlace.has(key)) byPlace.set(key, match);
  }
  return [...byPlace.values()];
}

function takeSnippets(snippets: SnippetMatch[], room: number): SnippetMatch[] {
  const [first, ...others] = snippets;
  if (first?.source === undefined || JSON.stringify(first).length < room) {
    return takeWithinBudget(snippets, room).items;
  }
  const cut = { ...first, source: "", source_truncated: true };
  const roomForFirst = room / 2 - JSON.stringify(cut).length;
  cut.source = cutToJsonLength(first.source, roomForFirst);
  if (cut.source === "") return [];
  return takeWithinBudget([cut, ...others], room).items;
}

interface CutList {
  key: "rows" | "files" | "snippets";
  shown: number;
  total: number;
  /** The total is only what the walk counted before it stopped. */
  isOpen?: boolean;
  what: string;
}

export interface NeighbourTruncation {
  rows?: true;
  files?: true;
  snippets?: true;
  message: string;
}

function describeCuts(
  lists: CutList[],
): { truncated: false } | { truncated: true; truncation: NeighbourTruncation } {
  const cut = lists.filter(({ shown, total }) => shown < total);
  if (cut.length === 0) return { truncated: false };
  const parts = cut.map(
    ({ shown, total, isOpen, what }) =>
      `${shown} of ${isOpen ? "more than " : ""}${total} ${what}`,
  );
  return {
    truncated: true,
    truncation: {
      ...Object.fromEntries(cut.map(({ key }) => [key, true])),
      message: `This answer is cut: ${parts.join(", ")}. Raise budget_chars for more. impact with the name lists all callers and callees, impact with a file path all neighbouring files.`,
    },
  };
}

export interface ExploreComposeResult {
  names: string[];
  rows: (Neighbour & { symbol: string })[];
  snippets: SnippetMatch[];
  truncated: boolean;
  truncation?: NeighbourTruncation;
  warning?: string;
}

export function composeExploreResult(opts: {
  root: string;
  names: string[];
  inPath?: string | undefined;
  depth?: number | undefined;
  kind?: string | undefined;
  budgetChars?: number | undefined;
}): ExploreComposeResult {
  const names = dedupeNames(opts.names);
  const isWanted = ({ kind }: Neighbour) =>
    opts.kind === undefined || kind === opts.kind;
  const db = openReadonlyDb();
  try {
    return readSnapshot(db, () => {
      const budget = resolveEffectiveAnswerBudget(db, opts.budgetChars);
      const found = names.map((symbol) => {
        const definitions = findSymbolsByName(db, {
          name: symbol,
          inPath: opts.inPath,
        });
        const neighbourhood = findNeighbourhood(db, {
          name: symbol,
          depth: opts.depth ?? 1,
          files: opts.inPath
            ? definitions.map(({ file_path }) => file_path)
            : undefined,
        });
        const tag = (row: Neighbour) => ({ symbol, ...row });
        return {
          ...neighbourhood,
          symbol,
          definitions,
          calls: neighbourhood.calls.filter(isWanted).map(tag),
          files: neighbourhood.files.filter(isWanted).map(tag),
        };
      });
      const calls = interleave(found.map((each) => each.calls));
      const files = interleave(found.map((each) => each.files));
      const listed = takeWithinBudget([...calls, ...files], (budget * 2) / 3);
      const shownCalls = Math.min(listed.items.length, calls.length);
      const allSnippets = withSource(
        db,
        uniqueDefinitions(
          interleave([
            interleave(found.map((each) => each.definitions)),
            definitionsOf(db, listed.items),
          ]),
        ),
        opts.root,
      );
      const snippets = takeSnippets(allSnippets, budget - listed.chars);
      const order = new Map(names.map((name, index) => [name, index]));
      const undefinedNames = found
        .filter(({ definitions }) => definitions.length === 0)
        .map(({ symbol }) => `"${symbol}"`);
      const place = opts.inPath === undefined ? "the index" : opts.inPath;
      const warnings = [
        ...(undefinedNames.length === 0
          ? []
          : [
              `No definition of ${undefinedNames.join(", ")} in ${place}.`,
              ...names.flatMap((name) => whyNoMember(db, name) ?? []),
            ]),
        ...new Set(found.flatMap(({ warning }) => warning ?? [])),
      ];
      return {
        names,
        rows: listed.items.toSorted(
          (a, b) =>
            order.get(a.symbol)! - order.get(b.symbol)! || byDepthAndEdge(a, b),
        ),
        snippets,
        ...describeCuts([
          {
            key: "rows",
            shown: shownCalls,
            total: calls.length,
            isOpen: found.some((each) => each.isOpen),
            what: "callers and callees",
          },
          {
            key: "files",
            shown: listed.items.length - shownCalls,
            total: found.reduce(
              (sum, each) =>
                sum + (each.files.length === 0 ? 0 : each.fileCount),
              0,
            ),
            what: "neighbouring files",
          },
          snippetCut(snippets, allSnippets),
        ]),
        ...(warnings.length === 0 ? {} : { warning: warnings.join(" ") }),
      };
    });
  } finally {
    closeDb(db, { readonly: true });
  }
}

function snippetCut(shown: SnippetMatch[], all: SnippetMatch[]): CutList {
  return {
    key: "snippets",
    shown: shown.filter((snippet) => !snippet.source_truncated).length,
    total: all.length,
    what: "whole snippets",
  };
}
