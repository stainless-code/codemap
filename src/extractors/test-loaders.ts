import type { CallExpression, Expression, StringLiteral } from "oxc-parser";

/** External: https://vitest.dev/api/vi.html and https://jestjs.io/docs/jest-object */
export const TEST_OBJECTS = ["vi", "vitest", "jest"];
export const TEST_LOADERS = [
  "importActual",
  "importMock",
  "requireActual",
  "requireMock",
];

export const RETURNED_TO_MOCK = "vi.mock";

export const MOCKS = ["mock", "doMock"];

const isPath = (node: Expression | undefined): node is StringLiteral =>
  node?.type === "Literal" && typeof node.value === "string";

function argumentsOf(
  { callee, arguments: passed }: CallExpression,
  names: readonly string[],
  objects: readonly string[] = TEST_OBJECTS,
): Expression[] {
  return callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    objects.includes(callee.object.name) &&
    names.includes(callee.property.name)
    ? passed.filter((argument) => argument.type !== "SpreadElement")
    : [];
}

export interface Mock {
  path: string;
  end: number;
  loaderName?: string;
  unreadLoader?: number | undefined;
}

export interface TestLoad {
  path: string;
  start: number;
  isPromise: boolean;
  ownMock: Mock | undefined;
}

export const findOwnMock = (
  mocks: readonly Mock[],
  path: string,
  start: number,
): Mock | undefined =>
  mocks.find((mock) => mock.path === path && start < mock.end);

export function testLoadOf(
  call: CallExpression,
  mocks: readonly Mock[],
): TestLoad | undefined {
  const { callee, start } = call;
  if (callee.type === "Identifier") {
    const ownMock = mocks.findLast(
      ({ loaderName, end }) => loaderName === callee.name && start < end,
    );
    return ownMock && { path: ownMock.path, start, isPromise: true, ownMock };
  }
  const [path] = argumentsOf(call, TEST_LOADERS);
  if (!isPath(path)) return undefined;
  return {
    path: path.value,
    start: path.start,
    isPromise:
      callee.type === "MemberExpression" &&
      callee.property.type === "Identifier" &&
      callee.property.name.startsWith("import"),
    ownMock: findOwnMock(mocks, path.value, path.start),
  };
}

export function testLoadIn(
  value: Expression,
  mocks: readonly Mock[],
): TestLoad | undefined {
  const call = value.type === "AwaitExpression" ? value.argument : value;
  return call.type === "CallExpression" ? testLoadOf(call, mocks) : undefined;
}

/** External: Vitest gives the factory a loader of the original. https://vitest.dev/api/vi.html#vi-mock */
export function mockOf(call: CallExpression): Mock | undefined {
  const [module] = argumentsOf(call, MOCKS);
  const path = module?.type === "ImportExpression" ? module.source : module;
  if (!isPath(path)) return undefined;
  const mock = { path: path.value, end: call.end };
  const [, factory] = argumentsOf(call, MOCKS, ["vi", "vitest"]);
  if (!factory || factory.type === "ObjectExpression") return mock;
  if (
    factory.type !== "ArrowFunctionExpression" &&
    factory.type !== "FunctionExpression"
  ) {
    return { ...mock, unreadLoader: factory.start };
  }
  const [loader] = factory.params;
  return loader?.type === "Identifier"
    ? { ...mock, loaderName: loader.name, unreadLoader: loader.start }
    : mock;
}
