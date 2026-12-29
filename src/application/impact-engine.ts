import type { CodemapDatabase } from "../db";
import { createClassMembers, memberNameOf } from "./class-members";
import type { Member } from "./class-members";
import { groupOf } from "./impact-groups";
import {
  MAX_CLASSES_PER_BASE_MEMBER,
  placeOf,
  unfollowedWarning,
} from "./impact-notes";
import { splitMemberName, whyNoMember } from "./member-name";
import { createModuleObjectSearch } from "./module-object-uses";
import { findCertainCallsInObjects } from "./object-function-calls";
import type {
  OpenCalls,
  UnknownBareCalls,
  UseWithoutCall,
  WalkStep,
} from "./possible-calls";
import { readSnapshot } from "./read-snapshot";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { looksLikeDirectory } from "./show-engine";
import { findSubtypes } from "./subtypes";
import { propertyAmong } from "./target-kind";
import type { PropertyKind, PropertyTarget } from "./target-kind";

export type ImpactDirection = "up" | "down" | "both";

export type ImpactBackend = "dependencies" | "calls" | "imports" | "all";

export type ImpactTargetKind = "symbol" | "file";

export interface ImpactNode {
  depth: number;
  direction: "up" | "down";
  edge:
    | "called_by"
    | "called_by_name"
    | "called_via_base"
    | "calls"
    | "created_by"
    | "creates"
    | "depends_on"
    | "depended_on_by"
    | "extended_by"
    | "implemented_by"
    | "imports"
    | "imported_by"
    | "used_by";
  kind: ImpactTargetKind;
  name?: string;
  file_path: string;
  line_start?: number;
  via_base?: true;
  by_name?: true;
  not_followed?: true;
}

export interface CallsOfCaller {
  lines: readonly number[];
  first: CallSite;
  callee_ids: ReadonlySet<number | null>;
}

export interface WalkedNode extends ImpactNode {
  symbolId?: number | undefined;
  calls?: CallsOfCaller;
  use?: Pick<
    UseWithoutCall,
    "file_path" | "line_start" | "column_start" | "name"
  >;
}

export interface BaseMember {
  member: string;
  file_path: string;
  line_start: number;
}

export interface ImpactTarget {
  kind: ImpactTargetKind;
  name: string;
  member_of?: string;
  property_kind?: PropertyKind;
  is_private?: true;
  also_private_in?: string[];
  matched_in: string[];
}

export function labelOf({ name, member_of, is_private }: ImpactTarget): string {
  const written = is_private ? `#${name}` : name;
  return member_of === undefined ? written : `${member_of}.${written}`;
}

export type ImpactTermination =
  | "depth"
  | "limit"
  | "callers_may_be_missing"
  | "not_everything_checked"
  | "exhausted";

export interface ImpactSummary {
  nodes: number;
  uses_without_call?: number;
  uses?: number;
  uses_by_name?: number;
  max_depth_reached: number;
  by_kind: Record<string, number>;
  terminated_by: ImpactTermination;
}

export interface WalkedImpact {
  warning?: string;
  target: ImpactTarget;
  direction: ImpactDirection;
  via: Array<"dependencies" | "calls" | "imports">;
  depth_limit: number;
  matches: WalkedNode[];
  summary: ImpactSummary;
  skipped_backends?: Array<{
    backend: "dependencies" | "calls" | "imports";
    reason: string;
  }>;
  base_members?: BaseMember[];
}

const DEFAULT_DEPTH = 3;
const DEFAULT_LIMIT = 500;
const UNBOUNDED_DEPTH_SENTINEL = 1_000_000;

export class ImpactScopeError extends Error {}

export interface WalkOptions {
  target: string;
  direction?: ImpactDirection | undefined;
  via?: ImpactBackend | undefined;
  depth?: number | undefined;
  limit?: number | undefined;
  skipViaBase?: boolean | undefined;
  /** Only the definitions in these files. */
  files?: readonly string[] | undefined;
}

export function findWalkedImpact(
  db: CodemapDatabase,
  opts: WalkOptions,
): WalkedImpact {
  return readSnapshot(db, () => {
    const { result } = walkImpact(db, opts);
    const matches = result.matches.slice(0, opts.limit ?? DEFAULT_LIMIT);
    return { ...result, matches };
  });
}

export const compareCertainty = (
  a: Pick<ImpactNode, "via_base" | "by_name">,
  b: Pick<ImpactNode, "via_base" | "by_name">,
): number =>
  Number(a.by_name ?? false) - Number(b.by_name ?? false) ||
  Number(a.via_base ?? false) - Number(b.via_base ?? false);

export function walkImpact(
  db: CodemapDatabase,
  opts: WalkOptions,
): { result: WalkedImpact; callers: CallerWalk | undefined } {
  const direction: ImpactDirection = opts.direction ?? "both";
  const viaOpt: ImpactBackend = opts.via ?? "all";
  const depthRaw = opts.depth ?? DEFAULT_DEPTH;
  const depthLimit = depthRaw === 0 ? UNBOUNDED_DEPTH_SENTINEL : depthRaw;
  const limit = opts.limit ?? DEFAULT_LIMIT;

  const { target, namesakes, property } = findTarget(db, opts);
  const { backends, skipped } = resolveBackends(viaOpt, target.kind);
  const directions: Array<"up" | "down"> =
    direction === "both" ? ["up", "down"] : [direction];

  const allNodes: WalkedNode[] = [];
  let maxDepth = 0;
  let depthCapped = false;
  let callers: CallerWalk | undefined;

  for (const dir of directions) {
    for (const backend of backends) {
      const walkOpts: WalkOpts = {
        target,
        namesakes,
        property,
        scoped: opts.files !== undefined || target.member_of !== undefined,
        direction: dir,
        backend,
        depthLimit,
        rowCap: limit + 1,
        skipViaBase: opts.skipViaBase ?? false,
      };
      let rows: WalkedNode[];
      if (backend !== "calls") rows = walkFileGraph(db, walkOpts);
      else if (dir === "down") rows = walkCallees(db, walkOpts);
      else {
        callers = walkCallers(db, walkOpts);
        rows = [
          ...callers.nodes,
          ...findSubtypes(db, callers.fileOfTarget.keys(), depthLimit),
        ];
      }
      for (const r of rows) {
        if (r.depth > maxDepth) maxDepth = r.depth;
        if (r.depth >= depthLimit) depthCapped = true;
        allNodes.push(r);
      }
    }
  }

  allNodes.sort(
    (a, b) =>
      compareCertainty(a, b) ||
      a.depth - b.depth ||
      a.direction.localeCompare(b.direction) ||
      a.file_path.localeCompare(b.file_path) ||
      (a.name ?? "").localeCompare(b.name ?? "") ||
      (a.line_start ?? 0) - (b.line_start ?? 0),
  );
  const dedupedMap = new Map<string, WalkedNode>();
  for (const n of allNodes) {
    const key = `${groupOf(n) === "subtypes"}|${n.direction}|${n.kind}|${n.name ?? ""}|${n.file_path}|${n.line_start ?? ""}`;
    if (!dedupedMap.has(key)) dedupedMap.set(key, n);
  }
  const matches = [...dedupedMap.values()];

  const terminationBy: ImpactTermination =
    matches.length > limit ? "limit" : depthCapped ? "depth" : "exhausted";

  const byKind: Record<string, number> = {};
  for (const n of matches) byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;

  const result: WalkedImpact = {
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
  if (callers !== undefined && callers.baseMembers.length > 0) {
    result.base_members = callers.baseMembers;
  }
  const warnings = [
    unfollowedWarning(matches),
    matches.length === 0 ? graphEmptyWarning(readResolutionCoverage(db)) : null,
  ].filter((text) => text !== null);
  if (warnings.length > 0) result.warning = warnings.join(" ");
  return { result, callers };
}

type AskedTarget = Pick<WalkOptions, "target" | "files">;

function findTarget(
  db: CodemapDatabase,
  { target: asked, files }: AskedTarget,
): Pick<WalkOpts, "target" | "namesakes" | "property"> {
  const target = resolveTarget(db, asked);
  if (target.kind === "file") {
    return { target, namesakes: [], property: undefined };
  }
  if (files !== undefined) {
    const wanted = new Set(files);
    target.matched_in = target.matched_in.filter((file) => wanted.has(file));
  }
  const namesakes = findDefinitions(db, [target.name]).get(target.name) ?? [];
  const property = propertyAmong(
    namesakes.filter(isTargetIn(target)),
    splitMemberName(asked)?.asksPrivate ?? false,
  );
  if (property === undefined) return { target, namesakes, property };
  const covered = new Set(property.definitions.map((one) => one.file_path));
  const privateIn = new Set(
    property.privateNamesakes
      .map((one) => one.file_path)
      .filter((file) => !covered.has(file)),
  );
  return {
    target: {
      ...target,
      property_kind: property.kind,
      ...(property.isPrivate && { is_private: true }),
      matched_in: target.matched_in.filter((file) => !privateIn.has(file)),
      ...(privateIn.size > 0 && { also_private_in: [...privateIn] }),
    },
    namesakes,
    property,
  };
}

export const isProperty = (db: CodemapDatabase, asked: AskedTarget): boolean =>
  findTarget(db, asked).property !== undefined;

export function resolveTarget(db: CodemapDatabase, raw: string): ImpactTarget {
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
  const member = symFiles.length === 0 ? splitMemberName(raw) : undefined;
  if (member !== undefined) {
    const files = db
      .query<{ file_path: string }>(
        "SELECT DISTINCT file_path FROM symbols WHERE name = ? AND parent_name = ? ORDER BY file_path",
      )
      .all(member.name, member.holder);
    if (files.length > 0) {
      return {
        kind: "symbol",
        name: member.name,
        member_of: member.holder,
        matched_in: files.map(({ file_path }) => file_path),
      };
    }
  }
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
  namesakes: readonly Definition[];
  property: PropertyTarget<Definition> | undefined;
  scoped: boolean;
  direction: "up" | "down";
  backend: "dependencies" | "calls" | "imports";
  depthLimit: number;
  rowCap: number;
  skipViaBase: boolean;
}

function breadthFirst<T extends { node: string }>(
  seeds: { nodes: T[]; visited: Iterable<string> },
  opts: Pick<WalkOpts, "depthLimit" | "rowCap">,
  neighbours: (frontier: T[], depth: number) => T[],
  {
    matchOf = (row) => row.node,
    isEnd = () => false,
    alreadyListed = [],
  }: {
    matchOf?: (row: T) => string;
    isEnd?: (row: T) => boolean;
    alreadyListed?: ReadonlyArray<T & { depth: number }>;
  } = {},
): Array<T & { depth: number }> {
  const visited = new Set(seeds.visited);
  const matches = new Set(alreadyListed.map(matchOf));
  const listed = new Map(alreadyListed.map((row) => [row.node, row]));
  const lastStep = alreadyListed.reduce(
    (last, row) => Math.max(last, row.depth),
    0,
  );
  const rows = new Map<string, T & { depth: number }>();
  let frontier = seeds.nodes;
  for (
    let depth = 0;
    depth < opts.depthLimit &&
    (frontier.length > 0 || depth <= lastStep) &&
    (depth === 0 || matches.size < opts.rowCap);
    depth++
  ) {
    const next: T[] = [];
    for (const row of neighbours(frontier, depth)) {
      if (visited.has(row.node)) continue;
      const known = listed.get(row.node);
      if (isEnd(row)) {
        if (known !== undefined || rows.has(row.node)) continue;
      } else {
        const isListed = known !== undefined && !isEnd(known);
        if (isListed && known.depth <= depth + 1) continue;
        visited.add(row.node);
        next.push(row);
        if (isListed) continue;
      }
      rows.set(row.node, { ...row, depth: depth + 1 });
      matches.add(matchOf(row));
      if (depth > 0 && matches.size >= opts.rowCap) return [...rows.values()];
    }
    frontier = next;
  }
  return [...rows.values()];
}

const isTargetIn = ({
  member_of,
  matched_in,
}: ImpactTarget): ((definition: Definition) => boolean) => {
  const files = new Set(matched_in);
  return ({ file_path, parent_name }) =>
    files.has(file_path) &&
    (member_of === undefined || parent_name === member_of);
};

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
  scope_local_id: number;
  is_member: number;
  is_in_namespace: number;
  name_column_start: number;
  name_column_end: number;
  signature: string;
  object_path: string | null;
}

const IS_FROM_OBJECT_SQL = `(s.kind IN ('const', 'let', 'var') AND (
  -- The signature of a destructured name has no 'const'.
  s.signature NOT LIKE s.kind || ' %'
  OR EXISTS (
    SELECT 1 FROM "references" m
    WHERE m.name = s.name AND m.file_path = s.file_path AND m.kind = 'member'
      AND m.is_write = 0 AND (m.scope_local_id = s.scope_local_id
          AND m.line_start BETWEEN s.line_start AND s.line_end
        OR (m.scope_local_id, m.line_start) IN (
          SELECT w.scope_local_id, w.line_start
          FROM bindings b CROSS JOIN "references" w ON w.id = b.reference_id
          WHERE b.resolved_symbol_id = s.id AND w.is_write = 1)))))`;

const KIND_SQL = `CASE WHEN s.kind = 'param' AND s.class_scope_id IS NOT NULL
                THEN 'property' ELSE s.kind END`;

const DEFINITION_SQL = `s.id, s.file_path, s.name, s.parent_name, ${KIND_SQL} AS kind,
              s.line_start, s.line_end, s.scope_local_id,
              s.name_column_start, s.name_column_end, s.signature, s.object_path,
              s.kind IN ('method', 'getter', 'setter', 'property') AND EXISTS (
                SELECT 1 FROM scopes own
                WHERE own.file_path = s.file_path
                  AND own.local_id = s.scope_local_id AND own.kind = 'method'
              ) AS is_member,
              s.kind = 'function' AND s.scope_local_id != 0 AND EXISTS (
                SELECT 1 FROM scopes own
                WHERE own.file_path = s.file_path
                  AND own.local_id = s.scope_local_id AND own.kind = 'namespace'
              ) AS is_in_namespace`;

interface CallSite {
  id: number;
  file_path: string;
  line_start: number;
  column_start: number;
  caller_name: string;
  caller_symbol_id: number | null;
  callee_name: string;
  callee_symbol_id: number | null;
  callee_kind: string | null;
  callee_resolution_kind: string | null;
  receiver_symbol_id: number | null;
  creates: number;
  object_function_id?: number;
}

const LINKS_FROM_STRONGEST = [
  "called_by",
  "called_via_base",
  "same_name",
  "created_by",
] as const;

interface Caller {
  node: string;
  name: string;
  file_path: string;
  symbolId: number | null;
  link: (typeof LINKS_FROM_STRONGEST)[number];
  calls: Map<number, CallSite>;
  not_followed?: true;
}

interface Callee {
  node: string;
  name: string;
  file_path: string;
  definition?: Definition | undefined;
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

function findDefinitionsById(
  db: CodemapDatabase,
  ids: readonly number[],
): Definition[] {
  return db
    .query<Definition>(
      `SELECT ${DEFINITION_SQL}
       FROM json_each(?) wanted
       CROSS JOIN symbols s ON s.id = wanted.value`,
    )
    .all(JSON.stringify(ids));
}

function findIdsFromObject(
  db: CodemapDatabase,
  definitions: readonly Definition[],
): number[] {
  return db
    .query<{ id: number }>(
      `SELECT s.id FROM json_each(?) wanted
       CROSS JOIN symbols s ON s.id = wanted.value
       WHERE ${IS_FROM_OBJECT_SQL}`,
    )
    .all(JSON.stringify(definitions.map(({ id }) => id)))
    .map(({ id }) => id);
}

function remember<Key, Row>(
  find: (keys: readonly Key[]) => readonly Row[],
  keyOf: (row: Row) => Key,
): (keys: Iterable<Key>) => Map<Key, Row[]> {
  const known = new Map<Key, Row[]>();
  return (keys) => {
    const wanted = [...new Set(keys)];
    const missing = wanted.filter((key) => !known.has(key));
    for (const key of missing) known.set(key, []);
    if (missing.length > 0) {
      for (const row of find(missing)) known.get(keyOf(row))!.push(row);
    }
    return new Map(wanted.map((key) => [key, known.get(key)!]));
  };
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

/** A method is not one: a bare call never reaches it. */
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
 * A parameter or constant whose value nothing points to, so that going on by its
 * name would be a guess.
 */
const UNKNOWN_VALUE_SQL = `s.kind IN ('param', 'const', 'let', 'var')
  AND (s.kind = 'param'
    OR NOT ${IS_FROM_OBJECT_SQL}
    OR (SELECT COUNT(*) FROM symbols o WHERE o.name = s.name
          AND o.kind IN ('function', 'method', 'class')
          -- An abstract method has no body to go on from.
          AND NOT (o.kind = 'method' AND o.body_line_count IS NULL)) != 1)
  AND (s.kind = 'param' OR NOT EXISTS (
    SELECT 1 FROM symbols here
    WHERE here.file_path = s.file_path AND here.name = s.name
      AND here.kind IN ('function', 'class')))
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

function findCallSites(
  db: CodemapDatabase,
  column: "id" | "callee_name" | "callee_symbol_id" | "caller_name",
  values: Iterable<string | number>,
): CallSite[] {
  const wanted = [...values];
  if (wanted.length === 0) return [];
  return db
    .query<CallSite>(
      `SELECT c.id, c.file_path, c.line_start, c.column_start, c.caller_name, c.caller_symbol_id, c.callee_name,
              c.callee_symbol_id, c.callee_resolution_kind, c.receiver_symbol_id,
              COALESCE(c.provenance = 'creates', 0) AS creates,
              ${KIND_SQL} AS callee_kind
       FROM json_each(?) wanted
       CROSS JOIN calls c ON c.${column} = wanted.value
       LEFT JOIN symbols s ON s.id = c.callee_symbol_id`,
    )
    .all(JSON.stringify(wanted));
}

function createUnknownValueCheck(db: CodemapDatabase) {
  const createCheck = (condition: string) => {
    const find = db.query(
      `SELECT 1 FROM symbols s WHERE s.id = ? AND ${condition}`,
    );
    const known = new Map<number, boolean>();
    return ({ callee_symbol_id: id, callee_kind }: CallSite): boolean => {
      if (id === null || isDefinition(callee_kind)) return false;
      let holds = known.get(id);
      if (holds === undefined) {
        holds = find.get(id) != null;
        known.set(id, holds);
      }
      return holds;
    };
  };
  return {
    isUnknownValue: createCheck(UNKNOWN_VALUE_SQL),
    isFromObject: createCheck(IS_FROM_OBJECT_SQL),
  };
}

function isAnotherCallable(kind: string | null): boolean {
  return kind === "function" || kind === "class";
}

function isDefinition(kind: string | null): boolean {
  return isAnotherCallable(kind) || isMemberKind(kind);
}

function isMemberKind(kind: string | null): boolean {
  return (
    kind === "method" ||
    kind === "getter" ||
    kind === "setter" ||
    kind === "property"
  );
}

function isUnfollowedImport(call: CallSite): boolean {
  const kind = call.callee_resolution_kind;
  return (
    call.callee_symbol_id === null &&
    (kind === "imported" || kind === "re-exported")
  );
}

function isLibraryCall(call: CallSite): boolean {
  return call.callee_resolution_kind === "library";
}

const isCallOfUnknownValue = (call: CallSite): boolean =>
  call.callee_kind === null
    ? call.callee_resolution_kind === "unresolved"
    : !isDefinition(call.callee_kind) && !isLibraryCall(call);

/** A bare name rarely means a member, so members count only among themselves. */
function isShared(definitions: readonly Definition[]): boolean {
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

type BaseMembers = Map<
  number,
  { member: Member; typesOfObject: ReadonlySet<number> }
>;

interface CallerStep {
  ids: Set<number>;
  members: readonly Definition[];
  names: Set<string>;
  anywhere: Set<string>;
  inFile: Set<string>;
  importable: Set<string>;
  isOnlyAName: boolean;
}

export interface CallerWalk extends OpenCalls {
  nodes: WalkedNode[];
  fileOfTarget: ReadonlyMap<number, string>;
  isRecursive: boolean;
  baseMembers: BaseMember[];
  hasSkippedBases: boolean;
  idsFromObject: ReadonlySet<number>;
}

const lastOfEachNode = <Row extends { node: string }>(
  rows: readonly Row[],
): Row[] => [...new Map(rows.map((row) => [row.node, row])).values()];

const callerNode = ({
  file_path,
  caller_symbol_id,
  caller_name,
}: Pick<CallSite, "file_path" | "caller_name" | "caller_symbol_id">): string =>
  `${file_path}\0${caller_symbol_id ?? caller_name}`;

function stepsOf(
  definitions: readonly Definition[],
  {
    mayReplaceOthers,
    targetIds,
  }: Record<"mayReplaceOthers" | "targetIds", ReadonlySet<number>>,
): WalkStep[] {
  const steps = new Map<string, WalkStep>();
  for (const definition of definitions) {
    const { id, name, kind, parent_name, file_path } = definition;
    const holder = isMemberKind(kind) ? (parent_name ?? "") : undefined;
    const key = `${holder}\0${name}\0${file_path}`;
    const known = steps.get(key);
    if (known === undefined) {
      const may_replace_others = mayReplaceOthers.has(id);
      steps.set(key, {
        ids: [id],
        is_target: targetIds.has(id),
        name,
        holder,
        file_path,
        is_in_namespace: definition.is_in_namespace === 1,
        may_replace_others,
      });
      continue;
    }
    known.ids.push(id);
    known.may_replace_others ||= mayReplaceOthers.has(id);
    known.is_target ||= targetIds.has(id);
  }
  return [...steps.values()];
}

function findUsedCreators(
  db: CodemapDatabase,
  creators: readonly Definition[],
): OpenCalls["creators"] {
  const isUsed = db.query(
    `SELECT 1 FROM symbols s WHERE s.id = ? AND (
       EXISTS (SELECT 1 FROM bindings WHERE resolved_symbol_id = s.id)
       OR EXISTS (SELECT 1 FROM calls
                  WHERE callee_symbol_id = s.id AND provenance = 'ast'))`,
  );
  return creators
    .filter(({ id, kind }) => isMemberKind(kind) || isUsed.get(id) != null)
    .map(({ name, file_path, line_start }) => ({
      name,
      file_path,
      line_start,
    }));
}

function createBaseCalls(db: CodemapDatabase) {
  const { replacedBy, hasMoreVersionsOutsideTests, calledVersionsBelow } =
    createClassMembers(db);
  const callsOf = remember(
    (ids: readonly number[]) => findCallSites(db, "callee_symbol_id", ids),
    (call) => call.callee_symbol_id!,
  );
  const widespread = new Map<number, boolean>();
  const mayReplaceOthers = new Set<number>();
  const namedBaseMembers = new Set<number>();
  return {
    mayReplaceOthers,
    namedBaseMembers,
    addBases(bases: BaseMembers, members: readonly Definition[]): BaseMembers {
      for (const { file_path, id, kind } of members) {
        if (!isMemberKind(kind)) continue;
        const replaced = replacedBy(file_path, id);
        if (replaced.mayReplaceOthers) mayReplaceOthers.add(id);
        for (const member of replaced.members) {
          namedBaseMembers.add(member.id);
          const known = bases.get(member.id)?.typesOfObject ?? [];
          bases.set(member.id, {
            member,
            typesOfObject: new Set([...known, ...replaced.typesOfObject]),
          });
        }
      }
      return bases;
    },
    callsThrough: (bases: BaseMembers): CallSite[] =>
      [...callsOf(bases.keys())].flatMap(([id, calls]) =>
        calls.filter(
          ({ callee_name, receiver_symbol_id: type }) =>
            !callee_name.startsWith("super.") &&
            (type === null || bases.get(id)!.typesOfObject.has(type)),
        ),
      ),
    isWidespread({ callee_symbol_id }: CallSite): boolean {
      const id = callee_symbol_id!;
      let known = widespread.get(id);
      if (known === undefined) {
        known = hasMoreVersionsOutsideTests(id, MAX_CLASSES_PER_BASE_MEMBER);
        widespread.set(id, known);
      }
      return known;
    },
    findOwnVersions(
      targets: readonly Definition[],
      isCaller: OpenCalls["isCaller"],
    ): OpenCalls["ownVersions"] {
      const ofEachSignature = targets
        .filter(({ kind }) => isMemberKind(kind))
        .flatMap(({ file_path, id }) => calledVersionsBelow(file_path, id));
      const versions = [
        ...new Map(ofEachSignature.map((found) => [found.id, found])).values(),
      ].filter(
        ({ id, name, file_path }) =>
          !isCaller({ file_path, caller_name: name, caller_symbol_id: id }),
      );
      const callsOfVersions = callsOf(versions.map(({ id }) => id));
      return versions.flatMap(
        ({ id, name, parent_name, file_path, line_start }) => {
          const calls = callsOfVersions
            .get(id)!
            .filter((call) => !call.creates)
            .sort(
              (a, b) =>
                a.file_path.localeCompare(b.file_path) ||
                a.line_start - b.line_start,
            );
          const [first] = calls;
          return first === undefined
            ? []
            : {
                name: `${parent_name}.${name}`,
                file_path,
                line_start,
                calls: calls.length,
                first_call: placeOf(first),
              };
        },
      );
    },
  };
}

function createCallerSearch(db: CodemapDatabase, opts: WalkOpts) {
  const { namesakes, property } = opts;
  const { name: targetName, matched_in } = opts.target;
  const targetFiles = new Set(matched_in);
  const inTargetFiles =
    property?.definitions ?? namesakes.filter(isTargetIn(opts.target));
  const required = new Set(
    findCallSites(db, "callee_name", [targetName])
      .filter(isLibraryCall)
      .map((call) => call.callee_symbol_id),
  );
  const isOwn = ({ id, kind }: Definition): boolean =>
    kind !== "param" && !required.has(id);
  const own = inTargetFiles.filter(isOwn);
  const targets = own.length > 0 ? own : inTargetFiles;
  const targetIds = new Set(targets.map((definition) => definition.id));
  const fromObject = targets.length > 1 ? findIdsFromObject(db, targets) : [];
  const idsFromObject = new Set(
    fromObject.length === targets.length ? [] : fromObject,
  );
  const otherVariables = new Set(
    targets.some(({ kind }) => isDefinition(kind))
      ? targets
          .filter(
            ({ id, kind, scope_local_id }) =>
              !isDefinition(kind) &&
              scope_local_id !== 0 &&
              !idsFromObject.has(id),
          )
          .map(({ id }) => id)
      : [],
  );
  const isDefined = namesakes.some(isOwn);
  const { isUnknownValue, isFromObject } = createUnknownValueCheck(db);
  const unknownBareCalls: UnknownBareCalls = new Map();
  const targetCalls = new Set<number>();
  const callsNamed = remember(
    (names: readonly string[]) => findCallSites(db, "callee_name", names),
    (call) => call.callee_name,
  );
  const definitionsNamed = remember(
    (names: readonly string[]) =>
      [...findDefinitions(db, names).values()].flat(),
    (definition) => definition.name,
  );
  const targetStep: CallerStep = {
    ids: targetIds,
    members: targets,
    names: new Set(property === undefined ? [targetName] : []),
    anywhere: new Set(),
    inFile: new Set(),
    importable: new Set([targetName]),
    isOnlyAName: targets.length === 0,
  };
  if (!opts.scoped || !isShared(namesakes)) {
    targetStep.anywhere.add(targetName);
  } else {
    for (const file of targetFiles) {
      targetStep.inFile.add(`${targetName}\0${file}`);
    }
  }
  const callsOfObjectFunctions = new Set<number>();
  const findModuleObjectUses = createModuleObjectSearch(db);
  const callsInObjects = remember(
    (ids: readonly number[]) => {
      const found = new Map(
        findCertainCallsInObjects(db, ids, findModuleObjectUses).map((call) => [
          call.call_id,
          call.function_id,
        ]),
      );
      for (const id of found.keys()) callsOfObjectFunctions.add(id);
      return findCallSites(db, "id", found.keys()).flatMap((call) => {
        const object_function_id = found.get(call.id);
        return object_function_id === undefined
          ? []
          : { ...call, object_function_id };
      });
    },
    (call) => call.object_function_id,
  );
  const stepFrom = (frontier: Caller[]): CallerStep => {
    const ids = new Set<number>();
    const members: Definition[] = [];
    const anywhere = new Set<string>();
    const inFile = new Set<string>();
    const names = new Set<string>();
    const importable = new Set<string>();
    const definitions = definitionsNamed(frontier.map((caller) => caller.name));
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
    return {
      ids,
      members,
      anywhere,
      inFile,
      names,
      importable,
      isOnlyAName: false,
    };
  };

  const callersOf = (
    {
      ids,
      members,
      anywhere,
      inFile,
      names,
      importable,
      isOnlyAName,
    }: CallerStep,
    bases: BaseMembers,
    callsOfBases: readonly CallSite[] = [],
  ): Caller[] => {
    const inObjects = members.filter(({ object_path }) => object_path !== null);
    const calls = [
      ...[...callsNamed(names).values()].flat(),
      ...findCallSites(db, "callee_symbol_id", ids),
      ...callsOfBases,
      ...[...callsInObjects(inObjects.map(({ id }) => id)).values()].flat(),
    ];
    const callers = new Map<string, Caller>();
    for (const call of calls) {
      const id = call.callee_symbol_id;
      const isResolved =
        call.object_function_id !== undefined || (id !== null && ids.has(id));
      const isSameName = id !== null && idsFromObject.has(id);
      const isViaBase = id !== null && !isResolved && bases.has(id);
      const isCalled =
        isResolved ||
        isViaBase ||
        (!call.creates &&
          !(isDefined && isLibraryCall(call)) &&
          !isAnotherCallable(call.callee_kind) &&
          (anywhere.has(call.callee_name) ||
            inFile.has(`${call.callee_name}\0${call.file_path}`) ||
            (isUnfollowedImport(call) && importable.has(call.callee_name))) &&
          !isUnknownValue(call));
      if (!isCalled) {
        if (isCallOfUnknownValue(call)) {
          unknownBareCalls.set(call.id, {
            name: call.callee_name,
            isFromObject: call.callee_kind !== "param" && isFromObject(call),
          });
        }
        continue;
      }
      const { caller_name: name, caller_symbol_id: symbolId, file_path } = call;
      if (symbolId !== null && targetIds.has(symbolId)) {
        if (ids === targetIds) targetCalls.add(call.id);
        continue;
      }
      const caller: Caller = {
        node: callerNode(call),
        name,
        file_path,
        symbolId,
        calls: new Map([[call.id, call]]),
        link: call.creates
          ? "created_by"
          : isViaBase
            ? "called_via_base"
            : isOnlyAName || (isResolved && !isSameName)
              ? "called_by"
              : "same_name",
      };
      const known = callers.get(caller.node);
      if (known !== undefined) {
        const isWeaker =
          LINKS_FROM_STRONGEST.indexOf(known.link) -
          LINKS_FROM_STRONGEST.indexOf(caller.link);
        if (isWeaker === 0) known.calls.set(call.id, call);
        if (isWeaker <= 0) continue;
      }
      callers.set(caller.node, caller);
    }
    return [...callers.values()].sort(
      (a, b) =>
        Number(a.link === "called_via_base") -
          Number(b.link === "called_via_base") ||
        a.name.localeCompare(b.name) ||
        a.file_path.localeCompare(b.file_path) ||
        (a.symbolId ?? 0) - (b.symbolId ?? 0),
    );
  };

  return {
    targets,
    targetIds,
    idsFromObject,
    otherVariables,
    targetStep,
    stepFrom,
    callersOf,
    unknownBareCalls,
    callsOfObjectFunctions,
    findModuleObjectUses,
    targetCalls,
  };
}

function walkCallers(db: CodemapDatabase, opts: WalkOpts): CallerWalk {
  const { targets, targetIds, targetStep, stepFrom, callersOf, ...search } =
    createCallerSearch(db, opts);
  const {
    addBases,
    callsThrough,
    findOwnVersions,
    isWidespread,
    mayReplaceOthers,
    namedBaseMembers,
  } = createBaseCalls(db);
  const seed: Caller = {
    node: "",
    name: opts.target.name,
    file_path: "",
    symbolId: null,
    calls: new Map(),
    link: "called_by",
  };
  const walkOptions = {
    matchOf: nameInFile,
    isEnd: ({ link, not_followed }: Caller) =>
      link === "created_by" || not_followed === true,
  };
  const setAsideSameNames = (callers: Caller[], aside: Caller[][]) => {
    const { same = [], linked = [] } = Object.groupBy(callers, ({ link }) =>
      link === "same_name" ? "same" : "linked",
    );
    aside.push(same);
    return linked;
  };
  const targetBases = addBases(new Map(), targets);
  const basesAt = [targetBases];
  const sameNameAt: Caller[][] = [];
  const certain = breadthFirst(
    { nodes: [seed], visited: [] },
    opts,
    (frontier, depth) => {
      const step = depth === 0 ? targetStep : stepFrom(frontier);
      const bases =
        depth === 0 ? targetBases : addBases(new Map(), step.members);
      basesAt[depth] = bases;
      return setAsideSameNames(
        callersOf(step, bases).filter(({ link }) => link !== "called_via_base"),
        sameNameAt,
      );
    },
    walkOptions,
  );
  const callersAndBaseCallers = (
    frontier: Caller[],
    depth: number,
    basesBefore: BaseMembers = new Map(),
  ): Caller[] => {
    const step = stepFrom(frontier);
    const bases = addBases(basesBefore, step.members);
    const calls = callsThrough(bases);
    const followed = new Set(
      calls.filter((call) => !isWidespread(call)).map(callerNode),
    );
    const isLastStep = depth + 1 === opts.depthLimit;
    return callersOf(step, bases, calls).map((caller) => {
      const { link, node, symbolId } = caller;
      const isEnd =
        link === "called_via_base" && !followed.has(node) && !isLastStep;
      return isEnd && symbolId !== null
        ? { ...caller, not_followed: true }
        : caller;
    });
  };
  const sameNameBehindBaseAt: Caller[][] = [];
  const viaBase = breadthFirst<Caller>(
    { nodes: [], visited: [] },
    opts,
    (frontier, depth) =>
      setAsideSameNames(
        callersAndBaseCallers(frontier, depth, basesAt[depth]),
        sameNameBehindBaseAt,
      ),
    { ...walkOptions, alreadyListed: certain },
  );
  const linked = lastOfEachNode([
    ...certain,
    ...(opts.skipViaBase ? [] : viaBase),
  ]);
  const byName = breadthFirst<Caller>(
    { nodes: [], visited: [] },
    opts,
    (frontier, depth) => {
      const callers = callersAndBaseCallers(frontier, depth);
      return [
        ...(sameNameAt[depth] ?? []),
        ...(opts.skipViaBase
          ? callers.filter(({ link }) => link !== "called_via_base")
          : [...(sameNameBehindBaseAt[depth] ?? []), ...callers]),
      ];
    },
    { ...walkOptions, alreadyListed: linked },
  );
  const isViaBase = new Set<Caller>(viaBase);
  const isByName = new Set<Caller>(byName);
  const rows = lastOfEachNode([...linked, ...byName]);
  const definitions = findDefinitionsById(
    db,
    rows.flatMap(({ symbolId }) => symbolId ?? []),
  );
  const byId = new Map<number | null, Definition>(
    definitions.map((definition) => [definition.id, definition]),
  );
  const splitByField = createFieldSplit(db);
  let isRecursive = search.targetCalls.size > 0;
  const nodes = rows.flatMap((row) => {
    const definition = byId.get(row.symbolId);
    const calls = [...row.calls.values()];
    const node: WalkedNode = {
      depth: row.depth,
      direction: "up",
      edge: row.link === "same_name" ? "called_by_name" : row.link,
      kind: "symbol",
      name: row.name,
      file_path: row.file_path,
      ...(isViaBase.has(row) && { via_base: true }),
      ...(isByName.has(row) && { by_name: true }),
      ...(row.not_followed && { not_followed: true }),
    };
    if (definition === undefined) {
      return { ...node, calls: describeCalls(calls) };
    }
    const parts =
      definition.kind === "class" && row.link !== "created_by"
        ? splitByField(definition, calls)
        : [{ place: definition, calls }];
    return parts
      .filter(({ place }) => {
        const isTarget = targetIds.has(place.id);
        isRecursive ||= isTarget && row.depth === 1;
        return !isTarget;
      })
      .map(({ place, calls: ownCalls }) => ({
        ...node,
        name: place.name,
        line_start: place.line_start,
        symbolId: place.id,
        calls: describeCalls(ownCalls),
      }));
  });

  const callers = rows.filter(({ link }) => link !== "created_by");
  const callerNodes = new Set(callers.map(({ node }) => node));
  const isCaller: OpenCalls["isCaller"] = (call) =>
    callerNodes.has(callerNode(call)) ||
    (call.caller_symbol_id !== null && targetIds.has(call.caller_symbol_id));
  return {
    nodes,
    baseMembers: [...targetBases.values()].map(({ member }) => ({
      member: `${member.parent_name}.${member.name}`,
      file_path: member.file_path,
      line_start: member.line_start,
    })),
    hasSkippedBases: opts.skipViaBase && viaBase.length > 0,
    steps: stepsOf(
      [
        ...(opts.property === undefined ? targets : []),
        ...callers.flatMap(({ symbolId, depth, not_followed }) => {
          const definition = byId.get(symbolId);
          return definition !== undefined &&
            depth < opts.depthLimit &&
            !not_followed
            ? [definition]
            : [];
        }),
      ],
      { mayReplaceOthers, targetIds },
    ),
    fileOfTarget: new Map(targets.map(({ id, file_path }) => [id, file_path])),
    isRecursive,
    namedBaseMembers,
    idsFromObject: search.idsFromObject,
    otherVariables: search.otherVariables,
    unknownBareCalls: search.unknownBareCalls,
    callsOfObjectFunctions: search.callsOfObjectFunctions,
    findModuleObjectUses: search.findModuleObjectUses,
    isCaller,
    ownVersions: findOwnVersions(targets, isCaller),
    creators: findUsedCreators(
      db,
      rows.flatMap(({ link, symbolId }) =>
        link === "created_by" ? (byId.get(symbolId) ?? []) : [],
      ),
    ),
  };
}

type Place = Pick<Definition, "id" | "name" | "line_start">;

function createFieldSplit(db: CodemapDatabase) {
  const fieldsOf = db.query<Place & { line_end: number }>(
    `SELECT id, name, line_start, line_end FROM symbols
     WHERE file_path = ? AND parent_name = ? AND kind = 'property'
     ORDER BY line_start`,
  );
  return (
    { id, name, file_path, line_start }: Definition,
    calls: readonly CallSite[],
  ): { place: Place; calls: CallSite[] }[] => {
    const fields = fieldsOf.all(file_path, name);
    const itself: Place = { id, name, line_start };
    const byPlace = Map.groupBy(
      calls,
      (call) =>
        fields.findLast(
          (field) =>
            field.line_start <= call.line_start &&
            call.line_start <= field.line_end,
        ) ?? itself,
    );
    return [...byPlace].map(([place, inside]) => ({ place, calls: inside }));
  };
}

function describeCalls(calls: readonly CallSite[]): CallsOfCaller {
  const inOrder = calls.toSorted(
    (a, b) => a.line_start - b.line_start || a.column_start - b.column_start,
  );
  return {
    lines: inOrder.map(({ line_start }) => line_start),
    first: inOrder[0]!,
    callee_ids: new Set(
      calls.flatMap(({ callee_symbol_id, object_function_id }) =>
        object_function_id === undefined
          ? callee_symbol_id
          : [callee_symbol_id, object_function_id],
      ),
    ),
  };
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
  const targets =
    opts.property?.definitions ??
    opts.namesakes.filter(isTargetIn(opts.target));
  const targetIds = new Set(targets.map(({ id }) => id));

  const { isUnknownValue } = createUnknownValueCheck(db);
  const callsOf = (frontier: Callee[]): CallSite[] => {
    const byName = new Set<string>();
    const names = new Set<string>();
    const wanted = new Set<string>();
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
            (call) =>
              (targetFiles.size === 0 || targetFiles.has(call.file_path)) &&
              (opts.target.member_of === undefined ||
                call.caller_symbol_id === null ||
                targetIds.has(call.caller_symbol_id)),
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
    for (const definition of findDefinitionsById(db, unknownIds)) {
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
      } else if (isLibraryCall(call) || isUnknownValue(call)) {
        // Listed under a node of its own, so the walk ends here without hiding the same name where another call can be followed.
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
    name: opts.target.name,
    file_path: "",
    byName: false,
    created: false,
  };
  const visited = [targetName, ...targets.map(definitionNode)];
  return breadthFirst<Callee>({ nodes: [seed], visited }, opts, hop, {
    matchOf: nameInFile,
    isEnd: ({ created }) => created,
  }).map(({ depth, created, name, file_path, definition }) => ({
    depth,
    direction: "down",
    edge: created ? "creates" : "calls",
    kind: "symbol",
    name,
    file_path,
    ...(definition?.file_path === file_path && {
      line_start: definition.line_start,
    }),
    symbolId: definition?.id,
  }));
}

function walkFileGraph(db: CodemapDatabase, opts: WalkOpts): ImpactNode[] {
  const seedFile = opts.target.matched_in[0] ?? opts.target.name;
  const table = opts.backend === "imports" ? "imports" : "dependencies";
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

const MAX_NAMED_FILES = 10;

export function notDefined(
  db: CodemapDatabase,
  ...names: string[]
): ImpactScopeError {
  const noMember = names.flatMap((name) => whyNoMember(db, name) ?? []);
  const others = names.filter((name) => whyNoMember(db, name) === undefined);
  return new ImpactScopeError(
    [
      ...noMember,
      ...(others.length === 0
        ? []
        : [
            `No indexed file defines ${others.map((name) => `"${name}"`).join(" or ")}.`,
          ]),
    ].join(" "),
  );
}

export function definingFiles(
  db: CodemapDatabase,
  rawTarget: string,
  inPath: string,
): string[] | undefined {
  const target = resolveTarget(db, rawTarget);
  if (target.kind === "file") return undefined;
  const { matched_in } = target;
  const name = labelOf(target);
  if (matched_in.length === 0) throw notDefined(db, name);
  const prefix = inPath.endsWith("/") ? inPath : `${inPath}/`;
  const inScope = matched_in.filter((file) =>
    looksLikeDirectory(inPath) ? file.startsWith(prefix) : file === inPath,
  );
  if (inScope.length > 0) return inScope;

  const withFileName = matched_in.filter((file) => file.endsWith(`/${inPath}`));
  if (withFileName.length === 1) return withFileName;
  throw new ImpactScopeError(
    withFileName.length === 0
      ? `No file "${inPath}" defines "${name}". Use the path of a file that does: ${listFiles(matched_in)}.`
      : `${withFileName.length} files called "${inPath}" define "${name}". Use the path of the one you mean: ${listFiles(withFileName)}.`,
  );
}

function listFiles(files: readonly string[]): string {
  const more = files.length - MAX_NAMED_FILES;
  return `${files.slice(0, MAX_NAMED_FILES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
