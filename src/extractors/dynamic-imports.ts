import type {
  Argument,
  Expression,
  FunctionBody,
  VisitorObject,
} from "oxc-parser";

import { offsetToLine } from "./offsets";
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

function isAsyncFnNode(node: AsyncFunctionNode): boolean {
  return Boolean(node?.async);
}

export const dynamicImportsExtractor: TierExtractor = {
  tierId: "dynamic-imports",
  register(visitor, ctx) {
    const { dynamicImports, relPath, lineMap, source, scopes } = ctx;
    let asyncDepth = 0;
    const returnedTo = new Map<number, string>();

    const enterAsync = (node: AsyncFunctionNode) => {
      if (isAsyncFnNode(node)) asyncDepth++;
    };
    const exitAsync = (node: AsyncFunctionNode) => {
      if (isAsyncFnNode(node)) asyncDepth--;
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

      CallExpression({
        callee,
        arguments: args,
      }: VisitorNode<"CallExpression">) {
        const [callback, options] = args;
        const loaded = returnedImport(callback);
        if (loaded !== undefined && !mayPickAnExport(options)) {
          returnedTo.set(loaded, source.slice(callee.start, callee.end));
        }
      },
      ImportExpression(node: VisitorNode<"ImportExpression">) {
        const tokenStart = node.source?.start ?? node.start;
        const lineStart = offsetToLine(lineMap, tokenStart);
        const lineStartOffset = lineMap[lineStart - 1] ?? 0;
        const { source_kind, source_text } = classifySource(source, node);
        dynamicImports.push({
          file_path: relPath,
          line_start: lineStart,
          column_start: tokenStart - lineStartOffset,
          source_kind,
          source_text,
          resolved_path: null,
          in_async_fn: asyncDepth > 0 ? 1 : 0,
          scope_local_id: scopes.declarationScopeId(),
          returned_to: returnedTo.get(node.start) ?? null,
        });
      },
    });
  },
};
