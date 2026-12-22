/**
 * Calls are deduped by lexical scope ID, callee name, and call kind per file.
 * The CallExpression handler is chained with hook detection in
 * `componentsExtractor`.
 *
 * Per [R.6]: `line_start` / `column_*` record the callee **identifier
 * token** position (`foo` in `foo()`; `.property` in `obj.property()`),
 * NOT the surrounding `CallExpression`.
 */

import type {
  CallExpression,
  Expression,
  NewExpression,
  VisitorObject,
} from "oxc-parser";

import { buildJsDocIndex } from "./jsdoc";
import { offsetToLine } from "./offsets";
import { pushParams } from "./params";
import type { TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

function argsCount(
  args: readonly { type?: string }[] | undefined,
): number | null {
  if (!args?.length) return 0;
  if (args.some((a) => a.type === "SpreadElement")) return null;
  return args.length;
}

function calleeFromNode(callee: Expression): {
  calleeName: string | null;
  tokenStart: number | undefined;
  tokenEnd: number | undefined;
  isMethodCall: boolean;
} {
  let calleeName: string | null = null;
  let tokenStart: number | undefined;
  let tokenEnd: number | undefined;
  let isMethodCall = false;

  if (callee?.type === "Identifier") {
    calleeName = callee.name;
    tokenStart = callee.start;
    tokenEnd = callee.end;
  } else if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.name
  ) {
    isMethodCall = true;
    const segments: string[] = [callee.property.name];
    let cursor: Expression = callee.object;
    while (
      cursor?.type === "MemberExpression" &&
      !cursor.computed &&
      cursor.property?.name
    ) {
      segments.unshift(cursor.property.name);
      cursor = cursor.object;
    }
    if (cursor?.type === "Identifier") {
      segments.unshift(cursor.name);
      calleeName = segments.join(".");
    } else if (cursor?.type === "ThisExpression") {
      segments.unshift("this");
      calleeName = segments.join(".");
    }
    tokenStart = callee.property.start;
    tokenEnd = callee.property.end;
  }

  return { calleeName, tokenStart, tokenEnd, isMethodCall };
}

function isOptionalChain(
  node: CallExpression | NewExpression,
  callee: Expression,
): boolean {
  return Boolean(
    ("optional" in node && node.optional) ||
    ("optional" in callee && callee.optional),
  );
}

function isOptionalMember(callee: Expression): boolean {
  return callee.type === "MemberExpression" && Boolean(callee.optional);
}

export const callsExtractor: TierExtractor = {
  tierId: "calls",
  register(visitor, ctx) {
    const { scopes, calls, relPath, lineMap } = ctx;
    const seenCalls = new Set<string>();
    const anonymousExpressions = new WeakSet<object>();
    const jsDocComments = buildJsDocIndex(ctx.comments);
    const knownSymbolNames = new Set<string>();
    let knownSymbolCount = 0;
    const refreshKnownSymbolNames = (): void => {
      for (; knownSymbolCount < ctx.symbols.length; knownSymbolCount++) {
        const symbol = ctx.symbols[knownSymbolCount]!;
        if (
          symbol.kind === "function" ||
          symbol.kind === "const" ||
          symbol.kind === "let" ||
          symbol.kind === "var" ||
          symbol.kind === "class"
        ) {
          knownSymbolNames.add(symbol.name);
        }
      }
    };

    const recordCall = (
      node: CallExpression | NewExpression,
      callee: Expression,
      args: readonly { type?: string }[] | undefined,
      isConstructorCall: boolean,
    ) => {
      const { calleeName, tokenStart, tokenEnd, isMethodCall } =
        calleeFromNode(callee);
      if (calleeName && tokenStart !== undefined && tokenEnd !== undefined) {
        const callKind = isConstructorCall ? "new" : "call";
        const key = `${scopes.currentLocalId()}>>${calleeName}>>${callKind}`;
        if (!seenCalls.has(key)) {
          seenCalls.add(key);
          const caller = scopes.currentCallerName();
          const callerScope = scopes.currentScope() || "<module>";
          const lineStart = offsetToLine(lineMap, tokenStart);
          const lineStartOffset = lineMap[lineStart - 1]!;
          calls.push({
            file_path: relPath,
            caller_name: caller,
            caller_scope: callerScope,
            callee_name: calleeName,
            line_start: lineStart,
            column_start: tokenStart - lineStartOffset,
            column_end: tokenEnd - lineStartOffset,
            args_count: argsCount(args),
            is_method_call: isMethodCall ? 1 : 0,
            is_constructor_call: isConstructorCall ? 1 : 0,
            is_optional_chain: isOptionalChain(node, callee) ? 1 : 0,
            is_optional_member: isOptionalMember(callee) ? 1 : 0,
            provenance: "ast",
          });
        }
      }
    };

    Object.assign(visitor, {
      FunctionExpression(node: VisitorNode<"FunctionExpression">) {
        if (
          ctx.declaratorArrowScopes.has(node) ||
          ctx.claimedScopeNodes.has(node)
        )
          return;
        anonymousExpressions.add(node);
        refreshKnownSymbolNames();
        const feName = node.id?.name;
        scopes.push(
          feName && knownSymbolNames.has(feName) ? feName : "",
          "function",
          offsetToLine(lineMap, node.start),
          offsetToLine(lineMap, node.end),
        );
        pushParams(
          node.params,
          scopes.currentLocalId(),
          null,
          ctx,
          jsDocComments,
          ctx.source,
        );
      },
      "FunctionExpression:exit"(node: VisitorNode<"FunctionExpression:exit">) {
        if (anonymousExpressions.has(node)) scopes.pop();
      },
      CallExpression(node: VisitorNode<"CallExpression">) {
        recordCall(node, node.callee, node.arguments, false);
      },
      NewExpression(node: VisitorNode<"NewExpression">) {
        recordCall(node, node.callee, node.arguments, true);
      },
    });
  },
};
