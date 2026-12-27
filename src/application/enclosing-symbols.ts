import { extname, join } from "node:path";

import { getAdapterForExtension } from "../adapters/builtin";
import type { CodemapDatabase, ScopeRow, SymbolRow, TestSuiteRow } from "../db";
import { hashContent } from "../hash";
import { readSnapshot } from "./read-snapshot";

export interface EnclosingSymbol {
  name: string;
  inside: string | null;
  kind: string;
  line_start: number;
  line_end: number;
  indexed_as?: EnclosingSymbol | null;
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

type NamedScope = Pick<
  ScopeRow,
  "owner_symbol_name" | "line_start" | "line_end"
>;

interface Container extends Omit<EnclosingSymbol, "inside" | "indexed_as"> {
  column: number;
  role: "function" | "test" | "other";
  isUnindexed?: true;
}

interface FileSymbols {
  symbols: DeclaredSymbol[];
  tests: DeclaredTest[];
  functionScopes: NamedScope[];
  isBroken: boolean;
}

export function createSymbolLookup(
  root: string,
  db: CodemapDatabase | undefined,
): (path: string, text: string) => FindEnclosing | undefined {
  const readIndexed = db && createIndexReader(db);
  return (path, text) => {
    if (!hasFunctions(path)) return () => null;
    const symbols = readIndexed?.(path, text) ?? parseSymbols(root, path, text);
    return symbols.isBroken ? undefined : findIn(toContainers(symbols, text));
  };
}

export function hasFunctions(path: string): boolean {
  return getAdapterForExtension(extname(path))?.id === "builtin.ts-js";
}

function createIndexReader(
  db: CodemapDatabase,
): (path: string, text: string) => FileSymbols | undefined {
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
  const findScopes = db.query<NamedScope>(
    `SELECT owner_symbol_name, line_start, line_end FROM scopes
     WHERE file_path = ? AND kind = 'function' AND owner_symbol_name IS NOT NULL`,
  );
  const readFile = (path: string, hash: string, hasFunctionWord: boolean) => {
    const file = findFile.get(path, hash);
    if (!file) return undefined;
    return {
      symbols: findSymbols.all(path),
      tests: findTests.all(path),
      functionScopes: hasFunctionWord ? findScopes.all(path) : [],
      isBroken: file.isBroken === 1,
    };
  };
  return (path, text) => {
    const hash = hashContent(text);
    const hasFunctionWord = text.includes("function");
    return readSnapshot(db, () => readFile(path, hash, hasFunctionWord));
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
    functionScopes: (parsed.scopes ?? []).filter(
      (scope) => scope.kind === "function" && scope.owner_symbol_name,
    ),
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

function toContainers(file: FileSymbols, text: string): Container[] {
  const containers: Container[] = file.tests.map((test) => ({
    ...test,
    column: 0,
    role: "test",
  }));
  for (const symbol of file.symbols) {
    const role = roleOf(symbol);
    if (role === undefined) continue;
    const { name, kind, line_start, line_end, name_column_start } = symbol;
    const column = name_column_start ?? 0;
    containers.push({ name, kind, line_start, line_end, column, role });
  }
  containers.push(...findUnindexed(file, text));
  return containers.sort(
    (a, b) =>
      a.line_start - b.line_start ||
      b.line_end - a.line_end ||
      a.column - b.column,
  );
}

function findUnindexed(
  { symbols, tests, functionScopes }: FileSymbols,
  text: string,
): Container[] {
  if (functionScopes.length === 0) return [];
  const rangeOf = ({
    line_start,
    line_end,
  }: Pick<EnclosingSymbol, "line_start" | "line_end">) =>
    `${line_start} ${line_end}`;
  const callbacksOfTests = new Set(tests.map(rangeOf));
  const functions = new Set(
    symbols
      .filter(({ kind }) => kind === "function")
      .map((symbol) => `${rangeOf(symbol)} ${symbol.name}`),
  );
  const unindexed = functionScopes.filter((scope) => {
    const range = rangeOf(scope);
    return (
      !callbacksOfTests.has(range) &&
      !functions.has(`${range} ${scope.owner_symbol_name}`)
    );
  });
  if (unindexed.length === 0) return [];
  const lines = text.split("\n");
  return unindexed.map(({ owner_symbol_name, line_start, line_end }) => {
    const name = owner_symbol_name!;
    return {
      name,
      kind: "function",
      line_start,
      line_end,
      column: findFunctionStart(lines[line_start - 1] ?? "", name),
      role: "function",
      isUnindexed: true,
    };
  });
}

const NOT_ON_THIS_LINE = Infinity;

function findFunctionStart(line: string, name: string): number {
  const starts = line.matchAll(
    /(?:\basync\s+)?\bfunction\b[\s*]*(?<name>[^\s(<]+)/g,
  );
  const start = starts.find(({ groups }) => groups!.name === name);
  return start?.index ?? NOT_ON_THIS_LINE;
}

function findIn(containers: readonly Container[]): FindEnclosing {
  return (line, column) => {
    const around = containers.filter(
      (one) =>
        one.line_start <= line.number &&
        line.number <= one.line_end &&
        (one.line_start < line.number || isBegun(one, line.text, column)) &&
        (line.number < one.line_end || !isEnded(one, line.text, column)),
    );
    const innermost = findInnermost(around);
    if (innermost === undefined) return null;
    if (!innermost.chosen.isUnindexed) return describe(innermost);
    const indexed = findInnermost(
      around.filter(({ isUnindexed }) => !isUnindexed),
    );
    return {
      ...describe(innermost),
      indexed_as: indexed ? describe(indexed) : null,
    };
  };
}

interface Innermost {
  chosen: Container;
  outer: Container[];
}

function findInnermost(around: readonly Container[]): Innermost | undefined {
  const kept = keepOneOnLine(around);
  const inner = kept.findLastIndex(({ role }) => role !== "other");
  const chosen = kept.at(inner);
  return chosen && { chosen, outer: kept.slice(0, kept.indexOf(chosen)) };
}

function describe({ chosen, outer }: Innermost): EnclosingSymbol {
  const { name, kind, line_start, line_end } = chosen;
  return { name, inside: nameOuter(outer), kind, line_start, line_end };
}

const DECLARATION_START =
  /^[\s*#]*(?:(?:abstract|async|class|const|declare|default|enum|export|function|get|interface|let|namespace|override|private|protected|public|readonly|set|static|type|var)[\s*#]+)*$/;

function isBegun({ column }: Container, text: string, at: number): boolean {
  return at >= column || DECLARATION_START.test(text.slice(0, column));
}

function isEnded(one: Container, text: string, at: number): boolean {
  if (!one.isUnindexed) return false;
  const bodyStart = one.line_start === one.line_end ? one.column : 0;
  return at > text.indexOf("}", bodyStart);
}

function keepOneOnLine(around: readonly Container[]): Container[] {
  const last = around.findLast((one) => one.line_start === one.line_end);
  return around.filter((one) => one === last || one.line_start < one.line_end);
}

function nameOuter(outer: readonly Container[]): string | null {
  let names = "";
  let separator = "";
  for (const { name, role } of outer) {
    if (role === "test") continue;
    names += separator + name;
    separator = role === "function" ? " > " : ".";
  }
  return names || null;
}
