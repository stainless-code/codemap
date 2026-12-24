import type { Function as FunctionNode, Node } from "oxc-parser";

import { sumTokens } from "../../src/copies/copy-lines";
import type { CopyLines } from "../../src/copies/copy-lines";
import { walkPattern } from "../../src/extractors/params";
import { LISTED_FROM_TOKENS, parse } from "./corpus";
import { nodesIn } from "./syntax";

export interface Original {
  file: string;
  source: string;
  node: FunctionNode;
  isMethod: boolean;
  start: number;
  end: number;
  firstLine: number;
  lastLine: number;
  tokens: number;
}

function lineRange(
  { startLines, endLines }: CopyLines,
  source: string,
  node: { start: number; end: number },
): [number, number] {
  const startLine = source.slice(0, node.start).split("\n").length;
  const endLine = source.slice(0, node.end).split("\n").length;
  const first = startLines.findIndex((line) => line >= startLine);
  let last = first;
  while (last + 1 < endLines.length && startLines[last + 1]! <= endLine) last++;
  return [first, last];
}

export function functionsOf(
  file: string,
  source: string,
  lines: CopyLines,
): Original[] {
  const program = parse(file, source)!;
  const found: Original[] = [];
  const add = (node: Node, owner: Node, isMethod: boolean): void => {
    if (
      node.type !== "FunctionDeclaration" &&
      node.type !== "FunctionExpression"
    )
      return;
    if (node.body === null) return;
    const [firstLine, lastLine] = lineRange(lines, source, owner);
    const tokens = sumTokens(lines, firstLine, lastLine + 1);
    if (tokens < LISTED_FROM_TOKENS) return;
    const { start, end } = owner;
    found.push({
      file,
      source,
      node,
      isMethod,
      start,
      end,
      firstLine,
      lastLine,
      tokens,
    });
  };
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "FunctionDeclaration")
      add(declaration, declaration, false);
    if (declaration?.type !== "ClassDeclaration") continue;
    for (const member of declaration.body.body) {
      if (member.type === "MethodDefinition" && member.kind === "method") {
        add(member.value, member, true);
      }
    }
  }
  return found;
}

export function namesDeclaredIn(node: Node): Set<string> {
  const names = new Set<string>();
  for (const inner of nodesIn(node)) {
    const patterns =
      inner.type === "VariableDeclarator"
        ? [inner.id]
        : inner.type === "CatchClause"
          ? [inner.param]
          : /^(?:Arrow|Function)/.test(inner.type) && "params" in inner
            ? (inner as FunctionNode).params
            : [];
    for (const pattern of patterns) {
      for (const { id } of walkPattern(pattern)) names.add(id.name);
    }
  }
  return names;
}
