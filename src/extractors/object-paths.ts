import type {
  Expression,
  Node,
  ObjectExpression,
  ObjectProperty,
  Program,
} from "oxc-parser";

import { oxcParser } from "../lazy-packages";
import { memberName } from "./member-name";
import { unwrapTypes } from "./unwrap-types";

const VALUES_WITHOUT_FUNCTION = new Set([
  "BinaryExpression",
  "Literal",
  "TemplateLiteral",
  "UnaryExpression",
]);

function isFunction(value: Expression): boolean {
  const { type } = unwrapTypes(value);
  return type === "FunctionExpression" || type === "ArrowFunctionExpression";
}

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

const propertiesOf = ({ properties }: ObjectExpression): ObjectProperty[] =>
  properties.filter((property) => property.type === "Property");

const holdsFunction = (literal: ObjectExpression): boolean =>
  propertiesOf(literal).some(({ value }) => {
    const inside = literalOf(value);
    return isFunction(value) || (inside !== undefined && holdsFunction(inside));
  });

interface UsesOfThis {
  mayReplace: boolean;
  read: Set<string>;
}

const isThis = ({ type }: Node): boolean =>
  type === "ThisExpression" || type === "Super";

function collectUsesOfThis(
  node: Node,
  uses: UsesOfThis,
  isWritten = false,
): void {
  if (node.type === "ClassBody") return;
  if (isThis(node)) {
    uses.mayReplace = true;
    return;
  }
  if (node.type === "MemberExpression") {
    const { object, property, computed } = node;
    const name = memberName(property, computed);
    if (isThis(object) && name !== null) {
      uses.mayReplace ||= isWritten;
      uses.read.add(name);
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

function isWrittenHere(value: Expression): boolean {
  const node = literalOf(value) ?? unwrapTypes(value);
  if (isFunction(node) || VALUES_WITHOUT_FUNCTION.has(node.type)) return true;
  if (node.type === "Identifier") return node.name === "undefined";
  if (node.type === "ArrayExpression") {
    return node.elements.every(
      (element) =>
        element === null ||
        (element.type !== "SpreadElement" && isWrittenHere(element)),
    );
  }
  return (
    node.type === "ObjectExpression" &&
    node.properties.every(
      (property) =>
        property.type === "Property" &&
        memberName(property.key, property.computed) !== "__proto__" &&
        isWrittenHere(property.value),
    )
  );
}

export function objectPathsOf(
  { body }: Program,
  source: string,
): ReadonlyMap<object, string> {
  const paths = new Map<object, string>();

  const addPaths = (literal: ObjectExpression, holder: string): void => {
    const properties = propertiesOf(literal);
    const uses: UsesOfThis = { mayReplace: false, read: new Set() };
    for (const { value } of properties) {
      if (
        isFunction(value) &&
        /\b(?:this|super)\b/.test(source.slice(value.start, value.end))
      ) {
        collectUsesOfThis(value, uses);
      }
    }
    if (uses.mayReplace) return;
    const names = properties.map(({ key, computed }) =>
      memberName(key, computed),
    );
    const lastAt = new Map(names.map((name, at) => [name, at]));
    const repeated = new Set(
      names.filter((name, at) => lastAt.get(name) !== at),
    );
    const lastUnknownAt = lastAt.get(null) ?? -1;
    for (const [at, property] of properties.entries()) {
      const name = names[at] ?? null;
      const isReplaceable = repeated.has(name) || at < lastUnknownAt;
      if (name === null || name.includes(".") || isReplaceable) continue;
      const path = `${holder}.${name}`;
      const inside = literalOf(property.value);
      if (inside && !uses.read.has(name)) addPaths(inside, path);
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
      if (holdsFunction(literal) && isWrittenHere(literal)) {
        addPaths(literal, id.name);
      }
    }
  }
  return paths;
}
