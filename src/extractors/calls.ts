/**
 * Every call site gets a row. A receiver that is a result is named by its last
 * call (`get().then`, `new Foo().run`), any other expression is `*`.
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

/** `x!`, `(x)` and `(a?.b)` name what they wrap. */
function unwrap(node: Expression): Expression {
  let cursor = node;
  while (
    cursor.type === "TSNonNullExpression" ||
    cursor.type === "ParenthesizedExpression" ||
    cursor.type === "ChainExpression"
  ) {
    cursor = cursor.expression as Expression;
  }
  return cursor;
}

function receiverName(node: Expression): string {
  if (node.type === "Identifier") return node.name;
  if (node.type === "ThisExpression") return "this";
  if (node.type === "Super") return "super";
  if (node.type === "NewExpression") {
    return node.callee.type === "Identifier"
      ? `new ${node.callee.name}()`
      : "new *()";
  }
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (callee.type === "Identifier") return `${callee.name}()`;
    if (callee.type === "MemberExpression" && !callee.computed) {
      return `${callee.property.name}()`;
    }
    return "*()";
  }
  return "*";
}

function calleeFromNode(expression: Expression): {
  calleeName: string | null;
  tokenStart: number | undefined;
  tokenEnd: number | undefined;
  isMethodCall: boolean;
} {
  const callee = unwrap(expression);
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
    let cursor = unwrap(callee.object);
    while (
      cursor.type === "MemberExpression" &&
      !cursor.computed &&
      cursor.property?.name
    ) {
      segments.unshift(cursor.property.name);
      cursor = unwrap(cursor.object);
    }
    segments.unshift(receiverName(cursor));
    calleeName = segments.join(".");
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
    const anonymousExpressions = new WeakSet<object>();
    const jsDocComments = buildJsDocIndex(ctx.comments);

    const recordCall = (
      node: CallExpression | NewExpression,
      callee: Expression,
      args: readonly { type?: string }[] | undefined,
      isConstructorCall: boolean,
    ) => {
      const { calleeName, tokenStart, tokenEnd, isMethodCall } =
        calleeFromNode(callee);
      if (calleeName && tokenStart !== undefined && tokenEnd !== undefined) {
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
          caller_symbol_index: scopes.currentCallerSymbol(),
          this_class: /^(this|super)\./.test(calleeName)
            ? ctx.thisClass.current()
            : undefined,
        });
      }
    };

    Object.assign(visitor, {
      FunctionExpression(node: VisitorNode<"FunctionExpression">) {
        if (ctx.namedFunctions.has(node) || ctx.claimedScopeNodes.has(node))
          return;
        anonymousExpressions.add(node);
        scopes.push(
          "",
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
