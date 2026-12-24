import { validateExportedConfig, validateUserConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { isAstNode, parseSource } from "./rename-source";
import type { AstNode } from "./rename-source";

class NeedsRunning extends Error {}

export async function readConfigText(
  file: string,
  text: string,
): Promise<CodemapUserConfig | undefined> {
  if (file.endsWith(".json")) return validateUserConfig(JSON.parse(text));
  const source = parseSource(file, text);
  if (source === undefined || source.hasErrors) return undefined;
  const statements = nodesOf(source.program.body);
  const exported = statements.find(
    ({ type }) => type === "ExportDefaultDeclaration",
  );
  const others = statements.filter((statement) => statement !== exported);
  if (!others.every(importsCodemap)) return undefined;
  try {
    return await validateExportedConfig(file, valueOf(exported?.declaration));
  } catch (error) {
    if (error instanceof NeedsRunning) return undefined;
    throw error;
  }
}

function nodesOf(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isAstNode) : [];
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
