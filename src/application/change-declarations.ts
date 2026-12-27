import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Node, Program } from "oxc-parser";

import type { CodemapDatabase } from "../db";
import type { ChangedFile } from "../git-changed";
import { oxcParser } from "../lazy-packages";
import { parseScript } from "../parse-script";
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
  name_in_owner: string;
  members: ReadDeclaration[];
}

export interface DeclarationChange {
  change: "added" | "changed" | "moved" | "removed";
  before?: Declaration;
  after?: Declaration;
  moved_from: string | null;
  renamed_from: string | null;
  signature_changed: boolean;
  methods?: DeclarationChange[];
}

export interface DeclarationChanges {
  changes: DeclarationChange[];
  only_comments: number;
}

export interface ComparedSide {
  db: CodemapDatabase;
  root: string;
  testFiles: ReadonlySet<string>;
}

export const readSide = (db: CodemapDatabase, root: string): ComparedSide => ({
  db,
  root,
  testFiles: new Set(
    db
      .query<{ path: string }>("SELECT path FROM test_files")
      .all()
      .map(({ path }) => path),
  ),
});

const SHARE_OF_SAME_LINES = 0.5;

const SAME_LINES_OF_RENAMED = 10;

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
              ) AS is_component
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
    name_in_owner: name,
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
  whole.most_complex ??= part.most_complex;
  whole.is_function ||= part.is_function;
}

type Span = [start: number, end: number];

interface ParsedSource {
  codeLines: string[];
  bodies: () => Bodies;
}

interface Bodies {
  code: string;
  functionBodies: Span[];
  classBodies: Span[];
  classNames: Span[];
  constructors: Span[];
}

interface Source {
  lines: string[];
  parsed: () => ParsedSource;
}

type ReadSource = (path: string) => Source;

function createSourceReader(root: string): ReadSource {
  const known = new Map<string, Source>();
  return (path) => {
    let source = known.get(path);
    if (source === undefined) {
      const text = readFileSync(join(root, path), "utf8").replaceAll(
        "\r\n",
        "\n",
      );
      let parsed: ParsedSource | undefined;
      source = {
        lines: text.split("\n"),
        parsed: () => (parsed ??= parseSource(path, text)),
      };
      known.set(path, source);
    }
    return source;
  };
}

function parseSource(path: string, text: string): ParsedSource {
  const result = parseScript(path, text);
  const { comments } = result;
  let bodies: Bodies | undefined;
  return {
    codeLines: replaceSpans(text, comments, "")
      .split("\n")
      .map((line) => line.trimEnd()),
    bodies: () =>
      (bodies ??= {
        code: replaceSpans(text, comments, " "),
        ...findBodies(result.program),
      }),
  };
}

function findBodies(program: Program): Omit<Bodies, "code"> {
  const functionBodies: Span[] = [];
  const classBodies: Span[] = [];
  const classNames: Span[] = [];
  const constructors: Span[] = [];
  const onFunction = ({ body }: { body: Node | null }): void => {
    if (body !== null) functionBodies.push([body.start, body.end]);
  };
  new (oxcParser().Visitor)({
    FunctionDeclaration: onFunction,
    FunctionExpression: onFunction,
    ArrowFunctionExpression: onFunction,
    ClassDeclaration: ({ id }) => {
      if (id !== null) classNames.push([id.start, id.end]);
    },
    ClassBody: ({ start, end }) => classBodies.push([start, end]),
    MethodDefinition: ({ kind, start, value }) => {
      if (kind !== "constructor") return;
      constructors.push([start, value.body?.start ?? value.end]);
    },
  }).visit(program);
  return { functionBodies, classBodies, classNames, constructors };
}

function replaceSpans(
  text: string,
  spans: readonly { start: number; end: number }[],
  filler: string,
): string {
  let result = "";
  let end = 0;
  for (const span of spans) {
    result += text.slice(end, span.start);
    result += text.slice(span.start, span.end).replace(/[^\n]/g, filler);
    end = span.end;
  }
  return result + text.slice(end);
}

function signatureOf(
  { kind, ranges }: ReadDeclaration,
  { lines, parsed }: Source,
): string {
  const { code, functionBodies, classBodies, classNames, constructors } =
    parsed().bodies();
  const offsetOf = (line: number): number =>
    lines.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0);
  return ranges
    .map(([first, last]) => {
      const start = offsetOf(first - 1);
      const end = offsetOf(last);
      const inside = (spans: readonly Span[]): Span[] =>
        spans.filter((span) => span[0] >= start && span[1] <= end);
      const isClass = kind === "class";
      const [body] = inside(isClass ? classBodies : functionBodies).sort(
        (a, b) => b[1] - b[0] - (a[1] - a[0]),
      );
      const [name] = isClass ? inside(classNames) : [];
      return [
        code.slice(start, name?.[0] ?? start) +
          code.slice(name?.[1] ?? start, body?.[0] ?? end),
        ...(isClass ? inside(constructors) : []).map((span) =>
          code.slice(...span),
        ),
      ].join(";");
    })
    .join(";")
    .replace(/\s+/g, "")
    .replace(/^export(?:default)?/, "")
    .replace(/,([)>\]}])/g, "$1");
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
  const isSameIn = (pick: (source: Source) => string[]): boolean =>
    isSame(
      linesOf(old, pick(readBase(old.file_path)), old.members),
      linesOf(current, pick(readNow(current.file_path)), current.members),
    );
  if (isSameIn(({ lines }) => lines)) return "same";
  return isSameIn(({ parsed }) => parsed().codeLines)
    ? "only comments"
    : "other code";
}

export function compareDeclarations(
  base: ComparedSide,
  now: ComparedSide,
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
        moved_from: old.file_path === current.file_path ? null : old.file_path,
        renamed_from:
          old.name_in_owner === current.name_in_owner ? null : old.name,
        signature_changed:
          (current.is_function ||
            current.kind === "class" ||
            current.kind === "component") &&
          signatureOf(old, readBase(old.file_path)) !==
            signatureOf(current, readNow(current.file_path)),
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
    const byName = ({ name_in_owner }: ReadDeclaration) => name_in_owner;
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

  const paired = new Set<ReadDeclaration>();
  const withoutPair = (
    declarations: readonly ReadDeclaration[],
  ): ReadDeclaration[] =>
    declarations.filter((declaration) => !paired.has(declaration));
  for (const rule of [SAME_NAME, OTHER_NAME]) {
    const pairs = findPairs(
      withoutPair(removed),
      withoutPair(added),
      rule,
      readBase,
      readNow,
    );
    for (const [old, current] of pairs) {
      paired.add(old).add(current);
      comparePair(old, current, true);
    }
  }
  changes.push(
    ...withoutPair(removed).map((old) => describeWhole("removed", old)),
    ...withoutPair(added).map((current) => describeWhole("added", current)),
  );
  return { changes, only_comments: onlyComments };
}

const describeWhole = (
  change: "added" | "removed",
  declaration: ReadDeclaration,
): DeclarationChange => ({
  change,
  [change === "added" ? "after" : "before"]: declaration,
  moved_from: null,
  renamed_from: null,
  signature_changed: false,
  ...(declaration.kind === "class" && {
    methods: declaration.members.map((member) => describeWhole(change, member)),
  }),
});

interface PairRule {
  keyOf: (declaration: ReadDeclaration) => string | undefined;
  sameLines: number;
}

const SAME_NAME: PairRule = {
  keyOf: ({ name, key }) => `${name}\0${key}`,
  sameLines: 0,
};

const OTHER_NAME: PairRule = {
  keyOf: ({ kind, members }) =>
    kind === "class" && members.length > 0 ? kind : undefined,
  sameLines: SAME_LINES_OF_RENAMED,
};

function findPairs(
  removed: readonly ReadDeclaration[],
  added: readonly ReadDeclaration[],
  { keyOf, sameLines }: PairRule,
  readBase: ReadSource,
  readNow: ReadSource,
): [ReadDeclaration, ReadDeclaration][] {
  const candidates = Map.groupBy(added, keyOf);
  candidates.delete(undefined);
  const contents = new Map<ReadDeclaration, Content>();
  const contentOf = (
    declaration: ReadDeclaration,
    read: ReadSource,
  ): Content => {
    let content = contents.get(declaration);
    if (content === undefined) {
      content = toContent(
        linesOf(declaration, read(declaration.file_path).lines),
      );
      contents.set(declaration, content);
    }
    return content;
  };
  const pairs = removed.flatMap((old) =>
    (candidates.get(keyOf(old)) ?? []).flatMap((current) => {
      const share = shareOfSameLines(
        contentOf(old, readBase),
        contentOf(current, readNow),
        sameLines,
      );
      return share === 0 ? [] : { old, current, share };
    }),
  );
  pairs.sort((a, b) => b.share - a.share);
  const used = new Set<ReadDeclaration>();
  const chosen: [ReadDeclaration, ReadDeclaration][] = [];
  for (const { old, current } of pairs) {
    if (used.has(old) || used.has(current)) continue;
    used.add(old).add(current);
    chosen.push([old, current]);
  }
  return chosen;
}

interface Content {
  lines: readonly string[];
  size: number;
  counts: Map<string, number>;
}

function toContent(lines: readonly string[]): Content {
  const counts = new Map<string, number>();
  const inside = lines
    .slice(FIRST_LINE_WITH_NAME)
    .map((line) => line.trim())
    .filter((line) => /\w/.test(line));
  for (const line of inside) counts.set(line, (counts.get(line) ?? 0) + 1);
  return { lines, size: inside.length, counts };
}

function shareOfSameLines(a: Content, b: Content, sameLines: number): number {
  if (a.size === 0 || b.size === 0) return isSame(a.lines, b.lines) ? 1 : 0;
  const larger = Math.max(a.size, b.size);
  const needed = Math.max(larger * SHARE_OF_SAME_LINES, sameLines);
  if (Math.min(a.size, b.size) < needed) return 0;
  let shared = b.size;
  for (const [line, count] of b.counts) {
    shared -= Math.max(0, count - (a.counts.get(line) ?? 0));
    if (shared < needed) return 0;
  }
  return shared / larger;
}
