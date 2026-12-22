import { readFileSync } from "node:fs";
import { extname, join } from "node:path";

import { parseSync } from "oxc-parser";
import type { Comment, Program } from "oxc-parser";

import { buildLineMap, offsetToLine } from "../extractors/offsets";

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
}

const PARSED_EXTENSIONS = /\.[cm]?[jt]sx?$/;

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
    if (text === undefined || !PARSED_EXTENSIONS.test(file)) return undefined;
    const extension = extname(file).toLowerCase();
    const { program, comments, errors } = parseSync(file, text, {
      lang:
        extension === ".tsx"
          ? "tsx"
          : /^\.[cm]?ts$/.test(extension)
            ? "ts"
            : extension === ".jsx"
              ? "jsx"
              : "js",
      preserveParens: false,
    });
    const lineMap = buildLineMap(text);
    const offsetOf = (line: number, column: number) =>
      (lineMap[line - 1] ?? 0) + column;
    return {
      text,
      program,
      comments,
      hasErrors: errors.length > 0,
      lineOf: (offset) => offsetToLine(lineMap, offset),
      offsetOf,
      declarationContext(line, column) {
        const offset = offsetOf(line, column);
        let node: AstNode | undefined = isAstNode(program)
          ? program
          : undefined;
        while (node) {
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
          node = childNodes(node).find(
            (child) => child.start <= offset && offset < child.end,
          );
        }
        return undefined;
      },
    };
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
