import type {
  CallExpression,
  Expression,
  NewExpression,
  VisitorObject,
} from "oxc-parser";

import { buildJsDocIndex } from "./jsdoc";
import { hasOpenKey, keyInBrackets } from "./member-key";
import { offsetToLine } from "./offsets";
import { pushParams } from "./params";
import type { TierExtractor } from "./types";
import { namesHere, valueTypeOf } from "./value-types";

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
    if (callee.type !== "MemberExpression") return "*()";
    const name = callee.computed
      ? keyInBrackets(callee)?.name
      : callee.property.name;
    return `${name ?? "*"}()`;
  }
  return "*";
}

const NAMED_ROOTS = new Set(["Identifier", "ThisExpression", "Super"]);

function pathTo(expression: Expression): { path: string; isInName: boolean } {
  const names: string[] = [];
  let cursor = unwrap(expression);
  let isInName = true;
  while (cursor.type === "MemberExpression") {
    const name = cursor.computed
      ? keyInBrackets(cursor)?.name
      : cursor.property.name;
    if (!name) break;
    names.unshift(name);
    isInName &&= cursor.property.type !== "PrivateIdentifier";
    cursor = unwrap(cursor.object);
  }
  return {
    path: [receiverName(cursor), ...names].join("."),
    isInName: isInName && NAMED_ROOTS.has(cursor.type),
  };
}

function calleeFromNode(expression: Expression): {
  calleeName: string | null;
  tokenStart: number | undefined;
  tokenEnd: number | undefined;
  isMethodCall: boolean;
  receiverNotInName?: Expression | undefined;
} {
  const callee = unwrap(expression);
  let calleeName: string | null = null;
  let tokenStart: number | undefined;
  let tokenEnd: number | undefined;
  let isMethodCall = false;
  let receiverNotInName: Expression | undefined;

  if (callee?.type === "Identifier") {
    calleeName = callee.name;
    tokenStart = callee.start;
    tokenEnd = callee.end;
  } else if (callee?.type === "MemberExpression") {
    const { computed, property } = callee;
    const key = computed ? keyInBrackets(callee) : property;
    const { path, isInName } = pathTo(callee.object);
    isMethodCall = true;
    if (key?.name) {
      calleeName = `${path}.${key.name}`;
      tokenStart = key.start;
      tokenEnd = key.end;
      if (!isInName) receiverNotInName = callee.object;
    } else if (hasOpenKey(callee)) {
      calleeName = `${path}[${property.type === "Identifier" ? property.name : "*"}]`;
      tokenStart = property.start;
      tokenEnd = property.end;
      receiverNotInName = callee.object;
    }
  }

  return {
    calleeName,
    tokenStart,
    tokenEnd,
    isMethodCall,
    receiverNotInName,
  };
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
      const {
        calleeName,
        tokenStart,
        tokenEnd,
        isMethodCall,
        receiverNotInName,
      } = calleeFromNode(callee);
      if (calleeName && tokenStart !== undefined && tokenEnd !== undefined) {
        const caller = scopes.currentCallerName();
        const callerScope = scopes.scopePath() || "<module>";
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
          scope_local_id: scopes.lookupScopeId(),
          this_class: /^(this|super)\./.test(calleeName)
            ? ctx.thisClass.current()
            : undefined,
          receiver_type:
            receiverNotInName && valueTypeOf(receiverNotInName, namesHere(ctx)),
        });
      }
    };

    Object.assign(visitor, {
      FunctionExpression(node: VisitorNode<"FunctionExpression">) {
        if (ctx.namedFunctions.has(node) || ctx.nodesWithPushedScope.has(node))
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
          scopes.declarationScopeId(),
          null,
          ctx,
          jsDocComments,
          ctx.source,
        );
      },
      "FunctionExpression:exit"(node: VisitorNode<"FunctionExpression:exit">) {
        if (anonymousExpressions.has(node)) scopes.pop(node.id?.name);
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
