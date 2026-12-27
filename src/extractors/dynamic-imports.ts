import type {
  Argument,
  Expression,
  FunctionBody,
  PrivateIdentifier,
  TSImportType,
  TSType,
  VisitorObject,
} from "oxc-parser";

import type { DynamicImportRow, SymbolRow } from "../db";
import { offsetToLine } from "./offsets";
import {
  findOwnMock,
  mockOf,
  RETURNED_TO_MOCK,
  testLoadIn,
  testLoadOf,
} from "./test-loaders";
import type { TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];
type AsyncFunctionNode =
  | VisitorNode<"FunctionDeclaration">
  | VisitorNode<"FunctionExpression">
  | VisitorNode<"ArrowFunctionExpression">;

function templateOf(
  node: Expression | PrivateIdentifier,
  source: string,
): string | undefined {
  switch (node.type) {
    case "Literal": {
      return typeof node.value === "string" ? node.value : undefined;
    }
    case "TemplateLiteral": {
      return source.slice(node.start + 1, node.end - 1);
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return undefined;
      const sides = [node.left, node.right];
      const texts = sides.map((side) => templateOf(side, source));
      if (texts.every((text) => text === undefined)) return undefined;
      return texts
        .map(
          (text, i) =>
            text ?? `\${${source.slice(sides[i]!.start, sides[i]!.end)}}`,
        )
        .join("");
    }
    default: {
      return undefined;
    }
  }
}

function classifySource(
  source: string,
  src: Argument | undefined,
): {
  source_kind: "literal" | "template" | "expression";
  source_text: string;
} {
  if (src?.type === "Literal" && typeof src.value === "string") {
    return { source_kind: "literal", source_text: src.value };
  }
  const template =
    src && src.type !== "SpreadElement" ? templateOf(src, source) : undefined;
  if (template !== undefined) {
    return { source_kind: "template", source_text: `\`${template}\`` };
  }
  if (src) {
    return {
      source_kind: "expression",
      source_text: source.slice(src.start, src.end),
    };
  }
  return { source_kind: "expression", source_text: "" };
}

function returnedImport(callback: Argument | undefined): number | undefined {
  if (
    callback?.type !== "ArrowFunctionExpression" &&
    callback?.type !== "FunctionExpression"
  ) {
    return undefined;
  }
  let returned: FunctionBody | Expression | null = callback.body;
  if (returned?.type === "BlockStatement") {
    const [only, ...others] = returned.body;
    if (only?.type !== "ReturnStatement" || others.length > 0) return undefined;
    returned = only.argument;
  }
  if (returned?.type === "AwaitExpression") returned = returned.argument;
  return returned?.type === "ImportExpression" ? returned.start : undefined;
}

const mayPickAnExport = (options: Argument | undefined): boolean =>
  options !== undefined &&
  (options.type !== "ObjectExpression" ||
    options.properties.some(
      (option) =>
        option.type !== "Property" ||
        option.computed ||
        (option.key.type === "Identifier" &&
          option.key.name === "resolveComponent"),
    ));

function wholeImport(type: TSType | undefined): TSImportType | undefined {
  const module = type?.type === "TSTypeQuery" ? type.exprName : type;
  return module?.type === "TSImportType" && !module.qualifier
    ? module
    : undefined;
}

function isAsyncFnNode(node: AsyncFunctionNode): boolean {
  return Boolean(node?.async);
}

const KINDS_OF_OWN_REQUIRE = ["const", "function", "let", "param", "var"];

const isOwnRequire = ({ name, kind, value_type }: SymbolRow): boolean =>
  name === "require" &&
  KINDS_OF_OWN_REQUIRE.includes(kind) &&
  value_type?.[0] !== "createRequire";

export const dynamicImportsExtractor: TierExtractor = {
  tierId: "dynamic-imports",
  register(visitor, ctx) {
    const { dynamicImports, relPath, lineMap, source, scopes, mocks } = ctx;
    let asyncDepth = 0;
    const isRequire = ({ callee }: VisitorNode<"CallExpression">): boolean =>
      callee.type === "Identifier" &&
      callee.name === "require" &&
      !ctx.symbols.some(isOwnRequire) &&
      !ctx.importSpecifiers.some(({ local_name }) => local_name === "require");
    const returnedTo = new Map<number, string>();

    const enterAsync = (node: AsyncFunctionNode) => {
      if (isAsyncFnNode(node)) asyncDepth++;
    };
    const exitAsync = (node: AsyncFunctionNode) => {
      if (isAsyncFnNode(node)) asyncDepth--;
    };

    const spreadInOwnMock = new Set<number>();
    const typesTaken = new Map<number, string | undefined>();
    const addLoad = (
      start: number,
      load: Pick<DynamicImportRow, "source_kind" | "source_text"> &
        Partial<Pick<DynamicImportRow, "returned_to" | "type_taken">>,
    ) => {
      const lineStart = offsetToLine(lineMap, start);
      const lineStartOffset = lineMap[lineStart - 1] ?? 0;
      dynamicImports.push({
        file_path: relPath,
        line_start: lineStart,
        column_start: start - lineStartOffset,
        returned_to: null,
        type_taken: null,
        ...load,
        resolved_path: null,
        in_async_fn: asyncDepth > 0 ? 1 : 0,
        scope_local_id: scopes.declarationScopeId(),
      });
    };

    Object.assign(visitor, {
      FunctionDeclaration: enterAsync,
      "FunctionDeclaration:exit": exitAsync,
      FunctionExpression: enterAsync,
      "FunctionExpression:exit": exitAsync,
      ArrowFunctionExpression: enterAsync,
      "ArrowFunctionExpression:exit": exitAsync,
      MethodDefinition(node: VisitorNode<"MethodDefinition">) {
        enterAsync(node.value);
      },
      "MethodDefinition:exit"(node: VisitorNode<"MethodDefinition:exit">) {
        exitAsync(node.value);
      },

      CallExpression(node: VisitorNode<"CallExpression">) {
        const [callback, options] = node.arguments;
        if (callback && options === undefined && isRequire(node)) {
          const path = classifySource(source, callback);
          if (path.source_kind !== "literal") addLoad(callback.start, path);
          return;
        }
        const returned = returnedImport(callback);
        if (returned !== undefined && !mayPickAnExport(options)) {
          const { start, end } = node.callee;
          returnedTo.set(returned, source.slice(start, end));
        }
        const load = testLoadOf(node, mocks);
        const wholeType = wholeImport(node.typeArguments?.params[0]);
        if (load && wholeType) typesTaken.set(wholeType.start, undefined);
        const mock = mockOf(node);
        if (mock) mocks.push(mock);
        if (load?.ownMock) load.ownMock.unreadLoader = undefined;
        if (!load || spreadInOwnMock.has(load.start)) return;
        addLoad(load.start, {
          source_kind: "literal",
          source_text: load.path,
          returned_to: load.ownMock ? RETURNED_TO_MOCK : null,
        });
      },
      SpreadElement({ argument }: VisitorNode<"SpreadElement">) {
        const load = testLoadIn(argument, mocks);
        if (load?.ownMock) spreadInOwnMock.add(load.start);
      },
      "Program:exit"() {
        for (const { path, unreadLoader } of mocks) {
          if (unreadLoader === undefined) continue;
          addLoad(unreadLoader, {
            source_kind: "literal",
            source_text: path,
            returned_to: RETURNED_TO_MOCK,
          });
        }
      },
      ImportExpression(node: VisitorNode<"ImportExpression">) {
        addLoad(node.source?.start ?? node.start, {
          ...classifySource(source, node.source),
          returned_to: returnedTo.get(node.start) ?? null,
        });
      },
      TSIndexedAccessType(node: VisitorNode<"TSIndexedAccessType">) {
        const module = wholeImport(node.objectType);
        const { indexType } = node;
        if (
          module &&
          indexType.type === "TSLiteralType" &&
          indexType.literal.type === "Literal"
        ) {
          typesTaken.set(module.start, String(indexType.literal.value));
        }
      },
      TSImportType(node: VisitorNode<"TSImportType">) {
        const taken = typesTaken.has(node.start)
          ? typesTaken.get(node.start)
          : node.qualifier
            ? source
                .slice(node.qualifier.start, node.qualifier.end)
                .replaceAll(/\s/g, "")
            : "*";
        const { value: path } = node.source;
        if (taken === undefined) return;
        if (taken === "*" && findOwnMock(mocks, path, node.start)) return;
        addLoad(node.start, {
          source_kind: "type",
          source_text: path,
          type_taken: taken,
        });
      },
    });
  },
};
