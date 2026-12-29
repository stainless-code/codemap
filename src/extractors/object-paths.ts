import type { Expression, Node, ObjectExpression, Program } from "oxc-parser";

import { oxcParser } from "../lazy-packages";
import { memberName, unwrapTypes } from "./symbols";

const VALUES_WITHOUT_FUNCTION = new Set([
  "BinaryExpression",
  "Literal",
  "TemplateLiteral",
  "UnaryExpression",
]);

const isFunction = ({ type }: Node): boolean =>
  type === "FunctionExpression" || type === "ArrowFunctionExpression";

const isObjectFreeze = (callee: Expression): boolean =>
  callee.type === "MemberExpression" &&
  callee.object.type === "Identifier" &&
  callee.object.name === "Object" &&
  memberName(callee.property, callee.computed) === "freeze";

function literalOf(value: Expression): ObjectExpression | undefined {
  const node = unwrapTypes(value);
  if (node.type === "ObjectExpression") return node;
  if (node.type !== "CallExpression" || !isObjectFreeze(node.callee)) {
    return undefined;
  }
  const [argument] = node.arguments;
  return argument === undefined || argument.type === "SpreadElement"
    ? undefined
    : literalOf(argument);
}

const holdsFunction = ({ properties }: ObjectExpression): boolean =>
  properties.some((property) => {
    if (property.type === "SpreadElement") return false;
    if (isFunction(property.value)) return true;
    const inside = literalOf(property.value);
    return inside !== undefined && holdsFunction(inside);
  });

function isReplaceable(
  { properties }: ObjectExpression,
  index: number,
  name: string,
): boolean {
  return properties.some((other, at) => {
    if (at === index) return false;
    const otherName =
      other.type === "Property" ? memberName(other.key, other.computed) : null;
    return otherName === name || (otherName === null && at > index);
  });
}

interface UsesOfThis {
  isHandedOn: boolean;
  read: Set<string>;
  written: Set<string>;
}

function collectUsesOfThis(
  node: Node,
  uses: UsesOfThis,
  isWritten = false,
): void {
  if (node.type === "ClassBody") return;
  if (node.type === "ThisExpression") {
    uses.isHandedOn = true;
    return;
  }
  if (node.type === "MemberExpression") {
    const { object, property, computed } = node;
    const name = memberName(property, computed);
    if (object.type === "ThisExpression" && name !== null) {
      (isWritten ? uses.written : uses.read).add(name);
      return;
    }
  }
  const isWrite =
    node.type === "AssignmentExpression" ||
    node.type === "UpdateExpression" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    (node.type === "UnaryExpression" && node.operator === "delete");
  const isInTarget = isWritten && node.type !== "MemberExpression";
  for (const key of oxcParser().visitorKeys[node.type] ?? []) {
    const value = (node as unknown as Record<string, Node | Node[] | null>)[
      key
    ];
    const children = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (!child) continue;
      const isTarget = isWrite && (key === "left" || key === "argument");
      collectUsesOfThis(child, uses, isTarget || isInTarget);
    }
  }
}

export function objectPathsOf(
  { body }: Program,
  source: string,
): ReadonlyMap<object, string> {
  const paths = new Map<object, string>();
  const literals = new Map<string, ObjectExpression>();

  const spreadLiteral = (value: Expression): ObjectExpression | undefined =>
    value.type === "Identifier" ? literals.get(value.name) : undefined;

  const isAllWrittenHere = (value: Expression): boolean => {
    const node = literalOf(value) ?? unwrapTypes(value);
    if (isFunction(node) || VALUES_WITHOUT_FUNCTION.has(node.type)) return true;
    if (node.type === "Identifier") return node.name === "undefined";
    if (node.type === "ArrayExpression") {
      return node.elements.every(
        (element) =>
          element === null ||
          (element.type !== "SpreadElement" && isAllWrittenHere(element)),
      );
    }
    return (
      node.type === "ObjectExpression" &&
      node.properties.every((property) => {
        if (property.type === "Property") {
          return isAllWrittenHere(property.value);
        }
        const spread = spreadLiteral(property.argument);
        return spread !== undefined && isAllWrittenHere(spread);
      })
    );
  };

  const readUsesOfThis = (
    { properties }: ObjectExpression,
    uses: UsesOfThis = {
      isHandedOn: false,
      read: new Set(),
      written: new Set(),
    },
  ): UsesOfThis => {
    for (const property of properties) {
      if (property.type === "SpreadElement") {
        const spread = spreadLiteral(property.argument);
        if (spread) readUsesOfThis(spread, uses);
      } else if (
        isFunction(property.value) &&
        source.slice(property.start, property.end).includes("this")
      ) {
        collectUsesOfThis(property.value, uses);
      }
    }
    return uses;
  };

  const addPaths = (literal: ObjectExpression, holder: string): void => {
    const { isHandedOn, read, written } = readUsesOfThis(literal);
    if (isHandedOn) return;
    for (const [index, property] of literal.properties.entries()) {
      if (property.type === "SpreadElement") continue;
      const name = memberName(property.key, property.computed);
      if (
        name === null ||
        name.includes(".") ||
        written.has(name) ||
        isReplaceable(literal, index, name)
      ) {
        continue;
      }
      const path = `${holder}.${name}`;
      const inside = literalOf(property.value);
      if (inside && !read.has(name)) addPaths(inside, path);
      if (isFunction(property.value) && property.kind === "init") {
        paths.set(property, path);
      }
    }
  };

  for (const statement of body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    if (declaration.kind !== "const") continue;
    for (const { id, init } of declaration.declarations) {
      const literal = init && literalOf(init);
      if (id.type !== "Identifier" || !literal) continue;
      if (holdsFunction(literal) && isAllWrittenHere(literal)) {
        addPaths(literal, id.name);
      }
      literals.set(id.name, literal);
    }
  }
  return paths;
}
