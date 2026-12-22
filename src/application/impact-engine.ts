import type { CodemapDatabase } from "../db";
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
    | "calls"
    | "depends_on"
    | "depended_on_by"
    | "imports"
    | "imported_by";
  kind: ImpactTargetKind;
  name?: string;
  file_path: string;
  line_start?: number;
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

export interface ImpactResult {
  target: ImpactTarget;
  direction: ImpactDirection;
  via: Array<"dependencies" | "calls" | "imports">;
  depth_limit: number;
  matches: ImpactNode[];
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
  return readSnapshot(db, () => answerImpact(db, opts));
}

function answerImpact(db: CodemapDatabase, opts: FindImpactOpts): ImpactResult {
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
  const directions: Array<"up" | "down"> =
    direction === "both" ? ["up", "down"] : [direction];

  const allNodes: ImpactNode[] = [];
  let maxDepth = 0;
  let depthCapped = false;

  const homonymOrScoped =
    target.kind === "symbol" &&
    target.matched_in.length > 0 &&
    (target.matched_in.length > 1 ||
      (opts.inPath !== undefined && opts.inPath.length > 0));

  for (const dir of directions) {
    for (const backend of backends) {
      if (backend === "calls" && homonymOrScoped) {
        for (const scopeFile of target.matched_in) {
          const rows = walk(db, {
            target,
            direction: dir,
            backend,
            depthLimit,
            rowCap: limit + 1,
            scopeFiles: [scopeFile],
          });
          for (const r of rows) {
            if (r.depth > maxDepth) maxDepth = r.depth;
            if (r.depth >= depthLimit) depthCapped = true;
            allNodes.push(r);
          }
        }
        continue;
      }

      const rows = walk(db, {
        target,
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

  // Dedup: same (kind, name, file_path, direction) collapsed to the
  // shallowest depth across backends. Edge label kept from the first hit
  // (deterministic per `walk()` ordering).
  const dedupedMap = new Map<string, ImpactNode>();
  for (const n of allNodes) {
    const key = `${n.direction}|${n.kind}|${n.name ?? ""}|${n.file_path}`;
    const existing = dedupedMap.get(key);
    if (!existing || n.depth < existing.depth) dedupedMap.set(key, n);
  }
  const deduped = [...dedupedMap.values()].sort(
    (a, b) =>
      a.depth - b.depth ||
      a.direction.localeCompare(b.direction) ||
      a.file_path.localeCompare(b.file_path) ||
      (a.name ?? "").localeCompare(b.name ?? ""),
  );

  // "limit" wins over "depth" (truncation is the more actionable signal);
  // "depth" is heuristic — we don't probe depth+1 to confirm more existed.
  const terminationBy: ImpactTermination =
    deduped.length > limit ? "limit" : depthCapped ? "depth" : "exhausted";
  const matches = deduped.slice(0, limit);

  const byKind: Record<string, number> = {};
  for (const n of matches) byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;

  const result: ImpactResult = {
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
  if (matches.length === 0) {
    const warning = graphEmptyWarning(readResolutionCoverage(db));
    if (warning !== null) result.warning = warning;
  }
  return result;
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
  direction: "up" | "down";
  backend: "dependencies" | "calls" | "imports";
  depthLimit: number;
  rowCap: number;
  /** When set, only the first hop from the seed uses call sites in these files. */
  scopeFiles?: string[] | undefined;
}

/**
 * One breadth-first walk per backend × direction, in depth then name order.
 */
function walk(db: CodemapDatabase, opts: WalkOpts): ImpactNode[] {
  if (opts.backend === "calls") return walkCalls(db, opts);
  return walkFileGraph(db, opts);
}

/**
 * Visit each node once, at its shortest depth, so the work grows with nodes
 * and edges and a cycle ends by itself. `neighbours` returns every node one
 * hop from the frontier (a JSON array of names), ordered by name. The walk
 * stops after the level that reaches `rowCap`, because deeper rows sort last.
 */
function breadthFirst<T extends { node: string }>(
  seed: string,
  opts: Pick<WalkOpts, "depthLimit" | "rowCap">,
  neighbours: (frontier: string, depth: number) => T[],
): Array<T & { depth: number }> {
  const visited = new Set([seed]);
  const rows: Array<T & { depth: number }> = [];
  let frontier = [seed];
  for (
    let depth = 0;
    depth < opts.depthLimit && frontier.length > 0 && rows.length < opts.rowCap;
    depth++
  ) {
    const next: string[] = [];
    for (const row of neighbours(JSON.stringify(frontier), depth)) {
      if (visited.has(row.node)) continue;
      visited.add(row.node);
      next.push(row.node);
      rows.push({ ...row, depth: depth + 1 });
    }
    frontier = next;
  }
  return rows.slice(0, opts.rowCap);
}

function walkCalls(db: CodemapDatabase, opts: WalkOpts): ImpactNode[] {
  const seedName = opts.target.name;
  // up: new caller_name where callee_name = current node
  // down: new callee_name where caller_name = current node
  const joinFromCol = opts.direction === "up" ? "callee_name" : "caller_name";
  const joinToCol = opts.direction === "up" ? "caller_name" : "callee_name";
  const edge: ImpactNode["edge"] =
    opts.direction === "up" ? "called_by" : "calls";

  // CROSS JOIN keeps the frontier outermost, so each node is an index lookup.
  const hopSql = (scopeClause: string) => `
    SELECT c.${joinToCol} AS node, MIN(c.file_path) AS file_path
    FROM json_each(?) frontier
    CROSS JOIN calls c ON c.${joinFromCol} = frontier.value
    WHERE (c.provenance IS NULL OR c.provenance = 'ast')
      ${scopeClause}
    GROUP BY c.${joinToCol}
    ORDER BY c.${joinToCol}
  `;
  const rows = breadthFirst(seedName, opts, (frontier, depth) => {
    const scopeFiles = depth === 0 ? (opts.scopeFiles ?? []) : [];
    const scopeClause =
      scopeFiles.length > 0
        ? `AND c.file_path IN (${scopeFiles.map(() => "?").join(", ")})`
        : "";
    return db
      .query<{ node: string; file_path: string | null }>(hopSql(scopeClause))
      .all(frontier, ...scopeFiles);
  });
  return rows.map((r) => {
    // Fall back to a symbol-table lookup so callers without a recorded
    // call-site file (cross-module callees that never appear as `caller`)
    // still get a `file_path` for navigation.
    const symFile = r.file_path ?? lookupSymbolFile(db, r.node);
    const node: ImpactNode = {
      depth: r.depth,
      direction: opts.direction,
      edge,
      kind: "symbol",
      name: r.node,
      // "" when the symbol isn't in the index (external / dynamic call).
      file_path: symFile ?? "",
    };
    return node;
  });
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
  const rows = breadthFirst(seedFile, opts, (frontier) => hop.all(frontier));
  return rows.map((r) => ({
    depth: r.depth,
    direction: opts.direction,
    edge,
    kind: "file",
    file_path: r.node,
  }));
}

function lookupSymbolFile(
  db: CodemapDatabase,
  name: string,
): string | undefined {
  const r = db
    .query(
      "SELECT file_path FROM symbols WHERE name = ? ORDER BY file_path ASC LIMIT 1",
    )
    .get(name) as { file_path: string } | null;
  return r?.file_path;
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
