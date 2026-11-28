/**
 * Operational signal extractor: every console.* / debugger / throw /
 * process.env access becomes a queryable row. Powers leftover-console,
 * debugger-shipped, env-var audits, and panic-point inventories.
 *
 * Throw expression text is the raw source slice — keeps strings and
 * `new Error(...)` distinguishable without re-stringifying the AST.
 */

import type { Expression, VisitorObject } from "oxc-parser";

import { offsetToLine } from "./offsets";
import type { ExtractContext, TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

function isProcessEnv(node: Expression | null | undefined): boolean {
  return (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.object?.type === "Identifier" &&
    node.object?.name === "process" &&
    node.property?.type === "Identifier" &&
    node.property?.name === "env"
  );
}

export const runtimeMarkersExtractor: TierExtractor = {
  tierId: "runtime-markers",
  register(visitor, ctx: ExtractContext) {
    const { relPath, lineMap, source, scopes } = ctx;
    const out = ctx.runtimeMarkers;

    function emit(
      kind: "console" | "debugger" | "throw" | "process-env",
      start: number,
      end: number,
      detail: string | null,
    ) {
      const lineStart = offsetToLine(lineMap, start);
      const lineStartOffset = lineMap[lineStart - 1] ?? 0;
      out.push({
        file_path: relPath,
        kind,
        line_start: lineStart,
        column_start: start - lineStartOffset,
        column_end: end - lineStartOffset,
        detail,
        scope_local_id: scopes.currentLocalId(),
      });
    }

    Object.assign(visitor, {
      // console.<method>(...)
      CallExpression(node: VisitorNode<"CallExpression">) {
        const callee = node.callee;
        if (
          callee?.type === "MemberExpression" &&
          !callee.computed &&
          callee.object?.type === "Identifier" &&
          callee.object.name === "console" &&
          callee.property?.type === "Identifier"
        ) {
          emit("console", callee.start, callee.end, callee.property.name);
        }
      },
      DebuggerStatement(node: VisitorNode<"DebuggerStatement">) {
        emit("debugger", node.start, node.end, null);
      },
      ThrowStatement(node: VisitorNode<"ThrowStatement">) {
        const arg = node.argument;
        const text = arg ? source.slice(arg.start, arg.end) : null;
        // Truncate long throw expressions — keep audit rows readable.
        const detail =
          text && text.length > 200 ? text.slice(0, 197) + "..." : text;
        emit("throw", node.start, node.end, detail);
      },
      // process.env.X — emit the MemberExpression's outer (process.env.X),
      // detail is X. `process.env` bare without `.X` is a less common
      // pattern (object iteration) — caught by the inner check.
      VariableDeclarator(node: VisitorNode<"VariableDeclarator">) {
        const init = node.init;
        if (init && isProcessEnv(init)) {
          emit("process-env", init.start, init.end, null);
        }
      },
      MemberExpression(node: VisitorNode<"MemberExpression">) {
        if (
          isProcessEnv(node.object) &&
          !node.computed &&
          node.property?.type === "Identifier"
        ) {
          emit(
            "process-env",
            node.object.start,
            node.property.end,
            node.property.name,
          );
          return;
        }
        if (
          isProcessEnv(node.object) &&
          node.computed &&
          node.property?.type === "Literal" &&
          typeof node.property.value === "string"
        ) {
          emit("process-env", node.start, node.end, node.property.value);
        }
      },
    });
  },
};
