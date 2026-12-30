import { readFileSync } from "node:fs";

import { checkConfig, findConfigFile, parseJsonConfig } from "../config";
import type { CodemapUserConfig, ConfigLocation } from "../config";
import { isAstNode, parseSource } from "./rename-source";
import type { AstNode } from "./rename-source";

const MAX_BRACKETS = 500;
const MAX_LENGTH = 30_000;

class NeedsRunning extends Error {}

export async function readConfigWithoutRunning(
  location: ConfigLocation,
): Promise<CodemapUserConfig | undefined> {
  const file = findConfigFile(location);
  if (file === undefined) return {};
  const exported = readConfigText(file, readFileSync(file, "utf8"));
  return exported === undefined ? undefined : checkConfig({ file }, exported);
}

export function unreadConfigMessage(what: string, whatCounts: string): string {
  return `Codemap can't tell whether this change alters ${what}: it would have to run the config file for that. ${whatCounts}`;
}

export function readConfigText(file: string, text: string): unknown {
  if (file.endsWith(".json")) return parseJsonConfig(file, text);
  const statements = statementsOf(file, text);
  const exported = statements.filter((statement) => !importsCodemap(statement));
  if (exported.length !== 1) return undefined;
  return literalValue(exportedBy(exported[0]!));
}

export function statementsOf(file: string, text: string): AstNode[] {
  if (isTooMuchToParse(text)) return [];
  const source = parseSource(file, text);
  if (source === undefined || source.hasErrors) return [];
  return nodesOf(source.program.body);
}

export function literalValue(node: unknown): unknown {
  try {
    return valueOf(node);
  } catch (error) {
    // External: V8 and JavaScriptCore throw a RangeError when code nests too deep to walk.
    if (error instanceof NeedsRunning || error instanceof RangeError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * External: oxc-parser ends the whole process on code that is nested some
 * thousand levels deep, and no `catch` sees it.
 */
function isTooMuchToParse(text: string): boolean {
  const brackets = text.match(/[[({<]|=>/g) ?? [];
  return brackets.length > MAX_BRACKETS || text.length > MAX_LENGTH;
}

export function nodesOf(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isAstNode) : [];
}

export function exportedBy({
  type,
  declaration,
  expression,
}: AstNode): unknown {
  if (type === "ExportDefaultDeclaration") return declaration;
  if (!isAstNode(expression) || expression.type !== "AssignmentExpression") {
    return undefined;
  }
  const { left, operator, right } = expression;
  const isExport =
    operator === "=" &&
    isAstNode(left) &&
    left.computed === false &&
    isAstNode(left.object) &&
    left.object.name === "module" &&
    isAstNode(left.property) &&
    left.property.name === "exports";
  return isExport ? right : undefined;
}

function importsCodemap({ type, source }: AstNode): boolean {
  return (
    type === "ImportDeclaration" &&
    isAstNode(source) &&
    source.value === "@stainless-code/codemap"
  );
}

function valueOf(node: unknown): unknown {
  if (!isAstNode(node)) throw new NeedsRunning();
  switch (node.type) {
    case "Literal": {
      return node.value;
    }
    case "TemplateLiteral": {
      const [text, ...others] = nodesOf(node.quasis);
      if (text === undefined || others.length > 0) break;
      return (text.value as { cooked: string }).cooked;
    }
    case "UnaryExpression": {
      const operand = valueOf(node.argument);
      if (node.operator !== "-" || typeof operand !== "number") break;
      return -operand;
    }
    case "ArrayExpression": {
      return (node.elements as unknown[]).map(valueOf);
    }
    case "ObjectExpression": {
      return Object.fromEntries(nodesOf(node.properties).map(entryOf));
    }
    case "CallExpression": {
      const { callee, arguments: args } = node;
      if (!isAstNode(callee) || callee.name !== "defineConfig") break;
      return valueOf(nodesOf(args)[0]);
    }
    case "TSSatisfiesExpression": {
      return valueOf(node.expression);
    }
  }
  throw new NeedsRunning();
}

function entryOf({ type, key, value, computed }: AstNode): [string, unknown] {
  if (type !== "Property" || computed === true || !isAstNode(key)) {
    throw new NeedsRunning();
  }
  return [String(key.name ?? key.value), valueOf(value)];
}
