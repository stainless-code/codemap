import { offsetToLine } from "./offsets";
import type { ExtractContext, TierExtractor } from "./types";

const REGISTRATION_METHODS = new Set([
  "on",
  "addListener",
  "once",
  "prependListener",
]);

const CALLABLE_KINDS = new Set(["function", "const", "let", "var"]);

const KINDS_THAT_SHADOW_NO_VALUE = new Set([
  "type",
  "interface",
  "type-param",
  "method",
  "property",
  "getter",
  "setter",
  "constructor",
]);

export type EventedCallMethod =
  | "on"
  | "addListener"
  | "once"
  | "prependListener"
  | "emit";

export type EventedHandlerKind = "identifier" | "inline";

export type ReceiverKey =
  | `local:${number}:${string}`
  | `import:${string}`
  | `global:${string}`
  | `this@class:${number}${string}`
  | `this@scope:${number}${string}`;

export interface ParsedEventedCall {
  file_path: string;
  method: EventedCallMethod;
  receiver: string;
  receiver_key: ReceiverKey | "";
  receiver_import: string | null;
  event_name: string;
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
  constants: Map<string, string>;
  pending: PendingEventName[];
}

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

function receiverPath(node: any): string | null {
  const current = unwrapExpression(node);
  if (!current) return null;
  if (current.type === "Identifier") return current.name;
  if (current.type === "ThisExpression") return "this";
  if (current.type !== "MemberExpression" || current.computed) return null;
  const property = current.property;
  if (!property) return null;
  const base = receiverPath(current.object);
  if (!base) return null;
  if (property.type === "PrivateIdentifier") return `${base}.#${property.name}`;
  if (property.type === "Identifier") return `${base}.${property.name}`;
  return null;
}

function handlerFromArgument(
  node: any,
): { name: string | null; kind: EventedHandlerKind } | null {
  const current = unwrapExpression(node);
  if (!current) return null;
  if (current.type === "Identifier")
    return { name: current.name, kind: "identifier" };
  if (
    current.type === "ArrowFunctionExpression" ||
    current.type === "FunctionExpression"
  ) {
    return { name: null, kind: "inline" };
  }
  return null;
}

function isEventedMethod(name: string): name is EventedCallMethod {
  return name === "emit" || REGISTRATION_METHODS.has(name);
}

function createResolver(ctx: ExtractContext) {
  const recorded = ctx.scopes.getRecorded();
  const parentOf = (scopeId: number): number | null =>
    recorded[scopeId]?.parent_local_id ?? null;

  const declarations = new Map<string, Map<number, string>>();
  for (const symbol of ctx.symbols) {
    if (KINDS_THAT_SHADOW_NO_VALUE.has(symbol.kind)) continue;
    const scopeId = symbol.scope_local_id ?? 0;
    let perScope = declarations.get(symbol.name);
    if (!perScope) {
      perScope = new Map();
      declarations.set(symbol.name, perScope);
    }
    if (!perScope.has(scopeId)) perScope.set(scopeId, symbol.kind);
  }

  const imports = new Map<string, string>();
  for (const specifier of ctx.importSpecifiers) {
    if (specifier.is_type_only) continue;
    if (specifier.kind !== "named" && specifier.kind !== "default") continue;
    if (!specifier.local_name) continue;
    imports.set(specifier.local_name, specifier.kind);
  }

  const declaration = (
    name: string,
    fromScopeId: number,
  ): { scopeId: number; kind: string } | null => {
    let scopeId: number | null = fromScopeId;
    while (scopeId !== null) {
      const kind = declarations.get(name)?.get(scopeId);
      if (kind) return { scopeId, kind };
      scopeId = parentOf(scopeId);
    }
    return null;
  };

  const enclosingClass = (fromScopeId: number): number | null => {
    let scopeId: number | null = fromScopeId;
    while (scopeId !== null) {
      if (recorded[scopeId]?.kind === "class") return scopeId;
      scopeId = parentOf(scopeId);
    }
    return null;
  };

  const receiverIdentity = (
    row: ParsedEventedCall,
  ): { key: ReceiverKey; importName: string | null } => {
    const receiver = row.receiver;
    if (receiver === "this" || receiver.startsWith("this.")) {
      const suffix = receiver.slice("this".length);
      const classId = enclosingClass(row.scope_local_id);
      const key: ReceiverKey =
        classId === null
          ? `this@scope:${row.scope_local_id}${suffix}`
          : `this@class:${classId}${suffix}`;
      return { key, importName: null };
    }
    const dot = receiver.indexOf(".");
    const root = dot === -1 ? receiver : receiver.slice(0, dot);
    const suffix = dot === -1 ? "" : receiver.slice(dot);
    const decl = declaration(root, row.scope_local_id);
    if (decl) {
      return {
        key: `local:${decl.scopeId}:${root}${suffix}`,
        importName: null,
      };
    }
    if (imports.has(root)) {
      return {
        key: `import:${root}${suffix}`,
        importName: suffix === "" ? root : null,
      };
    }
    return { key: `global:${root}${suffix}`, importName: null };
  };

  const handlerResolves = (name: string, fromScopeId: number): boolean => {
    const decl = declaration(name, fromScopeId);
    if (decl) return CALLABLE_KINDS.has(decl.kind);
    return imports.has(name);
  };

  return { declaration, receiverIdentity, handlerResolves };
}

export const eventedCallsExtractor: TierExtractor = {
  tierId: "evented-calls",
  register(visitor, ctx) {
    const { relPath, lineMap, scopes } = ctx;
    const state: EventedCallsFileState = { constants: new Map(), pending: [] };
    FILE_STATE.set(ctx, state);

    Object.assign(visitor, {
      VariableDeclaration(node: any) {
        if (node.kind !== "const") return;
        const scopeId = scopes.declarationScopeId();
        for (const declarator of node.declarations ?? []) {
          const id = declarator.id;
          if (id?.type !== "Identifier") continue;
          const value = staticString(declarator.init);
          if (value != null)
            state.constants.set(`${scopeId}\0${id.name}`, value);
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
        if (literal == null && identifier == null) return;

        const lineStart = offsetToLine(lineMap, property.start);
        const lineStartOffset = lineMap[lineStart - 1] ?? 0;
        const callerName = scopes.currentCallerName();
        const row: ParsedEventedCall = {
          file_path: relPath,
          method,
          receiver,
          receiver_key: "",
          receiver_import: null,
          event_name: literal ?? "",
          handler_name: handler?.name ?? null,
          handler_kind: handler?.kind ?? null,
          caller_name: callerName,
          caller_scope: scopes.scopePath() || "<module>",
          line_start: lineStart,
          column_start: property.start - lineStartOffset,
          column_end: property.end - lineStartOffset,
          scope_local_id: scopes.declarationScopeId(),
        };
        ctx.eventedCalls.push(row);
        if (literal == null && identifier != null) {
          state.pending.push({ row, identifier });
        }
      },
    });
  },
  finalize(ctx) {
    const state = FILE_STATE.get(ctx);
    if (!state || ctx.eventedCalls.length === 0) return;
    const { declaration, receiverIdentity, handlerResolves } =
      createResolver(ctx);

    const pendingIdentifier = new Map<ParsedEventedCall, string>();
    for (const { row, identifier } of state.pending) {
      pendingIdentifier.set(row, identifier);
    }

    const drop = new Set<ParsedEventedCall>();
    for (const row of ctx.eventedCalls) {
      const identity = receiverIdentity(row);
      row.receiver_key = identity.key;
      row.receiver_import = identity.importName;

      if (
        row.handler_kind === "identifier" &&
        row.handler_name !== null &&
        !handlerResolves(row.handler_name, row.scope_local_id)
      ) {
        drop.add(row);
        continue;
      }

      const identifier = pendingIdentifier.get(row);
      if (identifier === undefined) continue;
      const decl = declaration(identifier, row.scope_local_id);
      const value =
        decl && decl.kind === "const"
          ? state.constants.get(`${decl.scopeId}\0${identifier}`)
          : undefined;
      if (value == null) drop.add(row);
      else row.event_name = value;
    }

    if (drop.size === 0) return;
    for (let i = ctx.eventedCalls.length - 1; i >= 0; i--) {
      const row = ctx.eventedCalls[i];
      if (row && drop.has(row)) ctx.eventedCalls.splice(i, 1);
    }
  },
};
