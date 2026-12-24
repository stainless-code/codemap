import { readFileSync } from "node:fs";

import { validateExportedConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { isAstNode, parseSource } from "./rename-source";
import type { AstNode } from "./rename-source";

const PACKAGE = "@stainless-code/codemap";

class NeedsRunning extends Error {}

interface Scope {
  constants: Map<string, unknown>;
  defineConfig: Set<string>;
}

export async function readConfigText(
  file: string,
): Promise<CodemapUserConfig | undefined> {
  const source = parseSource(file, readFileSync(file, "utf8"));
  if (source === undefined || source.hasErrors) return undefined;
  const scope: Scope = { constants: new Map(), defineConfig: new Set() };
  let config: unknown;
  try {
    for (const statement of nodesOf(source.program.body)) {
      if (statement.type === "ExportDefaultDeclaration") {
        config = valueOf(statement.declaration, scope);
      } else {
        readStatement(statement, scope);
      }
    }
  } catch (error) {
    if (error instanceof NeedsRunning) return undefined;
    throw error;
  }
  return validateExportedConfig(file, config);
}

function nodesOf(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isAstNode) : [];
}

function readStatement(statement: AstNode, scope: Scope): void {
  if (
    statement.type === "TSTypeAliasDeclaration" ||
    statement.type === "TSInterfaceDeclaration"
  ) {
    return;
  }
  if (statement.type === "ImportDeclaration") {
    const { source } = statement;
    if (!isAstNode(source) || source.value !== PACKAGE) return;
    for (const { imported, local } of nodesOf(statement.specifiers)) {
      if (!isAstNode(imported) || !isAstNode(local)) continue;
      if (imported.name === "defineConfig") {
        scope.defineConfig.add(String(local.name));
      }
    }
    return;
  }
  if (statement.type === "VariableDeclaration" && statement.kind === "const") {
    for (const { id, init } of nodesOf(statement.declarations)) {
      if (!isAstNode(id) || id.type !== "Identifier") throw new NeedsRunning();
      scope.constants.set(String(id.name), valueOf(init, scope));
    }
    return;
  }
  throw new NeedsRunning();
}

function valueOf(node: unknown, scope: Scope): unknown {
  if (!isAstNode(node)) throw new NeedsRunning();
  switch (node.type) {
    case "Literal": {
      if (node.value !== null && typeof node.value === "object") break;
      if (typeof node.value === "bigint") break;
      return node.value;
    }
    case "TemplateLiteral": {
      const [text, ...others] = nodesOf(node.quasis);
      if (text === undefined || others.length > 0) break;
      return (text.value as { cooked: string }).cooked;
    }
    case "UnaryExpression": {
      const operand = valueOf(node.argument, scope);
      if (node.operator !== "-" || typeof operand !== "number") break;
      return -operand;
    }
    case "ArrayExpression": {
      return (node.elements as unknown[]).map((item) => valueOf(item, scope));
    }
    case "ObjectExpression": {
      return Object.fromEntries(
        nodesOf(node.properties).map((property) => entryOf(property, scope)),
      );
    }
    case "Identifier": {
      const name = String(node.name);
      if (!scope.constants.has(name)) break;
      return scope.constants.get(name);
    }
    case "CallExpression": {
      const { callee, arguments: args } = node;
      if (!isAstNode(callee) || !scope.defineConfig.has(String(callee.name))) {
        break;
      }
      return valueOf(nodesOf(args)[0], scope);
    }
    case "TSAsExpression":
    case "TSSatisfiesExpression": {
      return valueOf(node.expression, scope);
    }
  }
  throw new NeedsRunning();
}

function entryOf(property: AstNode, scope: Scope): [string, unknown] {
  const { type, key, value, computed, kind } = property;
  if (type !== "Property" || kind !== "init" || computed === true) {
    throw new NeedsRunning();
  }
  if (!isAstNode(key)) throw new NeedsRunning();
  return [String(key.name ?? key.value), valueOf(value, scope)];
}
