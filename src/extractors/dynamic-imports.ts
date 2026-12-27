import type {
  Expression,
  PrivateIdentifier,
  Span,
  TSImportType,
  TSType,
  VisitorObject,
} from "oxc-parser";

import type { DynamicImportRow } from "../db";
import { offsetToLine } from "./offsets";
import { pathOfMock, pathOfTestLoad } from "./test-loaders";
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
  node: VisitorNode<"ImportExpression">,
): {
  source_kind: "literal" | "template" | "expression";
  source_text: string;
} {
  const src = node.source;
  if (src?.type === "Literal" && typeof src.value === "string") {
    return { source_kind: "literal", source_text: src.value };
  }
  const template = src && templateOf(src, source);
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

function wholeImport(type: TSType | undefined): TSImportType | undefined {
  const module = type?.type === "TSTypeQuery" ? type.exprName : type;
  return module?.type === "TSImportType" && !module.qualifier
    ? module
    : undefined;
}

function isAsyncFnNode(node: AsyncFunctionNode): boolean {
  return Boolean(node?.async);
}

export const dynamicImportsExtractor: TierExtractor = {
  tierId: "dynamic-imports",
  register(visitor, ctx) {
    const { dynamicImports, relPath, lineMap, source, scopes } = ctx;
    let asyncDepth = 0;

    const enterAsync = (node: AsyncFunctionNode) => {
      if (isAsyncFnNode(node)) asyncDepth++;
    };
    const exitAsync = (node: AsyncFunctionNode) => {
      if (isAsyncFnNode(node)) asyncDepth--;
    };

    const mocks: { path: string; end: number }[] = [];
    const isHandedBackByMock = (path: string, { start }: Span): boolean =>
      mocks.some((mock) => mock.path === path && start < mock.end);
    const typesTaken = new Map<number, string | undefined>();
    const addLoad = (
      start: number,
      load: Pick<DynamicImportRow, "source_kind" | "source_text">,
      type_taken: string | null = null,
    ) => {
      const lineStart = offsetToLine(lineMap, start);
      const lineStartOffset = lineMap[lineStart - 1] ?? 0;
      dynamicImports.push({
        file_path: relPath,
        line_start: lineStart,
        column_start: start - lineStartOffset,
        ...load,
        resolved_path: null,
        in_async_fn: asyncDepth > 0 ? 1 : 0,
        scope_local_id: scopes.declarationScopeId(),
        type_taken,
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

      ImportExpression(node: VisitorNode<"ImportExpression">) {
        addLoad(node.source?.start ?? node.start, classifySource(source, node));
      },
      CallExpression(node: VisitorNode<"CallExpression">) {
        const load = pathOfTestLoad(node);
        const wholeType = wholeImport(node.typeArguments?.params[0]);
        if (load && wholeType) typesTaken.set(wholeType.start, undefined);
        const mocked = pathOfMock(node);
        if (mocked !== undefined) mocks.push({ path: mocked, end: node.end });
        if (!load || isHandedBackByMock(load.value, load)) return;
        addLoad(load.start, {
          source_kind: "literal",
          source_text: load.value,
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
        const isInOwnMock = taken === "*" && isHandedBackByMock(path, node);
        if (taken === undefined || isInOwnMock) return;
        addLoad(node.start, { source_kind: "type", source_text: path }, taken);
      },
    });
  },
};
