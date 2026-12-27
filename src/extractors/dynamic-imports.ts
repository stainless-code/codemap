import type { TSImportType, TSType, VisitorObject } from "oxc-parser";

import type { DynamicImportRow } from "../db";
import { offsetToLine } from "./offsets";
import { originalOfMock, pathOfTestLoad } from "./test-loaders";
import type { TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];
type AsyncFunctionNode =
  | VisitorNode<"FunctionDeclaration">
  | VisitorNode<"FunctionExpression">
  | VisitorNode<"ArrowFunctionExpression">;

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
  if (src?.type === "TemplateLiteral") {
    return {
      source_kind: "template",
      source_text: source.slice(src.start, src.end),
    };
  }
  if (src) {
    return {
      source_kind: "expression",
      source_text: source.slice(src.start, src.end),
    };
  }
  return { source_kind: "expression", source_text: "" };
}

function importOfTypeof(type: TSType | undefined): TSImportType | undefined {
  return type?.type === "TSTypeQuery" &&
    type.exprName.type === "TSImportType" &&
    !type.exprName.qualifier
    ? type.exprName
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
        const wholeType = importOfTypeof(node.typeArguments?.params[0]);
        if (load && wholeType) typesTaken.set(wholeType.start, undefined);
        const { path = load?.value, start = load?.start } =
          originalOfMock(node) ?? {};
        if (path === undefined || start === undefined) return;
        addLoad(start, { source_kind: "literal", source_text: path });
      },
      TSIndexedAccessType(node: VisitorNode<"TSIndexedAccessType">) {
        const module = importOfTypeof(node.objectType);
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
        if (taken === undefined) return;
        addLoad(
          node.start,
          { source_kind: "type", source_text: node.source.value },
          taken,
        );
      },
    });
  },
};
