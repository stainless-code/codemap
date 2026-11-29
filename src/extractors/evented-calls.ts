/**
 * EventEmitter dispatch substrate: `.on` / `.addListener` / `.once` /
 * `.prependListener` registrations plus `.emit` sites whose receiver and
 * event name are statically known.
 *
 * `synthesizeCallbackCalls` joins these rows into heuristic call edges when
 * `synthesis.heuristicCalls` is on. Recording is deliberately narrow: a row
 * needs a flattened receiver path (`bus`, `this.events`, `app.bus`), an event
 * name that is a string literal (including substitution-free template
 * literals) or a same-file `const` with a string-literal initializer, and —
 * for registrations — a handler that is either an identifier or an inline
 * function. Everything dynamic is dropped so the synthesis join cannot
 * invent edges.
 */

import { offsetToLine } from "./offsets";
import type { ExtractContext, TierExtractor } from "./types";

const REGISTRATION_METHODS = new Set([
  "on",
  "addListener",
  "once",
  "prependListener",
]);

export type EventedCallMethod =
  | "on"
  | "addListener"
  | "once"
  | "prependListener"
  | "emit";

export type EventedHandlerKind = "identifier" | "inline";

export interface ParsedEventedCall {
  file_path: string;
  method: EventedCallMethod;
  /** Flattened callee receiver path: `bus`, `this.events`, `app.bus`. */
  receiver: string;
  event_name: string;
  /** Handler identifier for `identifier`; NULL for inline functions. */
  handler_name: string | null;
  handler_kind: EventedHandlerKind | null;
  caller_name: string;
  caller_scope: string;
  line_start: number;
  column_start: number;
  column_end: number;
  scope_local_id: number;
}

interface PendingEventName {
  row: ParsedEventedCall;
  identifier: string;
}

interface EventedCallsFileState {
  /** `const NAME = "literal"` bindings seen so far in this file. */
  constants: Map<string, string>;
  /** Rows whose event name is an identifier resolved at `finalize`. */
  pending: PendingEventName[];
}

// Per-file closure state for `finalize` — `register` and `finalize` are
// separate calls on the same extractor object, so the map lives here.
const FILE_STATE = new WeakMap<ExtractContext, EventedCallsFileState>();

function unwrapExpression(node: any): any {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = current.expression;
  }
  return current;
}

/** String literal or substitution-free template literal, else NULL. */
function staticString(node: any): string | null {
  const current = unwrapExpression(node);
  if (!current) return null;
  if (current.type === "Literal" && typeof current.value === "string") {
    return current.value;
  }
  if (
    current.type === "TemplateLiteral" &&
    current.expressions?.length === 0 &&
    current.quasis?.length === 1
  ) {
    return current.quasis[0].value?.cooked ?? null;
  }
  return null;
}

/** Identifier / `this` / non-computed member chain, else NULL. */
function receiverPath(node: any): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "ThisExpression") return "this";
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.property?.type === "Identifier"
  ) {
    const base = receiverPath(node.object);
    return base ? `${base}.${node.property.name}` : null;
  }
  return null;
}

function handlerFromArgument(
  node: any,
): { name: string | null; kind: EventedHandlerKind } | null {
  if (!node) return null;
  if (node.type === "Identifier")
    return { name: node.name, kind: "identifier" };
  if (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression"
  ) {
    return { name: null, kind: "inline" };
  }
  return null;
}

function isEventedMethod(name: string): name is EventedCallMethod {
  return name === "emit" || REGISTRATION_METHODS.has(name);
}

export const eventedCallsExtractor: TierExtractor = {
  tierId: "evented-calls",
  register(visitor, ctx) {
    const { relPath, lineMap, scopes } = ctx;
    const state: EventedCallsFileState = { constants: new Map(), pending: [] };
    FILE_STATE.set(ctx, state);

    Object.assign(visitor, {
      // Only `const` bindings resolve: a reassignable `let` / `var` could hold
      // a different value at the call site.
      VariableDeclaration(node: any) {
        if (node.kind !== "const") return;
        for (const declarator of node.declarations ?? []) {
          const id = declarator.id;
          if (id?.type !== "Identifier") continue;
          const value = staticString(declarator.init);
          if (value != null) state.constants.set(id.name, value);
        }
      },
      CallExpression(node: any) {
        const callee = node.callee;
        if (callee?.type !== "MemberExpression" || callee.computed) return;
        const property = callee.property;
        if (property?.type !== "Identifier") return;
        const method = property.name;
        if (!isEventedMethod(method)) return;
        const receiver = receiverPath(callee.object);
        if (!receiver) return;

        const args: any[] = node.arguments ?? [];
        const first = args[0];
        const handler = method === "emit" ? null : handlerFromArgument(args[1]);
        if (method !== "emit" && !handler) return;

        const literal = staticString(first);
        const identifier =
          literal == null && first?.type === "Identifier"
            ? (first.name as string)
            : null;
        const eventName =
          literal ?? (identifier ? state.constants.get(identifier) : undefined);
        if (eventName == null && identifier == null) return;

        const lineStart = offsetToLine(lineMap, property.start);
        const lineStartOffset = lineMap[lineStart - 1] ?? 0;
        const callerName = scopes.currentCallerName();
        const row: ParsedEventedCall = {
          file_path: relPath,
          method,
          receiver,
          event_name: eventName ?? "",
          handler_name: handler?.name ?? null,
          handler_kind: handler?.kind ?? null,
          caller_name: callerName,
          caller_scope:
            callerName === "<module>" ? callerName : scopes.currentScope(),
          line_start: lineStart,
          column_start: property.start - lineStartOffset,
          column_end: property.end - lineStartOffset,
          scope_local_id: scopes.currentLocalId(),
        };
        ctx.eventedCalls.push(row);
        if (eventName == null && identifier != null) {
          state.pending.push({ row, identifier });
        }
      },
    });
  },
  finalize(ctx) {
    const state = FILE_STATE.get(ctx);
    if (!state || state.pending.length === 0) return;
    const unresolved = new Set<ParsedEventedCall>();
    for (const { row, identifier } of state.pending) {
      const value = state.constants.get(identifier);
      if (value == null) unresolved.add(row);
      else row.event_name = value;
    }
    if (unresolved.size === 0) return;
    for (let i = ctx.eventedCalls.length - 1; i >= 0; i--) {
      const row = ctx.eventedCalls[i];
      if (row && unresolved.has(row)) ctx.eventedCalls.splice(i, 1);
    }
  },
};
