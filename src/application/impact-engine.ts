import { CALL_GRAPH_SQL } from "../db";
import type { CodemapDatabase } from "../db";
import { createClassMembers, memberNameOf } from "./class-members";
import { readSnapshot } from "./read-snapshot";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { looksLikeDirectory } from "./show-engine";

/** Walk direction. `up` = callers/dependents, `down` = callees/dependencies. */
export type ImpactDirection = "up" | "down" | "both";

/** Graph backend. `all` = every backend compatible with the resolved target. */
export type ImpactBackend = "dependencies" | "calls" | "imports" | "all";

export type ImpactTargetKind = "symbol" | "file";

/**
 * One node in the impact walk. `edge` says which relation got us here from
 * the previous hop; `name` is set for `symbol` rows only.
 */
export interface ImpactNode {
  depth: number;
  direction: "up" | "down";
  edge:
    | "called_by"
    | "called_via_base"
    | "calls"
    | "created_by"
    | "creates"
    | "depends_on"
    | "depended_on_by"
    | "imports"
    | "imported_by";
  kind: ImpactTargetKind;
  name?: string;
  file_path: string;
  line_start?: number;
}

/** A node with the definition that the walk reached, when it knows which. */
export interface WalkedNode extends ImpactNode {
  symbolId?: number | undefined;
}

/**
 * `matched_in`: file targets → `[file_path]`; symbol targets → every file
 * declaring a matching symbol (multi-match still single envelope).
 */
export interface ImpactTarget {
  kind: ImpactTargetKind;
  name: string;
  matched_in: string[];
}

/** Why the walk stopped — surfaces in the result envelope's `summary`. */
export type ImpactTermination = "depth" | "limit" | "exhausted" | "cycle";

export interface ImpactSummary {
  nodes: number;
  max_depth_reached: number;
  by_kind: Record<string, number>;
  terminated_by: ImpactTermination;
}

export interface ImpactResult<Node extends ImpactNode = ImpactNode> {
  target: ImpactTarget;
  direction: ImpactDirection;
  via: Array<"dependencies" | "calls" | "imports">;
  depth_limit: number;
  matches: Node[];
  summary: ImpactSummary;
  /**
   * Set when `--via <backend>` couldn't apply to the resolved target kind
   * (e.g. `--via calls` against a file target, or `--via dependencies`
   * against a symbol). Tells the agent why their backend selection
   * yielded fewer rows than expected.
   */
  skipped_backends?: Array<{
    backend: "dependencies" | "calls" | "imports";
    reason: string;
  }>;
  /**
   * Set when `inPath` does not match any defining file for a symbol target.
   * Matches are empty; tells the agent why the scope filter yielded no graph.
   */
  skipped_scope?: { reason: string };
  /**
   * Members of a base class or interface that the target overrides or
   * implements. A call to one of them may run the target; such callers have the
   * edge `called_via_base`.
   */
  via_base?: { member: string; file_path: string; line_start: number }[];
  /**
   * For a class or interface member: calls with the same last name (`*.save`)
   * whose class isn't known, so any of them may call the target.
   */
  possible_calls?: { name: string; count: number };
  /**
   * Set on an empty walk when the index's unresolved import ratio is high
   * enough to explain it. Omitted for non-empty results and healthy graphs.
   */
  warning?: string;
}

export interface FindImpactOpts {
  /** Symbol name (exact, case-sensitive) OR project-relative file path. */
  target: string;
  /** Default `both`. */
  direction?: ImpactDirection | undefined;
  /** Default `all` (every backend compatible with the target kind). */
  via?: ImpactBackend | undefined;
  /** Default `3`. `0` = unbounded (still cycle-detected and limit-capped). */
  depth?: number | undefined;
  /** Default `500`. Caps total rows; truncation surfaces as `terminated_by: "limit"`. */
  limit?: number | undefined;
  /**
   * Optional defining-file scope for symbol targets (show-engine prefix/exact
   * rules — directory-shaped paths are prefix filters; otherwise exact file).
   */
  inPath?: string | undefined;
}

const DEFAULT_DEPTH = 3;
const DEFAULT_LIMIT = 500;
// Sentinel for "unbounded" walks — well past any real-world graph depth and
// keeps the depth check uniform.
const UNBOUNDED_DEPTH_SENTINEL = 1_000_000;

/**
 * One breadth-first walk per (direction, backend); JS-side dedup + summary.
 * Backends per target kind: file → `dependencies` + `imports`;
 * symbol → `calls`. Incompatible explicit `--via` lands in `skipped_backends`.
 *
 * The answer takes many queries, so it reads one snapshot. Pass a read-only
 * handle: on a writable one the snapshot takes SQLite's write lock.
 */
export function findImpact(
  db: CodemapDatabase,
  opts: FindImpactOpts,
): ImpactResult {
  const result = findWalkedImpact(db, opts);
  return {
    ...result,
    matches: result.matches.map(({ symbolId: _symbolId, ...node }) => node),
  };
}

interface WalkedImpactOpts extends FindImpactOpts {
  /** Only the definitions of the target in these files. */
  files?: readonly string[] | undefined;
}

/** {@link findImpact} for callers that go on with the definitions it reached. */
export function findWalkedImpact(
  db: CodemapDatabase,
  opts: WalkedImpactOpts,
): ImpactResult<WalkedNode> {
  return readSnapshot(db, () => answerImpact(db, opts));
}

function answerImpact(
  db: CodemapDatabase,
  opts: WalkedImpactOpts,
): ImpactResult<WalkedNode> {
  const direction: ImpactDirection = opts.direction ?? "both";
  const viaOpt: ImpactBackend = opts.via ?? "all";
  const depthRaw = opts.depth ?? DEFAULT_DEPTH;
  const depthLimit = depthRaw === 0 ? UNBOUNDED_DEPTH_SENTINEL : depthRaw;
  const limit = opts.limit ?? DEFAULT_LIMIT;

  let target = resolveTarget(db, opts.target);
  const { backends, skipped } = resolveBackends(viaOpt, target.kind);

  if (
    opts.inPath !== undefined &&
    opts.inPath.length > 0 &&
    target.kind === "symbol" &&
    target.matched_in.length > 0
  ) {
    const scoped = filterMatchedInByInPath(target.matched_in, opts.inPath);
    if (scoped.length === 0) {
      const empty = emptyImpactResult({
        target: { ...target, matched_in: scoped },
        direction,
        backends,
        depthRaw,
        depthLimit,
        limit,
        skipped,
        skippedScope: {
          reason: `inPath "${opts.inPath}" does not match any defining file for symbol "${target.name}"`,
        },
      });
      const warning = graphEmptyWarning(readResolutionCoverage(db));
      if (warning !== null) empty.warning = warning;
      return empty;
    }
    target = { ...target, matched_in: scoped };
  }
  if (opts.files !== undefined) {
    const files = new Set(opts.files);
    target = {
      ...target,
      matched_in: target.matched_in.filter((file) => files.has(file)),
    };
  }
  const directions: Array<"up" | "down"> =
    direction === "both" ? ["up", "down"] : [direction];

  const allNodes: WalkedNode[] = [];
  let maxDepth = 0;
  let depthCapped = false;

  const scoped =
    opts.files !== undefined ||
    (opts.inPath !== undefined && opts.inPath.length > 0);

  for (const dir of directions) {
    for (const backend of backends) {
      const rows = walk(db, {
        target,
        scoped,
        direction: dir,
        backend,
        depthLimit,
        // Pull one extra row so we can detect "more available" for
        // termination_by: "depth" classification.
        rowCap: limit + 1,
      });
      for (const r of rows) {
        if (r.depth > maxDepth) maxDepth = r.depth;
        if (r.depth >= depthLimit) depthCapped = true;
        allNodes.push(r);
      }
    }
  }

  // A file that both file backends reach is one row, at its shallowest depth.
  // Edge label kept from the first hit (deterministic per `walk()` ordering).
  const dedupedMap = new Map<string, WalkedNode>();
  for (const n of allNodes) {
    const key = `${n.direction}|${n.kind}|${n.name ?? ""}|${n.file_path}|${n.line_start ?? ""}`;
    const existing = dedupedMap.get(key);
    if (!existing || n.depth < existing.depth) dedupedMap.set(key, n);
  }
  const deduped = [...dedupedMap.values()].sort(
    (a, b) =>
      a.depth - b.depth ||
      a.direction.localeCompare(b.direction) ||
      a.file_path.localeCompare(b.file_path) ||
      (a.name ?? "").localeCompare(b.name ?? "") ||
      (a.line_start ?? 0) - (b.line_start ?? 0),
  );

  // "limit" wins over "depth" (truncation is the more actionable signal);
  // "depth" is heuristic — we don't probe depth+1 to confirm more existed.
  const terminationBy: ImpactTermination =
    deduped.length > limit ? "limit" : depthCapped ? "depth" : "exhausted";
  const matches = deduped.slice(0, limit);

  const byKind: Record<string, number> = {};
  for (const n of matches) byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;

  const result: ImpactResult<WalkedNode> = {
    target,
    direction,
    via: backends,
    depth_limit: depthRaw,
    matches,
    summary: {
      nodes: matches.length,
      max_depth_reached: maxDepth,
      by_kind: byKind,
      terminated_by: terminationBy,
    },
  };
  if (skipped.length > 0) result.skipped_backends = skipped;
  if (directions.includes("up") && backends.includes("calls")) {
    Object.assign(result, describeMember(db, target));
  }
  if (matches.length === 0) {
    const warning = graphEmptyWarning(readResolutionCoverage(db));
    if (warning !== null) result.warning = warning;
  }
  return result;
}

/** What a list of callers can't show for a member of a class or interface. */
function describeMember(
  db: CodemapDatabase,
  target: ImpactTarget,
): Pick<ImpactResult, "via_base" | "possible_calls"> {
  const files = new Set(target.matched_in);
  const members = (
    findDefinitions(db, [target.name]).get(target.name) ?? []
  ).filter(({ file_path, kind }) => files.has(file_path) && isMemberKind(kind));
  if (members.length === 0) return {};

  const { replacedBy } = createClassMembers(db);
  const bases = new Map(
    members
      .flatMap(({ file_path, id }) => replacedBy(file_path, id))
      .map((base) => [base.id, base]),
  );
  const { count } = db
    .query<{ count: number }>(
      `SELECT COUNT(DISTINCT c.id) AS count
       FROM "references" r
       CROSS JOIN calls c ON c.file_path = r.file_path
         AND c.line_start = r.line_start AND c.column_start = r.column_start
       WHERE r.name = ? AND r.kind = 'member'
         AND c.callee_symbol_id IS NULL AND c.provenance = 'ast'`,
    )
    .get(target.name)!;
  return {
    ...(bases.size > 0 && {
      via_base: [...bases.values()].map((base) => ({
        member: `${base.parent_name}.${base.name}`,
        file_path: base.file_path,
        line_start: base.line_start,
      })),
    }),
    ...(count > 0 && {
      possible_calls: { name: `*.${target.name}`, count },
    }),
  };
}

/**
 * Decide whether the user-supplied string is a file path or a symbol name.
 *
 * - Contains `/` OR matches an indexed `files.path` row → file target.
 * - Otherwise → symbol target. Symbols resolve to every file declaring a
 *   matching name (caller picks via `--in <path>` if multi-match).
 *
 * Mirrors the file-vs-symbol heuristic `cmd-show.ts` uses; the engine
 * doesn't need oxc-resolver here because targets are project-relative
 * paths or bare names — no module-id resolution.
 */
function resolveTarget(db: CodemapDatabase, raw: string): ImpactTarget {
  const looksLikeFile = raw.includes("/") || raw.includes("\\");
  if (looksLikeFile) {
    return { kind: "file", name: raw, matched_in: [raw] };
  }

  const fileRow = db
    .query("SELECT path FROM files WHERE path = ? LIMIT 1")
    .get(raw) as { path: string } | null;
  if (fileRow) {
    return { kind: "file", name: raw, matched_in: [raw] };
  }

  const symFiles = db
    .query(
      "SELECT DISTINCT file_path FROM symbols WHERE name = ? ORDER BY file_path ASC",
    )
    .all(raw) as Array<{ file_path: string }>;
  return {
    kind: "symbol",
    name: raw,
    matched_in: symFiles.map((r) => r.file_path),
  };
}

function resolveBackends(
  via: ImpactBackend,
  targetKind: ImpactTargetKind,
): {
  backends: Array<"dependencies" | "calls" | "imports">;
  skipped: Array<{
    backend: "dependencies" | "calls" | "imports";
    reason: string;
  }>;
} {
  const fileBackends: Array<"dependencies" | "imports"> = [
    "dependencies",
    "imports",
  ];
  const symbolBackends: Array<"calls"> = ["calls"];

  if (via === "all") {
    return targetKind === "file"
      ? { backends: [...fileBackends], skipped: [] }
      : { backends: [...symbolBackends], skipped: [] };
  }

  if (via === "calls") {
    return targetKind === "symbol"
      ? { backends: ["calls"], skipped: [] }
      : {
          backends: [],
          skipped: [
            {
              backend: "calls",
              reason: "calls table is symbol-level; target resolved to a file",
            },
          ],
        };
  }
  if (via === "dependencies" || via === "imports") {
    return targetKind === "file"
      ? { backends: [via], skipped: [] }
      : {
          backends: [],
          skipped: [
            {
              backend: via,
              reason: `${via} table is file-level; target resolved to a symbol`,
            },
          ],
        };
  }
  return { backends: [], skipped: [] };
}

interface WalkOpts {
  target: ImpactTarget;
  /** `inPath` narrowed `target.matched_in`. */
  scoped: boolean;
  direction: "up" | "down";
  backend: "dependencies" | "calls" | "imports";
  depthLimit: number;
  rowCap: number;
}

/**
 * One breadth-first walk per backend × direction, in depth then name order.
 */
function walk(db: CodemapDatabase, opts: WalkOpts): WalkedNode[] {
  if (opts.backend !== "calls") return walkFileGraph(db, opts);
  return opts.direction === "up"
    ? walkCallers(db, opts)
    : walkCallees(db, opts);
}

/**
 * Visit each node once, at its shortest depth, so the work grows with nodes
 * and edges and a cycle ends by itself. `neighbours` returns every node one
 * hop from the frontier, in result order. The walk stops at `rowCap` matches,
 * because deeper rows sort last. Nodes with one `matchOf` can end up as one
 * match, so they count once.
 */
function breadthFirst<T extends { node: string }>(
  seeds: { nodes: T[]; visited: Iterable<string> },
  opts: Pick<WalkOpts, "depthLimit" | "rowCap">,
  neighbours: (frontier: T[], depth: number) => T[],
  matchOf: (row: T) => string = (row) => row.node,
): Array<T & { depth: number }> {
  const visited = new Set(seeds.visited);
  const matches = new Set<string>();
  const rows: Array<T & { depth: number }> = [];
  let frontier = seeds.nodes;
  for (let depth = 0; depth < opts.depthLimit && frontier.length > 0; depth++) {
    const next: T[] = [];
    for (const row of neighbours(frontier, depth)) {
      if (visited.has(row.node)) continue;
      visited.add(row.node);
      next.push(row);
      rows.push({ ...row, depth: depth + 1 });
      matches.add(matchOf(row));
      if (matches.size >= opts.rowCap) return rows;
    }
    frontier = next;
  }
  return rows;
}

const nameInFile = (row: { name: string; file_path: string }): string =>
  `${row.name}\0${row.file_path}`;

interface Definition {
  id: number;
  file_path: string;
  name: string;
  parent_name: string | null;
  kind: string;
  line_start: number;
  line_end: number;
  /** The scope it is declared in; overload signatures share it. */
  scope_local_id: number;
  /** Stored under a member name, with its own scope as `scope_local_id`. */
  is_member: number;
  name_column_start: number;
  name_column_end: number;
  signature: string;
}

/** `constructor(private save: () => void)` declares a property. */
const KIND_SQL = `CASE WHEN s.kind = 'param' AND s.class_scope_id IS NOT NULL
                THEN 'property' ELSE s.kind END`;

const DEFINITION_SQL = `s.id, s.file_path, s.name, s.parent_name, ${KIND_SQL} AS kind,
              s.line_start, s.line_end, s.scope_local_id,
              s.name_column_start, s.name_column_end, s.signature,
              s.kind IN ('method', 'getter', 'setter', 'property') AND EXISTS (
                SELECT 1 FROM scopes own
                WHERE own.file_path = s.file_path
                  AND own.local_id = s.scope_local_id AND own.kind = 'method'
              ) AS is_member`;

interface CallSite {
  file_path: string;
  line_start: number;
  caller_name: string;
  /** Null for the file's top level and for methods of an unnamed default class. */
  caller_symbol_id: number | null;
  callee_name: string;
  callee_symbol_id: number | null;
  /** Kind of the symbol the callee resolved to. */
  callee_kind: string | null;
  callee_resolution_kind: string | null;
  /** {@link UNKNOWN_VALUE_SQL} */
  callee_is_value: number;
  /** Not a call: the caller creates the object that holds the callee. */
  creates: number;
}

/** A function in one file; its symbol tells `A.run` from `B.run`. */
interface Caller {
  node: string;
  name: string;
  file_path: string;
  symbolId: number | null;
  edge: "called_by" | "called_via_base" | "created_by";
}

interface Callee {
  node: string;
  name: string;
  /** The first file that calls it. */
  file_path: string;
  /** Absent when the index can't tell which definition is called. */
  definition?: Definition | undefined;
  /** Without one definition, the walk goes on for every caller of the name. */
  byName: boolean;
  created: boolean;
}

function findDefinitions(
  db: CodemapDatabase,
  names: Iterable<string>,
): Map<string, Definition[]> {
  const byName = new Map<string, Definition[]>();
  const rows = db
    .query<Definition>(
      `SELECT ${DEFINITION_SQL}
       FROM json_each(?) wanted
       CROSS JOIN symbols s ON s.name = wanted.value
       ORDER BY s.file_path, s.line_start`,
    )
    .all(JSON.stringify([...new Set(names)]));
  for (const row of rows) {
    const list = byName.get(row.name);
    if (list === undefined) byName.set(row.name, [row]);
    else list.push(row);
  }
  return byName;
}

function groupByFile(definitions: Definition[]): Map<string, Definition[]> {
  const byFile = new Map<string, Definition[]>();
  for (const definition of definitions) {
    const list = byFile.get(definition.file_path);
    if (list === undefined) byFile.set(definition.file_path, [definition]);
    else list.push(definition);
  }
  return byFile;
}

function indexById(
  byName: Map<string, Definition[]>,
): Map<number | null, Definition> {
  return new Map([...byName.values()].flat().map((d) => [d.id, d]));
}

/**
 * A function, class or class field with calls named like the symbol `s`, or an
 * export of that name. A method is not one: a bare call never reaches it.
 */
const offersName = (module: string): string =>
  `(EXISTS (SELECT 1 FROM symbols m
            WHERE m.file_path = ${module} AND m.name = s.name
              AND (m.kind IN ('function', 'class')
                OR m.kind = 'property' AND EXISTS (
                  SELECT 1 FROM calls body
                  WHERE body.file_path = m.file_path AND body.caller_name = m.name)))
    OR EXISTS (SELECT 1 FROM exports x
               WHERE x.file_path = ${module} AND x.name = s.name)
    OR EXISTS (SELECT 1 FROM re_export_chains r
               WHERE r.from_file = ${module} AND r.from_name = s.name))`;

/**
 * A parameter or constant of the calling file whose value nothing points to, so
 * that going on by its name would be a guess: no function of that name here, no
 * `require` or `import()` on its line, and for a constant no import of that
 * name. A parameter stands for no import, except the one of an `import()`
 * callback, at most two lines below it. A destructured name is a member of
 * something, so any import from a module with that name counts for it, and it
 * also leads on when one function in the project has it.
 */
const UNKNOWN_VALUE_SQL = `s.kind IN ('param', 'const', 'let', 'var')
  AND s.file_path = c.file_path
  AND (s.kind = 'param'
    -- The signature of a destructured name has no 'const'.
    OR s.signature LIKE s.kind || ' %'
    OR (SELECT COUNT(*) FROM symbols o WHERE o.name = s.name
          AND o.kind IN ('function', 'method', 'class')
          -- An abstract method has no body to go on from.
          AND NOT (o.kind = 'method' AND o.body_line_count IS NULL)) != 1)
  AND NOT EXISTS (
    SELECT 1 FROM symbols here
    WHERE here.file_path = s.file_path AND here.name = s.name
      AND here.kind IN ('function', 'class'))
  AND NOT EXISTS (
    SELECT 1 FROM dynamic_imports d
    WHERE d.file_path = s.file_path
      AND (d.line_start BETWEEN s.line_start AND s.line_end
        OR (s.kind != 'param'
              OR d.line_start BETWEEN s.line_start - 2 AND s.line_start)
          AND ${offersName("d.resolved_path")}))
  AND (s.kind = 'param' OR NOT EXISTS (
    SELECT 1 FROM imports i
    WHERE i.file_path = s.file_path
      AND (i.kind = 'require' AND i.line_number BETWEEN s.line_start AND s.line_end
        -- A require can end lines below the name, and has no import_specifiers.
        OR (i.kind = 'require' AND s.signature NOT LIKE s.kind || ' %'
          OR EXISTS (
            SELECT 1 FROM import_specifiers p
            WHERE p.import_id = i.id AND p.is_type_only = 0
              AND (p.kind = 'namespace'
                -- A destructured name may be a member of what an import returns.
                OR s.signature NOT LIKE s.kind || ' %'
                OR s.name IN (p.imported_name, p.local_name))))
          AND ${offersName("i.resolved_path")})))`;

/** Calls and `creates` links whose `column` is one of `values`. */
function findCallSites(
  db: CodemapDatabase,
  column: "callee_name" | "callee_symbol_id" | "caller_name",
  values: Iterable<string | number>,
): CallSite[] {
  // CROSS JOIN keeps the values outermost, so each one is an index lookup.
  return db
    .query<CallSite>(
      `SELECT c.file_path, c.line_start, c.caller_name, c.caller_symbol_id, c.callee_name,
              c.callee_symbol_id, c.callee_resolution_kind,
              COALESCE(c.provenance = 'creates', 0) AS creates,
              ${KIND_SQL} AS callee_kind,
              COALESCE(${UNKNOWN_VALUE_SQL}, 0) AS callee_is_value
       FROM json_each(?) wanted
       CROSS JOIN calls c ON c.${column} = wanted.value
       LEFT JOIN symbols s ON s.id = c.callee_symbol_id
       WHERE ${CALL_GRAPH_SQL}`,
    )
    .all(JSON.stringify([...values]));
}

/**
 * Parameters and local constants can stand in for an import, so only another
 * function or class proves that a call means something else.
 */
function isAnotherCallable(kind: string | null): boolean {
  return kind === "function" || kind === "class";
}

/** A call that resolved to one of these leads there and nowhere else. */
function isDefinition(kind: string | null): boolean {
  return isAnotherCallable(kind) || isMemberKind(kind);
}

/** Written `this.name` or `super.name`, never the bare name. */
function isMemberKind(kind: string | null): boolean {
  return (
    kind === "method" ||
    kind === "getter" ||
    kind === "setter" ||
    kind === "property"
  );
}

/** Imported from somewhere the index can't follow, a build for example. */
function isUnfollowedImport(call: CallSite): boolean {
  const kind = call.callee_resolution_kind;
  return (
    call.callee_symbol_id === null &&
    (kind === "imported" || kind === "re-exported")
  );
}

/** Calls a name that was imported from a library, so nothing in the project. */
function isLibraryCall(call: CallSite): boolean {
  return call.callee_resolution_kind === "library";
}

/** A bare name rarely means a member, so members count only among themselves. */
function isShared(definitions: Definition[]): boolean {
  const declared = definitions.filter((definition) => !definition.is_member);
  const places = new Set<string>();
  for (const { file_path, parent_name, kind } of declared.length > 0
    ? declared
    : definitions) {
    if (isAnotherCallable(kind) || kind === "method") {
      places.add(`${file_path}\0${parent_name}`);
    }
  }
  return places.size > 1;
}

function walkCallers(db: CodemapDatabase, opts: WalkOpts): WalkedNode[] {
  const { name: targetName, matched_in } = opts.target;
  const targetFiles = new Set(matched_in);
  const namesakes = findDefinitions(db, [targetName]).get(targetName) ?? [];
  const inTargetFiles = namesakes.filter((definition) =>
    targetFiles.has(definition.file_path),
  );
  const required = new Set(
    findCallSites(db, "callee_name", [targetName])
      .filter(isLibraryCall)
      .map((call) => call.callee_symbol_id),
  );
  // A parameter, or a constant that holds something from a library, is only
  // meant when nothing else has the name.
  const isOwn = ({ id, kind }: Definition): boolean =>
    kind !== "param" && !required.has(id);
  const own = inTargetFiles.filter(isOwn);
  const targets = own.length > 0 ? own : inTargetFiles;
  const targetIds = new Set(targets.map((definition) => definition.id));
  const isDefined = namesakes.some(isOwn);
  const { replacedBy } = createClassMembers(db);
  const hop = (frontier: Caller[], depth: number): Caller[] => {
    const ids = new Set<number>();
    const members: Definition[] = [];
    /** Names whose unresolved calls count from every file. */
    const anywhere = new Set<string>();
    /** `name\0file` for names whose unresolved calls count from that file only. */
    const inFile = new Set<string>();
    const names = new Set<string>();
    /** Names that an import the index can't follow may lead to. */
    const importable = new Set<string>();
    if (depth === 0) {
      names.add(targetName);
      importable.add(targetName);
      for (const definition of targets) ids.add(definition.id);
      members.push(...targets);
      if (!opts.scoped || !isShared(namesakes)) anywhere.add(targetName);
      else for (const file of targetFiles) inFile.add(`${targetName}\0${file}`);
    } else {
      const definitions = findDefinitions(
        db,
        frontier.map((caller) => caller.name),
      );
      const byId = indexById(definitions);
      const shared = new Map<string, boolean>();
      for (const [name, list] of definitions) shared.set(name, isShared(list));
      for (const { name, file_path, symbolId } of frontier) {
        names.add(name);
        const own = byId.get(symbolId);
        for (const definition of definitions.get(name) ?? []) {
          if (own && definitionNode(own) === definitionNode(definition)) {
            ids.add(definition.id);
            members.push(definition);
          }
        }
        if (!own?.is_member) importable.add(name);
        if (own?.is_member || shared.get(name) === true) {
          inFile.add(`${name}\0${file_path}`);
        } else anywhere.add(name);
      }
    }

    const baseIds = new Set(
      members
        .filter(({ kind }) => isMemberKind(kind))
        .flatMap(({ file_path, id }) => replacedBy(file_path, id))
        .map((base) => base.id),
    );
    const calls = [
      ...findCallSites(db, "callee_name", names),
      ...findCallSites(db, "callee_symbol_id", ids),
      ...findCallSites(db, "callee_symbol_id", baseIds),
    ];
    const callers = new Map<string, Caller>();
    for (const call of calls) {
      const id = call.callee_symbol_id;
      const isDirect = id !== null && ids.has(id);
      const isViaBase = id !== null && !isDirect && baseIds.has(id);
      const isCalled =
        isDirect ||
        isViaBase ||
        (!call.creates &&
          !(isDefined && isLibraryCall(call)) &&
          !call.callee_is_value &&
          !isAnotherCallable(call.callee_kind) &&
          (anywhere.has(call.callee_name) ||
            inFile.has(`${call.callee_name}\0${call.file_path}`) ||
            (isUnfollowedImport(call) && importable.has(call.callee_name))));
      if (!isCalled) continue;
      const { caller_name: name, caller_symbol_id: symbolId, file_path } = call;
      if (symbolId !== null && targetIds.has(symbolId)) continue;
      const caller: Caller = {
        node: `${file_path}\0${symbolId ?? name}`,
        name,
        file_path,
        symbolId,
        edge: call.creates
          ? "created_by"
          : isViaBase
            ? "called_via_base"
            : "called_by",
      };
      if (caller.edge !== "called_by" && callers.has(caller.node)) continue;
      callers.set(caller.node, caller);
    }
    return [...callers.values()].sort(
      (a, b) =>
        Number(a.edge === "called_via_base") -
          Number(b.edge === "called_via_base") ||
        a.name.localeCompare(b.name) ||
        a.file_path.localeCompare(b.file_path) ||
        (a.symbolId ?? 0) - (b.symbolId ?? 0),
    );
  };

  const seed: Caller = {
    node: "",
    name: targetName,
    file_path: "",
    symbolId: null,
    edge: "called_by",
  };
  const rows = breadthFirst(
    { nodes: [seed], visited: [] },
    opts,
    hop,
    nameInFile,
  );
  const byId = indexById(
    findDefinitions(
      db,
      rows.map((row) => row.name),
    ),
  );
  return rows.map((row) => {
    const node: WalkedNode = {
      depth: row.depth,
      direction: "up",
      edge: row.edge,
      kind: "symbol",
      name: row.name,
      file_path: row.file_path,
    };
    const definition = byId.get(row.symbolId);
    if (definition !== undefined) {
      node.line_start = definition.line_start;
      node.symbolId = definition.id;
    }
    return node;
  });
}

function definitionNode(definition: Definition): string {
  const { file_path, scope_local_id, parent_name } = definition;
  const { name, isStatic, isPrivate } = memberNameOf(definition);
  return [
    file_path,
    scope_local_id,
    parent_name ?? "",
    isStatic,
    isPrivate,
    name,
  ].join("\0");
}

function walkCallees(db: CodemapDatabase, opts: WalkOpts): WalkedNode[] {
  const { name: targetName, matched_in } = opts.target;
  const targetFiles = new Set(matched_in);
  const targets = (
    findDefinitions(db, [targetName]).get(targetName) ?? []
  ).filter((definition) => targetFiles.has(definition.file_path));

  const callsOf = (frontier: Callee[]): CallSite[] => {
    const byName = new Set<string>();
    const names = new Set<string>();
    const wanted = new Set<string>();
    /** For callers that have no symbol. */
    const wantedInFile = new Set<string>();
    for (const { name, definition, byName: nameOnly } of frontier) {
      if (nameOnly) {
        byName.add(name);
        names.add(name);
      }
      if (definition === undefined) continue;
      names.add(definition.name);
      wanted.add(definitionNode(definition));
      wantedInFile.add(nameInFile(definition));
    }
    const byId = indexById(findDefinitions(db, names));
    return findCallSites(db, "caller_name", names).filter((call) => {
      const caller = byId.get(call.caller_symbol_id);
      if (caller === undefined) {
        return (
          byName.has(call.caller_name) ||
          wantedInFile.has(
            nameInFile({ name: call.caller_name, file_path: call.file_path }),
          )
        );
      }
      return (
        (byName.has(call.caller_name) && !caller.is_member) ||
        wanted.has(definitionNode(caller))
      );
    });
  };

  const hop = (frontier: Callee[], depth: number): Callee[] => {
    const calls =
      depth === 0
        ? findCallSites(db, "caller_name", [targetName]).filter(
            (call) => targetFiles.size === 0 || targetFiles.has(call.file_path),
          )
        : callsOf(frontier);
    calls.sort(
      (a, b) =>
        a.callee_name.localeCompare(b.callee_name) ||
        a.file_path.localeCompare(b.file_path),
    );
    const definitions = findDefinitions(
      db,
      calls.map((call) => call.callee_name),
    );
    const byId = new Map<number, Definition>();
    for (const list of definitions.values()) {
      for (const definition of list) byId.set(definition.id, definition);
    }
    // A resolved alias or `ns.fn` names a symbol that the written name does not.
    const unknownIds = calls.flatMap(({ callee_symbol_id, callee_kind }) =>
      callee_symbol_id !== null &&
      isDefinition(callee_kind) &&
      !byId.has(callee_symbol_id)
        ? [callee_symbol_id]
        : [],
    );
    for (const definition of db
      .query<Definition>(
        `SELECT ${DEFINITION_SQL}
         FROM json_each(?) wanted
         CROSS JOIN symbols s ON s.id = wanted.value`,
      )
      .all(JSON.stringify(unknownIds))) {
      byId.set(definition.id, definition);
    }

    const callables = new Map<
      string,
      { count: number; byFile: Map<string, Definition[]> }
    >();
    for (const [name, list] of definitions) {
      const callable = list.filter((d) => isAnotherCallable(d.kind));
      callables.set(name, {
        count: callable.length,
        byFile: groupByFile(callable),
      });
    }

    return calls.map((call) => {
      const { callee_name: name, file_path, callee_symbol_id } = call;
      let definition: Definition | undefined;
      let byName = false;
      if (
        callee_symbol_id !== null &&
        (call.creates || isDefinition(call.callee_kind))
      ) {
        definition = byId.get(callee_symbol_id);
      } else if (call.callee_is_value || isLibraryCall(call)) {
        // Listed under a node of its own, so the walk ends here without
        // hiding the same name where another call can be followed.
        return {
          node: isLibraryCall(call)
            ? `library\0${name}`
            : `${file_path}\0${callee_symbol_id}`,
          name,
          file_path,
          byName: false,
          created: false,
        };
      } else {
        const named = callables.get(name);
        const local = named?.byFile.get(file_path);
        if (named?.count === 1) [[definition]] = [...named.byFile.values()];
        else if (local?.length === 1 && !isUnfollowedImport(call)) {
          definition = local[0];
        } else byName = true;
      }
      return {
        node: definition === undefined ? name : definitionNode(definition),
        name:
          definition !== undefined && isMemberKind(call.callee_kind)
            ? definition.name
            : name,
        file_path,
        definition,
        byName,
        created: call.creates === 1,
      };
    });
  };

  const seed = {
    node: "",
    name: targetName,
    file_path: "",
    byName: false,
    created: false,
  };
  const visited = [targetName, ...targets.map(definitionNode)];
  return breadthFirst<Callee>(
    { nodes: [seed], visited },
    opts,
    hop,
    nameInFile,
  ).map(({ depth, created, name, file_path, definition }) => ({
    depth,
    direction: "down",
    edge: created ? "creates" : "calls",
    kind: "symbol",
    name,
    file_path,
    // The file is the caller's, so the line of a definition elsewhere misleads.
    ...(definition?.file_path === file_path && {
      line_start: definition.line_start,
    }),
    symbolId: definition?.id,
  }));
}

function walkFileGraph(db: CodemapDatabase, opts: WalkOpts): ImpactNode[] {
  const seedFile = opts.target.matched_in[0] ?? opts.target.name;
  const table = opts.backend === "imports" ? "imports" : "dependencies";
  // imports uses (file_path, resolved_path); dependencies uses (from_path, to_path).
  const fromCol = opts.backend === "imports" ? "file_path" : "from_path";
  const toCol = opts.backend === "imports" ? "resolved_path" : "to_path";
  const joinFromCol = opts.direction === "up" ? toCol : fromCol;
  const joinToCol = opts.direction === "up" ? fromCol : toCol;
  const edge: ImpactNode["edge"] =
    opts.backend === "imports"
      ? opts.direction === "up"
        ? "imported_by"
        : "imports"
      : opts.direction === "up"
        ? "depended_on_by"
        : "depends_on";

  const filterNonNull =
    opts.backend === "imports" ? `WHERE c.${joinToCol} IS NOT NULL` : "";

  // CROSS JOIN keeps the frontier outermost, so each node is an index lookup.
  const hop = db.query<{ node: string }>(`
    SELECT DISTINCT c.${joinToCol} AS node
    FROM json_each(?) frontier
    CROSS JOIN ${table} c ON c.${joinFromCol} = frontier.value
    ${filterNonNull}
    ORDER BY c.${joinToCol}
  `);
  const rows = breadthFirst(
    { nodes: [{ node: seedFile }], visited: [seedFile] },
    opts,
    (frontier) => hop.all(JSON.stringify(frontier.map((file) => file.node))),
  );
  return rows.map((r) => ({
    depth: r.depth,
    direction: opts.direction,
    edge,
    kind: "file",
    file_path: r.node,
  }));
}

/** Prefix/exact filter — mirrors `findSymbolsByName` `inPath` semantics. */
function filterMatchedInByInPath(
  matchedIn: string[],
  inPath: string,
): string[] {
  if (looksLikeDirectory(inPath)) {
    const prefix = inPath.endsWith("/") ? inPath : `${inPath}/`;
    return matchedIn.filter((filePath) => filePath.startsWith(prefix));
  }
  return matchedIn.filter((filePath) => filePath === inPath);
}

function emptyImpactResult(opts: {
  target: ImpactTarget;
  direction: ImpactDirection;
  backends: Array<"dependencies" | "calls" | "imports">;
  depthRaw: number;
  depthLimit: number;
  limit: number;
  skipped: Array<{
    backend: "dependencies" | "calls" | "imports";
    reason: string;
  }>;
  skippedScope: { reason: string };
}): ImpactResult {
  const result: ImpactResult = {
    target: opts.target,
    direction: opts.direction,
    via: opts.backends,
    depth_limit: opts.depthRaw,
    matches: [],
    summary: {
      nodes: 0,
      max_depth_reached: 0,
      by_kind: {},
      terminated_by: "exhausted",
    },
    skipped_scope: opts.skippedScope,
  };
  if (opts.skipped.length > 0) result.skipped_backends = opts.skipped;
  return result;
}
