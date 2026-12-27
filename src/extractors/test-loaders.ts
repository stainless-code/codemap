import type { CallExpression, Expression, StringLiteral } from "oxc-parser";

/** External: https://vitest.dev/api/vi.html and https://jestjs.io/docs/jest-object */
export const TEST_OBJECTS = ["vi", "vitest", "jest"];
export const TEST_LOADERS = [
  "importActual",
  "importMock",
  "requireActual",
  "requireMock",
];

const isPath = (node: Expression | undefined): node is StringLiteral =>
  node?.type === "Literal" && typeof node.value === "string";

function argumentsOf(
  { callee, arguments: passed }: CallExpression,
  names: readonly string[],
): Expression[] {
  return callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    TEST_OBJECTS.includes(callee.object.name) &&
    names.includes(callee.property.name)
    ? passed.filter((argument) => argument.type !== "SpreadElement")
    : [];
}

export function pathOfTestLoad(
  call: CallExpression,
): StringLiteral | undefined {
  const [path] = argumentsOf(call, TEST_LOADERS);
  return isPath(path) ? path : undefined;
}

export const isPromiseOfTestLoad = ({ callee }: CallExpression): boolean =>
  callee.type === "MemberExpression" &&
  callee.property.type === "Identifier" &&
  callee.property.name.startsWith("import");

export function originalOfMock(
  call: CallExpression,
): { path: string; start: number } | undefined {
  const [module, factory] = argumentsOf(call, ["mock", "doMock"]);
  const path = module?.type === "ImportExpression" ? module.source : module;
  const isFunction =
    factory?.type === "ArrowFunctionExpression" ||
    factory?.type === "FunctionExpression";
  const original = isFunction ? factory.params[0] : factory;
  return isPath(path) && original && original.type !== "ObjectExpression"
    ? { path: path.value, start: original.start }
    : undefined;
}
