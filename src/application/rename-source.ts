import { readFileSync } from "node:fs";
import { extname, join } from "node:path";

import type { Comment, Program } from "oxc-parser";

import { buildLineMap, offsetToLine } from "../extractors/offsets";
import { oxcParser } from "../lazy-packages";

export interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}

export function childNodes(node: AstNode): AstNode[] {
  return Object.values(node).flatMap((value) =>
    Array.isArray(value)
      ? value.filter(isAstNode)
      : isAstNode(value)
        ? [value]
        : [],
  );
}

export interface RenameSource {
  text: string;
  program: Program;
  comments: readonly Comment[];
  hasErrors: boolean;
  lineOf: (offset: number) => number;
  offsetOf: (line: number, column: number) => number;
  /** Special context of the declaration whose name starts at this place. */
  declarationContext: (
    line: number,
    column: number,
  ) => "parameter-property" | "global" | undefined;
  /**
   * The block that alone sees the `let`, `const`, class or function declared at
   * this place. The index has no scope for a block.
   */
  blockOf: (line: number, column: number) => TextRange | undefined;
}

export interface TextRange {
  start: number;
  end: number;
}

const PARSED_EXTENSIONS = /\.[cm]?[jt]sx?$/;

/** Same language rules as the indexer: plain JavaScript may carry JSX. */
function parseProgram(file: string, text: string) {
  const extension = extname(file).toLowerCase();
  const parseAs = (lang: "ts" | "tsx" | "js" | "jsx") =>
    oxcParser().parseSync(file, text, { lang, preserveParens: false });
  if (extension === ".tsx") return parseAs("tsx");
  if (/^\.[cm]?ts$/.test(extension)) return parseAs("ts");
  if (extension === ".jsx") return parseAs("jsx");
  const plain = parseAs("js");
  if (plain.errors.length === 0) return plain;
  const jsx = parseAs("jsx");
  return jsx.errors.length === 0 ? jsx : plain;
}

const BLOCKS = new Set([
  "BlockStatement",
  "StaticBlock",
  "SwitchStatement",
  // `for (let i = 0; …)`: the index has a scope for `for of` and `for in` only.
  "ForStatement",
]);

const MODULE_STATEMENTS = new Set([
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
  "TSExportAssignment",
  "TSImportEqualsDeclaration",
]);

/** Whether a file has its own scope. `export {}` is enough, and has no row. */
export function isModuleSource({ program }: RenameSource): boolean {
  return program.body.some((node) => MODULE_STATEMENTS.has(node.type));
}

export function parseSource(
  file: string,
  text: string,
): RenameSource | undefined {
  if (!PARSED_EXTENSIONS.test(file)) return undefined;
  const { program, comments, errors } = parseProgram(file, text);
  const lineMap = buildLineMap(text);
  const offsetOf = (line: number, column: number) =>
    (lineMap[line - 1] ?? 0) + column;
  /** From the program down to the innermost node at `offset`. */
  const pathTo = (offset: number) => {
    const path: AstNode[] = [];
    let node: AstNode | undefined = isAstNode(program) ? program : undefined;
    while (node) {
      path.push(node);
      node = childNodes(node).find(
        (child) => child.start <= offset && offset < child.end,
      );
    }
    return path;
  };
  return {
    text,
    program,
    comments,
    hasErrors: errors.length > 0,
    lineOf: (offset) => offsetToLine(lineMap, offset),
    offsetOf,
    declarationContext(line, column) {
      const offset = offsetOf(line, column);
      for (const node of pathTo(offset)) {
        if (
          node.type === "TSParameterProperty" &&
          isAstNode(node.parameter) &&
          node.parameter.start === offset
        ) {
          return "parameter-property";
        }
        if (node.type === "TSModuleDeclaration" && node.kind === "global") {
          return "global";
        }
      }
      return undefined;
    },
    blockOf(line, column) {
      const path = pathTo(offsetOf(line, column));
      if (
        path.some((n) => n.type === "VariableDeclaration" && n.kind === "var")
      )
        return undefined;
      return path.findLast((n) => BLOCKS.has(n.type));
    },
  };
}

/** Reads and parses project files on demand, each one once. */
export function createSourceReader(projectRoot: string) {
  const texts = new Map<string, string | undefined>();
  const sources = new Map<string, RenameSource | undefined>();

  const textOf = (file: string): string | undefined => {
    if (!texts.has(file)) {
      try {
        texts.set(file, readFileSync(join(projectRoot, file), "utf8"));
      } catch {
        texts.set(file, undefined);
      }
    }
    return texts.get(file);
  };

  const parse = (file: string): RenameSource | undefined => {
    const text = textOf(file);
    return text === undefined ? undefined : parseSource(file, text);
  };

  return {
    textOf,
    sourceOf(file: string): RenameSource | undefined {
      if (!sources.has(file)) sources.set(file, parse(file));
      return sources.get(file);
    },
  };
}

export type SourceReader = ReturnType<typeof createSourceReader>;
