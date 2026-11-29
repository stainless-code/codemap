/**
 * EventEmitter dispatch substrate: `.on` / `.addListener` / `.once` /
 * `.prependListener` registrations plus `.emit` sites whose receiver and
 * event name are statically known.
 *
 * `synthesizeCallbackCalls` joins these rows into heuristic call edges when
 * `synthesis.heuristicCalls` is on. Recording is deliberately narrow: a row
 * needs a flattened receiver path (`bus`, `this.events`, `app.bus`), an event
 * name that is a string literal (including substitution-free template
 * literals) or a `const` with a string-literal initializer *visible from the
 * call site's scope*, and — for registrations — a handler that is an
 * identifier bound to a function-shaped declaration / import, or an inline
 * function. Everything dynamic is dropped so the synthesis join cannot
 * invent edges.
 *
 * Every row also carries a scope-qualified `receiver_key`: same-file joins use
 * it so `this.events` in two classes, or a local `emitter` in two functions,
 * are distinct emitters. `receiver_import` names the imported binding when
 * the receiver root is a module-scope import, which is the only cross-file
 * identity (a shadowing local never matches).
 */

import { offsetToLine } from "./offsets";
import type { ExtractContext, TierExtractor } from "./types";

const REGISTRATION_METHODS = new Set([
  "on",
  "addListener",
  "once",
  "prependListener",
]);

/** Declaration kinds that can hold a callable value (handler identifiers). */
const CALLABLE_KINDS = new Set(["function", "const", "let", "var"]);

/**
 * Type-space declarations do not shadow a runtime binding of the same name
 * (`type EVENT = "x"` next to `const EVENT = "y"`), and class members are not
 * bare identifiers — both are ignored by the lexical resolution below.
 */
const NON_VALUE_KINDS = new Set([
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

export interface ParsedEventedCall {
  file_path: string;
  method: EventedCallMethod;
  /** Flattened callee receiver path: `bus`, `this.events`, `app.bus`. */
  receiver: string;
  /**
   * Scope-qualified receiver identity for same-file joins:
   * `local:<declScopeId>:<root><path>`, `import:<root><path>`,
   * `global:<root><path>`, or `this@class:<classScopeId><path>`.
   */
  receiver_key: string;
  /**
   * Local name of the module import the receiver root binds to, when the
   * receiver is a bare imported binding. `null` for locals, globals,
   * member-path receivers and shadowing bindings.
   */
  receiver_import: string | null;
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
  /** `const NAME = "literal"` initializers keyed `<scopeLocalId>\0<name>`. */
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

/**
 * Lexical resolution over the rows this walk already produced. Symbols carry
 * the scope they are *declared* in (`scope_local_id`) and scopes carry their
 * parent, so a name resolves to the nearest declaration on the enclosing
 * scope chain — exactly the shadowing JavaScript applies.
 */
function createResolver(ctx: ExtractContext) {
  const recorded = ctx.scopes.getRecorded();
  const parentOf = (scopeId: number): number | null =>
    recorded[scopeId]?.parent_local_id ?? null;

  // name -> (declaring scope local id -> symbol kind). First declaration in a
  // scope wins: a `var` re-declaration after a parameter keeps the parameter.
  const declarations = new Map<string, Map<number, string>>();
  // Constructor parameters are filed at the class scope by `symbols.ts`, but
  // they bind only inside the constructor body — a sibling method sees the
  // module binding of the same name. Keyed `<classScopeId>\0<name>`.
  const constructorParams = new Set<string>();
  for (const symbol of ctx.symbols) {
    if (NON_VALUE_KINDS.has(symbol.kind)) continue;
    const scopeId = symbol.scope_local_id ?? 0;
    if (symbol.kind === "param" && recorded[scopeId]?.kind === "class") {
      constructorParams.add(`${scopeId}\0${symbol.name}`);
    }
    let perScope = declarations.get(symbol.name);
    if (!perScope) {
      perScope = new Map();
      declarations.set(symbol.name, perScope);
    }
    if (!perScope.has(scopeId)) perScope.set(scopeId, symbol.kind);
  }

  // Imports bind at module scope only, so they are the fallback once the
  // scope chain finds no local declaration of the name.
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
    let inConstructor = false;
    while (scopeId !== null) {
      const scope = recorded[scopeId];
      if (
        scope?.kind === "method" &&
        scope.owner_symbol_name === "constructor"
      ) {
        inConstructor = true;
      }
      // Outside the constructor body its parameters are not in scope, so the
      // name falls through to the enclosing (module) binding.
      if (!inConstructor && constructorParams.has(`${scopeId}\0${name}`)) {
        scopeId = parentOf(scopeId);
        continue;
      }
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
  ): { key: string; importName: string | null } => {
    const receiver = row.receiver;
    if (receiver === "this" || receiver.startsWith("this.")) {
      const suffix = receiver.slice("this".length);
      const classId = enclosingClass(row.scope_local_id);
      const base =
        classId === null
          ? `this@scope:${row.scope_local_id}`
          : `this@class:${classId}`;
      return { key: `${base}${suffix}`, importName: null };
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
      // Member paths over an import stay same-file only: the suffix would be
      // ambiguous across modules without resolving the imported type.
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
      // Only `const` bindings resolve: a reassignable `let` / `var` could hold
      // a different value at the call site.
      VariableDeclaration(node: any) {
        if (node.kind !== "const") return;
        const scopeId = scopes.currentLocalId();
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
        // Identifiers resolve in `finalize` — the binding may be declared
        // later in the file, and shadowing depends on the final scope table.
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
          caller_scope:
            callerName === "<module>" ? callerName : scopes.currentScope(),
          line_start: lineStart,
          column_start: property.start - lineStartOffset,
          column_end: property.end - lineStartOffset,
          scope_local_id: scopes.currentLocalId(),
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
    // Files without a single emitter call site (the overwhelming majority)
    // must not pay for the scope/binding index.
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
