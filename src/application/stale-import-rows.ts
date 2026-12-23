import { join } from "node:path";

import type { CodemapDatabase } from "../db";
import { getTsconfigPath } from "../runtime";
import { createTsconfigReader } from "../tsconfig";
import { isAstNode, parseSource } from "./rename-source";
import type { AstNode, RenameSource } from "./rename-source";

const AUTOMATIC_JSX: ReadonlySet<unknown> = new Set([
  "react-jsx",
  "react-jsxdev",
  "preserve",
]);

const LINKED_NAME =
  /\{@link(?:code|plain)?\s+([\p{ID_Start}$_][\p{ID_Continue}$]*)/gu;

export interface LineEdit {
  line: number;
  before: string;
  after: string;
}

/** Why an import with no use in the code may still be needed. */
export function createImportUses(db: CodemapDatabase, root: string) {
  const hasJsx = db.query("SELECT 1 FROM jsx_elements WHERE file_path = ?");
  const sources = new Map<string, RenameSource | undefined>();
  let tsconfigs: ReturnType<typeof createTsconfigReader> | undefined;

  const parsedOf = (filePath: string, text: string) => {
    if (!sources.has(filePath)) {
      sources.set(filePath, parseSource(filePath, text));
    }
    return sources.get(filePath);
  };

  const blockComments = (filePath: string, text: string): string[] =>
    (parsedOf(filePath, text)?.comments ?? [])
      .filter((comment) => comment.type === "Block")
      .map((comment) => comment.value);

  /**
   * Names that the classic JSX runtime needs in scope, unless a pragma or the
   * tsconfig says the file is compiled another way. `preserve` counts as
   * automatic: TypeScript does not need the names then.
   */
  const jsxNames = (filePath: string, text: string): ReadonlySet<string> => {
    if (!hasJsx.get(filePath)) return new Set();
    const comments = blockComments(filePath, text).join("\n");
    const pragma = (name: string): string | undefined =>
      new RegExp(`@${name}\\s+([\\w$.@/-]+)`).exec(comments)?.[1];
    tsconfigs ??= createTsconfigReader(getTsconfigPath());
    const options = tsconfigs.optionsFor(join(root, filePath));
    const runtime = pragma("jsxRuntime");
    const factory = pragma("jsx");
    const isAutomatic =
      runtime === "automatic" ||
      pragma("jsxImportSource") !== undefined ||
      (runtime !== "classic" &&
        factory === undefined &&
        (AUTOMATIC_JSX.has(options.jsx) ||
          options.jsxImportSource !== undefined));
    if (isAutomatic) return new Set();
    const namespace = String(options.reactNamespace ?? "React");
    return new Set(
      [
        factory ?? String(options.jsxFactory ?? namespace),
        pragma("jsxFrag") ?? String(options.jsxFragmentFactory ?? namespace),
      ].map((name) => name.split(".")[0]!),
    );
  };

  /** TypeScript counts `{@link Name}` in a doc comment as a use. */
  const linkedNames = (filePath: string, text: string): ReadonlySet<string> => {
    if (!text.includes("{@link")) return new Set();
    return new Set(
      blockComments(filePath, text)
        .filter((comment) => comment.startsWith("*"))
        .flatMap((comment) =>
          [...comment.matchAll(LINKED_NAME)].map((match) => match[1]!),
        ),
    );
  };

  return { jsxNames, linkedNames, parsedOf };
}

/**
 * The line edits that remove names from an import written over several lines,
 * or `null` when that can't be done safely: a comment in it, other code beside
 * it, or a result that does not parse.
 */
export function removeFromStatement(
  filePath: string,
  parsed: RenameSource,
  [firstLine, lastLine]: readonly [number, number],
  names: ReadonlySet<string>,
): LineEdit[] | null {
  const { text } = parsed;
  if (!isAstNode(parsed.program)) return null;
  const statement = (parsed.program.body as AstNode[]).find(
    (node) =>
      node.type === "ImportDeclaration" &&
      parsed.lineOf(node.start) === firstLine &&
      parsed.lineOf(node.end - 1) === lastLine,
  );
  if (!statement || !isAloneWithoutComments(parsed, statement)) return null;

  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  const specifiers = (statement.specifiers as AstNode[]).map((node) => {
    const line = parsed.lineOf(node.start);
    const lineOffset = parsed.offsetOf(line, 0);
    return {
      line,
      start: node.start - lineOffset,
      end: node.end - lineOffset,
      isOneLine: parsed.lineOf(node.end - 1) === line,
      isDefault: node.type === "ImportDefaultSpecifier",
      remove: names.has((node.local as AstNode).name as string),
    };
  });
  const removed = specifiers.filter((specifier) => specifier.remove);
  if (removed.length === 0 || !removed.every((s) => s.isOneLine)) return null;

  const after = new Map<number, string>();
  if (removed.length === specifiers.length) {
    for (let line = firstLine; line <= lastLine; line++) {
      after.set(line, lines[line - 1]!.startsWith("\uFEFF") ? "\uFEFF" : "");
    }
  } else {
    for (const specifier of [...removed].sort((a, b) => b.start - a.start)) {
      const line = after.get(specifier.line) ?? lines[specifier.line - 1]!;
      let { start, end } = specifier;
      const following = /^[ \t]*,[ \t]*/.exec(line.slice(end));
      if (following) end += following[0].length;
      else if (specifier.isDefault) return null;
      else
        start -= /[ \t]*,[ \t]*$/.exec(line.slice(0, start))?.[0].length ?? 0;
      const cut = line.slice(0, start) + line.slice(end);
      after.set(specifier.line, cut.trim() === "" ? "" : cut.trimEnd());
    }
  }

  const edits = [...after]
    .map(([line, result]) => ({
      line,
      before: lines[line - 1]!,
      after: result,
    }))
    .filter((edit) => edit.before.trim() !== "" && edit.before !== edit.after)
    .sort((a, b) => a.line - b.line);
  const result = lines.map((line, i) => after.get(i + 1) ?? line).join("\n");
  return parseSource(filePath, result)?.hasErrors === parsed.hasErrors
    ? edits
    : null;
}

function isAloneWithoutComments(
  { text, comments, offsetOf, lineOf }: RenameSource,
  { start, end }: AstNode,
): boolean {
  const before = text.slice(offsetOf(lineOf(start), 0), start);
  const newline = text.indexOf("\n", end);
  const after = text.slice(end, newline === -1 ? text.length : newline);
  return (
    /^\uFEFF?[ \t]*$/.test(before) &&
    /^[ \t]*\r?$/.test(after) &&
    !comments.some((comment) => comment.start < end && comment.end > start)
  );
}
