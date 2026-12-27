import { extname, join } from "node:path";

import { getAdapterForExtension } from "../adapters/builtin";
import type { CodemapDatabase, SymbolRow, TestSuiteRow } from "../db";
import { hashContent } from "../hash";

export interface EnclosingSymbol {
  name: string;
  full_name: string;
  kind: string;
  line_start: number;
  line_end: number;
}

type FindEnclosing = (
  line: { number: number; text: string },
  column: number,
) => EnclosingSymbol | null;

type DeclaredSymbol = Pick<
  SymbolRow,
  | "name"
  | "kind"
  | "line_start"
  | "line_end"
  | "name_column_start"
  | "scope_local_id"
  | "body_line_count"
>;
type DeclaredTest = Pick<
  TestSuiteRow,
  "name" | "kind" | "line_start" | "line_end"
>;

interface Container extends Omit<EnclosingSymbol, "full_name"> {
  column: number;
  role: "function" | "test" | "other";
}

interface FileSymbols {
  symbols: DeclaredSymbol[];
  tests: DeclaredTest[];
  isBroken: boolean;
}

export function createSymbolLookup(
  root: string,
  db: CodemapDatabase | undefined,
): (path: string, text: string) => FindEnclosing | undefined {
  const readIndexed = db && createIndexReader(db);
  return (path, text) => {
    if (!isParsed(path)) return () => null;
    const symbols =
      readIndexed?.(path, hashContent(text)) ?? parseSymbols(root, path, text);
    return symbols.isBroken ? undefined : findIn(toContainers(symbols));
  };
}

function isParsed(path: string): boolean {
  return getAdapterForExtension(extname(path))?.id === "builtin.ts-js";
}

function createIndexReader(
  db: CodemapDatabase,
): (path: string, hash: string) => FileSymbols | undefined {
  const findFile = db.query<{ isBroken: number }>(
    `SELECT EXISTS (SELECT 1 FROM parse_errors WHERE file_path = path) AS isBroken
     FROM files WHERE path = ? AND content_hash = ?`,
  );
  const findSymbols = db.query<DeclaredSymbol>(
    `SELECT name, kind, line_start, line_end, name_column_start,
            scope_local_id, body_line_count
     FROM symbols WHERE file_path = ?`,
  );
  const findTests = db.query<DeclaredTest>(
    "SELECT name, kind, line_start, line_end FROM test_suites WHERE file_path = ?",
  );
  return (path, hash) => {
    const file = findFile.get(path, hash);
    if (!file) return undefined;
    return {
      symbols: findSymbols.all(path),
      tests: findTests.all(path),
      isBroken: file.isBroken === 1,
    };
  };
}

function parseSymbols(root: string, path: string, source: string): FileSymbols {
  const parsed = getAdapterForExtension(extname(path))!.parse({
    absPath: join(root, path),
    relPath: path,
    source,
  });
  return {
    symbols: parsed.symbols ?? [],
    tests: parsed.testSuites ?? [],
    isBroken: (parsed.parseErrors?.length ?? 0) > 0,
  };
}

const TYPE_KINDS = new Set(["class", "enum", "interface", "namespace", "type"]);
const VARIABLE_KINDS = new Set(["const", "let", "var"]);

function roleOf(symbol: DeclaredSymbol): Container["role"] | undefined {
  if (symbol.body_line_count != null) return "function";
  const isShown =
    TYPE_KINDS.has(symbol.kind) ||
    (VARIABLE_KINDS.has(symbol.kind) && !symbol.scope_local_id);
  return isShown ? "other" : undefined;
}

function toContainers({ symbols, tests }: FileSymbols): Container[] {
  const containers: Container[] = tests.map((test) => ({
    ...test,
    column: 0,
    role: "test",
  }));
  for (const symbol of symbols) {
    const role = roleOf(symbol);
    if (role === undefined) continue;
    const { name, kind, line_start, line_end, name_column_start } = symbol;
    const column = name_column_start ?? 0;
    containers.push({ name, kind, line_start, line_end, column, role });
  }
  return containers.sort(
    (a, b) =>
      a.line_start - b.line_start ||
      b.line_end - a.line_end ||
      a.column - b.column,
  );
}

function findIn(containers: readonly Container[]): FindEnclosing {
  return (line, column) => {
    const around = keepOneOnLine(
      containers.filter(
        (one) =>
          one.line_start <= line.number &&
          line.number <= one.line_end &&
          (one.line_start < line.number || isBegun(one, line.text, column)),
      ),
    );
    const inner = around.findLastIndex(({ role }) => role !== "other");
    const chosen = around[inner] ?? around.at(-1);
    if (chosen === undefined) return null;
    const { name, kind, line_start, line_end } = chosen;
    const outer = around.slice(0, around.indexOf(chosen));
    return {
      name,
      full_name: fullName(outer, chosen),
      kind,
      line_start,
      line_end,
    };
  };
}

const DECLARATION_START =
  /^[\s*#]*(?:(?:abstract|async|class|const|declare|default|enum|export|function|get|interface|let|namespace|override|private|protected|public|readonly|set|static|type|var)[\s*#]+)*$/;

function isBegun({ column }: Container, text: string, at: number): boolean {
  return at >= column || DECLARATION_START.test(text.slice(0, column));
}

function keepOneOnLine(around: Container[]): Container[] {
  const last = around.findLast((one) => one.line_start === one.line_end);
  return around.filter((one) => one === last || one.line_start < one.line_end);
}

const TEST_NAME_LENGTH = 60;

function fullName(outer: readonly Container[], chosen: Container): string {
  const names = outer
    .filter(({ role }) => role !== "test")
    .map(({ name, role }) => `${name}${role === "function" ? " > " : "."}`);
  if (chosen.role !== "test") return names.join("") + chosen.name;
  const name =
    chosen.name.length > TEST_NAME_LENGTH
      ? `${chosen.name.slice(0, TEST_NAME_LENGTH)}…`
      : chosen.name;
  return `${names.join("")}${chosen.kind} "${name}"`;
}
