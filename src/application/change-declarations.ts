import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CodemapDatabase } from "../db";
import type { ChangedFile } from "../git-changed";
import { oxcParser } from "../lazy-packages";
import { memberNameOf } from "./class-members";

export interface ComplexFunction {
  name: string;
  cognitive_complexity: number;
}

export interface Declaration {
  ids: number[];
  file_path: string;
  name: string;
  kind: string;
  line_start: number;
  lines: number;
  most_complex: ComplexFunction | null;
  is_exported: boolean;
  is_function: boolean;
  is_member: boolean;
  ranges: [start: number, end: number][];
}

interface ReadDeclaration extends Declaration {
  key: string;
  shape: string;
  members: ReadDeclaration[];
}

export interface DeclarationChange {
  change: "added" | "changed" | "moved" | "removed";
  before?: Declaration;
  after?: Declaration;
  moved_from: string | null;
  signature_changed: boolean;
}

export interface DeclarationChanges {
  changes: DeclarationChange[];
  only_comments: number;
}

interface Side {
  db: CodemapDatabase;
  root: string;
}

const MOVED_SHARE = 0.5;

const FIRST_LINE_WITH_NAME = 1;

const DECLARATION_SQL = `(
  s.scope_local_id = 0
    AND s.kind IN ('function', 'class', 'interface', 'type', 'enum', 'const', 'let', 'var', 'using', 'namespace')
    -- Not \`declare module "x"\`, which adds to another module.
    AND NOT (s.kind = 'namespace' AND s.name GLOB '*[^A-Za-z0-9_$.]*')
  OR s.kind IN ('method', 'getter', 'setter') AND s.name != 'constructor' AND EXISTS (
    SELECT 1 FROM symbols owner
    WHERE owner.file_path = s.file_path AND owner.kind = 'class'
      AND owner.class_scope_id = s.class_scope_id AND owner.scope_local_id = 0
  )
)`;

interface SymbolRecord {
  id: number;
  file_path: string;
  name: string;
  kind: string;
  signature: string;
  line_start: number;
  line_end: number;
  body_line_count: number | null;
  cognitive_complexity: number | null;
  is_declaration: number;
  is_exported: number;
  is_component: number;
  scope_local_id: number;
  class_scope_id: number | null;
  name_column_start: number;
  name_column_end: number;
  params: string | null;
}

function readDeclarations(
  db: CodemapDatabase,
  paths: readonly string[],
): Map<string, ReadDeclaration[]> {
  const rows = db
    .query<SymbolRecord>(
      `SELECT s.id, s.file_path, s.name, s.kind, s.signature, s.line_start, s.line_end,
              s.body_line_count, s.cognitive_complexity,
              ${DECLARATION_SQL} AS is_declaration, s.is_exported, s.scope_local_id, s.class_scope_id,
              s.name_column_start, s.name_column_end,
              EXISTS (
                SELECT 1 FROM components c
                WHERE c.file_path = s.file_path AND c.name = s.name
              ) AS is_component,
              (
                SELECT json_group_array(json_array(
                  p.position, p.name, p.type_text, p.default_text, p.is_rest, p.is_optional))
                FROM function_params p
                WHERE p.file_path = s.file_path AND p.owner_name = s.name
                  AND p.line_start BETWEEN s.line_start AND s.line_end
              ) AS params
       FROM json_each(?) wanted
       CROSS JOIN symbols s ON s.file_path = wanted.value
       WHERE s.cognitive_complexity IS NOT NULL OR ${DECLARATION_SQL}
       ORDER BY s.file_path, s.line_start, s.line_end DESC, s.id`,
    )
    .all(JSON.stringify(paths));

  const byFile = new Map<string, ReadDeclaration[]>();
  const known = new Map<string, ReadDeclaration>();
  const classes = new Map<string, ReadDeclaration>();
  for (const row of rows) {
    if (row.is_declaration === 0) {
      const topLevel = byFile.get(row.file_path)?.at(-1);
      const container = [topLevel?.members.at(-1), topLevel].find(
        (declaration) => declaration && isWithin(declaration, row),
      );
      if (container !== undefined) addFunction(container, row);
      continue;
    }
    const scope = `${row.file_path}\0${row.class_scope_id}`;
    const owner = row.scope_local_id === 0 ? undefined : classes.get(scope);
    const declaration = toDeclaration(row, owner);
    const place = `${row.file_path}\0${owner?.key}\0${declaration.key}`;
    const same = known.get(place);
    if (same !== undefined) {
      addOverload(same, declaration);
      continue;
    }
    known.set(place, declaration);
    if (row.kind === "class") classes.set(scope, declaration);
    if (owner !== undefined) owner.members.push(declaration);
    else {
      const inFile = byFile.get(row.file_path);
      if (inFile === undefined) byFile.set(row.file_path, [declaration]);
      else inFile.push(declaration);
    }
  }
  return byFile;
}

function toDeclaration(
  row: SymbolRecord,
  owner: ReadDeclaration | undefined,
): ReadDeclaration {
  const { isStatic, isPrivate } = memberNameOf(row);
  const isMember = owner !== undefined;
  const name = `${isMember && isPrivate ? "#" : ""}${row.name}`;
  const declaration: ReadDeclaration = {
    ids: [row.id],
    file_path: row.file_path,
    name: isMember ? `${owner.name}.${name}` : name,
    kind: row.is_component === 1 ? "component" : row.kind,
    line_start: row.line_start,
    lines: row.line_end - row.line_start + 1,
    most_complex: null,
    is_exported: row.is_exported === 1,
    is_function: row.body_line_count !== null,
    is_member: isMember,
    ranges: [[row.line_start, row.line_end]],
    key: `${row.kind}\0${isMember && isStatic}\0${name}`,
    shape: `${row.signature}\0${row.params}`,
    members: [],
  };
  addFunction(declaration, { ...row, name: declaration.name });
  return declaration;
}

const isWithin = (
  { ranges }: ReadDeclaration,
  { line_start, line_end }: SymbolRecord,
): boolean =>
  ranges.some(([start, end]) => line_start >= start && line_end <= end);

function addFunction(
  declaration: ReadDeclaration,
  { name, cognitive_complexity }: SymbolRecord,
): void {
  const known = declaration.most_complex?.cognitive_complexity ?? -1;
  if (cognitive_complexity !== null && cognitive_complexity > known) {
    declaration.most_complex = { name, cognitive_complexity };
  }
}

function addOverload(whole: ReadDeclaration, part: ReadDeclaration): void {
  whole.ids.push(...part.ids);
  whole.ranges.push(...part.ranges);
  whole.lines += part.lines;
  whole.shape += `\0${part.shape}`;
  whole.most_complex ??= part.most_complex;
  whole.is_function ||= part.is_function;
}

interface SourceLines {
  written: string[];
  withoutComments: () => string[];
}

type ReadSource = (path: string) => SourceLines;

function createSourceReader(root: string): ReadSource {
  const known = new Map<string, SourceLines>();
  return (path) => {
    let source = known.get(path);
    if (source === undefined) {
      const text = readFileSync(join(root, path), "utf8").replaceAll(
        "\r\n",
        "\n",
      );
      let code: string[] | undefined;
      source = {
        written: text.split("\n"),
        withoutComments: () => (code ??= linesWithoutComments(path, text)),
      };
      known.set(path, source);
    }
    return source;
  };
}

function linesWithoutComments(path: string, text: string): string[] {
  let code = "";
  let end = 0;
  for (const comment of oxcParser().parseSync(path, text).comments) {
    code += text.slice(end, comment.start);
    code += text.slice(comment.start, comment.end).replace(/[^\n]/g, "");
    end = comment.end;
  }
  code += text.slice(end);
  return code.split("\n").map((line) => line.trimEnd());
}

function linesOf(
  { ranges }: ReadDeclaration,
  lines: readonly string[],
  leftOut: readonly ReadDeclaration[] = [],
): string[] {
  const skipped = new Set<number>();
  for (const [first, last] of leftOut.flatMap((member) => member.ranges)) {
    for (let line = first; line <= last; line++) skipped.add(line);
  }
  return ranges.flatMap(([start, end]) =>
    lines
      .slice(start - 1, end)
      .filter(
        (line, index) => line.trim() !== "" && !skipped.has(start + index),
      ),
  );
}

const isSame = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((line, index) => line === b[index]);

function compareCode(
  old: ReadDeclaration,
  current: ReadDeclaration,
  readBase: ReadSource,
  readNow: ReadSource,
): "only comments" | "other code" | "same" {
  const isSameIn = (pick: (source: SourceLines) => string[]): boolean =>
    isSame(
      linesOf(old, pick(readBase(old.file_path)), old.members),
      linesOf(current, pick(readNow(current.file_path)), current.members),
    );
  if (isSameIn(({ written }) => written)) return "same";
  return isSameIn(({ withoutComments }) => withoutComments())
    ? "only comments"
    : "other code";
}

export function compareDeclarations(
  base: Side,
  now: Side,
  files: readonly ChangedFile[],
): DeclarationChanges {
  const readBase = createSourceReader(base.root);
  const readNow = createSourceReader(now.root);
  const inBase = readDeclarations(
    base.db,
    files.flatMap(({ before }) => before ?? []),
  );
  const inNow = readDeclarations(
    now.db,
    files.flatMap(({ after }) => after ?? []),
  );
  const changes: DeclarationChange[] = [];
  const removed: ReadDeclaration[] = [];
  const added: ReadDeclaration[] = [];
  let onlyComments = 0;

  const comparePair = (
    old: ReadDeclaration,
    current: ReadDeclaration,
    isMoved: boolean,
  ): void => {
    const difference = compareCode(old, current, readBase, readNow);
    if (isMoved || difference === "other code") {
      changes.push({
        change: difference === "other code" ? "changed" : "moved",
        before: old,
        after: current,
        moved_from: isMoved ? old.file_path : null,
        signature_changed: old.shape !== current.shape,
      });
    } else if (difference === "only comments") onlyComments++;
    compareLists(old.members, current.members);
  };

  const compareLists = (
    olds: readonly ReadDeclaration[],
    currents: readonly ReadDeclaration[],
  ): void => {
    const oldLeft = new Set(olds);
    let currentLeft = currents;
    const byKindAndName = ({ key }: ReadDeclaration) => key;
    const byName = ({ name }: ReadDeclaration) => name;
    for (const keyOf of [byKindAndName, byName]) {
      const byKey = new Map([...oldLeft].map((old) => [keyOf(old), old]));
      currentLeft = currentLeft.filter((current) => {
        const old = byKey.get(keyOf(current));
        if (old === undefined || !oldLeft.delete(old)) return true;
        comparePair(old, current, false);
        return false;
      });
    }
    removed.push(...oldLeft);
    added.push(...currentLeft);
  };

  for (const { before = "", after = "" } of files) {
    compareLists(inBase.get(before) ?? [], inNow.get(after) ?? []);
  }

  const moved = new Set<ReadDeclaration>();
  for (const [old, current] of findMoves(removed, added, readBase, readNow)) {
    moved.add(old).add(current);
    comparePair(old, current, true);
  }
  const one = { moved_from: null, signature_changed: false };
  for (const before of removed) {
    if (!moved.has(before)) changes.push({ change: "removed", before, ...one });
  }
  for (const after of added) {
    if (!moved.has(after)) changes.push({ change: "added", after, ...one });
  }
  return { changes, only_comments: onlyComments };
}

function findMoves(
  removed: readonly ReadDeclaration[],
  added: readonly ReadDeclaration[],
  readBase: ReadSource,
  readNow: ReadSource,
): [ReadDeclaration, ReadDeclaration][] {
  const sameName = ({ name, key }: ReadDeclaration) => `${name}\0${key}`;
  const candidates = Map.groupBy(added, sameName);
  const pairs = removed.flatMap((old) =>
    (candidates.get(sameName(old)) ?? []).map((current) => ({
      old,
      current,
      share: shareOfSameLines(
        linesOf(old, readBase(old.file_path).written),
        linesOf(current, readNow(current.file_path).written),
      ),
    })),
  );
  pairs.sort((a, b) => b.share - a.share);
  const used = new Set<ReadDeclaration>();
  const moves: [ReadDeclaration, ReadDeclaration][] = [];
  for (const { old, current, share } of pairs) {
    if (share < MOVED_SHARE || used.has(old) || used.has(current)) continue;
    used.add(old).add(current);
    moves.push([old, current]);
  }
  return moves;
}

function shareOfSameLines(a: readonly string[], b: readonly string[]): number {
  const [inA, inB] = [a, b].map((lines) =>
    lines
      .slice(FIRST_LINE_WITH_NAME)
      .map((line) => line.trim())
      .filter((line) => /\w/.test(line)),
  ) as [string[], string[]];
  if (inA.length === 0 || inB.length === 0) return isSame(a, b) ? 1 : 0;
  const counts = new Map<string, number>();
  for (const line of inA) counts.set(line, (counts.get(line) ?? 0) + 1);
  let shared = 0;
  for (const line of inB) {
    const left = counts.get(line) ?? 0;
    if (left === 0) continue;
    counts.set(line, left - 1);
    shared++;
  }
  return shared / Math.max(inA.length, inB.length);
}
