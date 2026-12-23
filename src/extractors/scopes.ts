/**
 * Scope tracker (shared state on `ctx.scopes` per [R.17]) + scopes
 * extractor (pure-scope handlers; symbol-emitting handlers push/pop
 * inline in `symbolsExtractor`). Module scope = `local_id 0`, eagerly
 * inserted; nested pushes increment. See [R.11].
 */

import type { VisitorObject } from "oxc-parser";

import type { ScopeRow } from "../db";
import { buildJsDocIndex } from "./jsdoc";
import { pushDestructuredVars, pushParams, pushTypeParams } from "./params";
import type { NamedFunction, ScopeTracker, TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

function nodeLocationLine(node: unknown, edge: "start" | "end"): number {
  if (!node || typeof node !== "object" || !("loc" in node)) return 0;
  const loc = node.loc;
  if (!loc || typeof loc !== "object") return 0;
  const position = Reflect.get(loc, edge);
  if (!position || typeof position !== "object") return 0;
  const line = Reflect.get(position, "line");
  return typeof line === "number" ? line : 0;
}

/**
 * Name of the nearest enclosing class scope, or NULL when the walk sits inside
 * a class expression (which pushes no class scope) or outside any class.
 */
function enclosingClassName(
  scopes: ScopeTracker,
  fromLocalId: number,
): string | null {
  // A constructor's method scope sits directly in its class scope. A class
  // expression has none, so stop at the direct parent: walking further would
  // attribute its parameters to an unrelated outer class.
  const recorded = scopes.getRecorded();
  const parentId = recorded[fromLocalId]?.parent_local_id ?? null;
  const parent = parentId === null ? undefined : recorded[parentId];
  return parent?.kind === "class" ? parent.owner_symbol_name : null;
}

const CALLER_KINDS = new Set(["function", "arrow", "method", "class"]);

export function createScopeTracker(filePath: string): ScopeTracker {
  let stack: { name: string; localId: number; segment: string }[] = [];
  const members = new Set<number>();
  const symbolOf = new Map<number, number>();
  let scopeStr = "";
  let lexicalParent = 0;
  const recorded: ScopeRow[] = [
    {
      file_path: filePath,
      local_id: 0,
      kind: "module",
      parent_local_id: null,
      line_start: 1,
      line_end: 1, // finalised by `finaliseModule` once the walk completes.
      owner_symbol_name: null,
    },
  ];
  let nextLocalId = 1;

  /** Nearest enclosing scope that can be a caller; 0 for the module. */
  function callerId(): number {
    let localId = stack.at(-1)?.localId ?? 0;
    while (localId !== 0) {
      const { kind, owner_symbol_name, parent_local_id } = recorded[localId]!;
      if (owner_symbol_name && CALLER_KINDS.has(kind)) return localId;
      localId = parent_local_id ?? 0;
    }
    return 0;
  }

  return {
    push(name, kind, lineStart, lineEnd, isMember = false) {
      const parent = stack.at(-1)?.localId ?? lexicalParent;
      const localId = nextLocalId++;
      // Anonymous scopes (callbacks, catch, for body) need a stable token
      // so two sibling anons don't share `caller_scope` and count as one
      // edge in `calls`. Members need one next to their name, because two
      // objects can each hold a `run`.
      let segment = name || `$anon_${localId}`;
      if (isMember) {
        members.add(localId);
        segment = `$member_${localId}.${name}`;
      }
      stack.push({ name, localId, segment });
      scopeStr = scopeStr ? `${scopeStr}.${segment}` : segment;
      recorded.push({
        file_path: filePath,
        local_id: localId,
        kind: kind ?? "function",
        parent_local_id: parent,
        line_start: lineStart ?? 0,
        line_end: lineEnd ?? 0,
        owner_symbol_name: name || null,
      });
    },
    pop() {
      stack.pop();
      scopeStr = stack.map((s) => s.segment).join(".");
    },
    enterModuleRoot() {
      const previousStack = stack;
      const previousScope = scopeStr;
      const previousLexicalParent = lexicalParent;
      lexicalParent = stack.at(-1)?.localId ?? lexicalParent;
      stack = [];
      scopeStr = "";
      return () => {
        stack = previousStack;
        scopeStr = previousScope;
        lexicalParent = previousLexicalParent;
      };
    },
    currentParent() {
      // Skip anonymous scopes (empty-name, e.g. callback arrows) so
      // nested symbols' parent_name still points at the nearest named
      // owner — preserves pre-arrow-scoping semantics for
      // `const foo = () => { const bar = … }` style code.
      for (let i = stack.length - 1; i >= 0; i--) {
        const { name } = stack[i]!;
        if (name) return name;
      }
      return null;
    },
    currentScope() {
      return scopeStr;
    },
    currentCallerName() {
      return recorded[callerId()]!.owner_symbol_name ?? "<module>";
    },
    currentCallerSymbol() {
      return symbolOf.get(callerId());
    },
    setSymbol(symbolIndex) {
      const localId = stack.at(-1)?.localId;
      if (localId !== undefined && symbolIndex !== undefined) {
        symbolOf.set(localId, symbolIndex);
      }
    },
    top() {
      return stack[stack.length - 1]?.name;
    },
    isMember(localId) {
      return members.has(localId);
    },
    currentLocalId() {
      return stack.length ? stack[stack.length - 1]!.localId : 0;
    },
    currentLexicalId() {
      return stack.at(-1)?.localId ?? lexicalParent;
    },
    finaliseModule(lineEnd) {
      recorded[0]!.line_end = lineEnd;
    },
    getRecorded() {
      return recorded;
    },
  };
}

export const scopesExtractor: TierExtractor = {
  tierId: "scopes",
  register(visitor, ctx) {
    const { scopes, comments, source } = ctx;
    const jsDocComments = buildJsDocIndex(comments);
    // Class expressions push no scope, so a constructor's direct parent can be
    // an enclosing class (e.g. `Inner = class { constructor() {} }` in a field
    // initializer). Record the scope each class expression starts in: a
    // constructor whose parent scope is that one belongs to the expression.
    const classExpressionScopes: number[] = [];
    Object.assign(visitor, {
      ClassExpression() {
        classExpressionScopes.push(scopes.currentLocalId());
      },
      "ClassExpression:exit"() {
        classExpressionScopes.pop();
      },
      MethodDefinition(node: VisitorNode<"MethodDefinition">) {
        const name =
          node.key && "name" in node.key && typeof node.key.name === "string"
            ? node.key.name
            : undefined;
        if (!name) return;
        const lineStart = nodeLocationLine(node, "start");
        const lineEnd = nodeLocationLine(node, "end");
        const inClassExpression =
          classExpressionScopes.at(-1) === scopes.currentLocalId();
        scopes.push(name, "method", lineStart, lineEnd);
        scopes.setSymbol(ctx.complexity.getArrowSymbol(node.value));
        ctx.claimedScopeNodes.add(node);
        // Method bodies are FunctionExpression — mark them too so the
        // arrow handler doesn't re-push.
        if (node.value) ctx.claimedScopeNodes.add(node.value);
        if (node.value?.params?.length) {
          // #384: constructor parameters bind inside the constructor body
          // only — parameter properties are reached as `this.x` — so they are
          // filed on the constructor's own method scope, like any other
          // method's parameters. One scope walk then answers bindings and the
          // evented-call resolver alike: a sibling method never sees them and
          // falls through to the module binding of the same name.
          //
          // #395: an overload signature is its own `MethodDefinition` and so
          // pushes its own method scope, which makes an overload set emit one
          // `param` row per signature — for constructors exactly as for
          // ordinary methods. Kept aligned on purpose rather than skipped when
          // `node.value.body == null`: bodyless `declare class` members in
          // `.d.ts` files share that shape and must keep their declared
          // parameters, so the split needs its own decision.
          const isConstructor = node.kind === "constructor";
          const ownerKind = isConstructor
            ? "constructor"
            : node.kind === "get"
              ? "getter"
              : node.kind === "set"
                ? "setter"
                : "method";
          // `function_params` keys a constructor's parameters by its class, so
          // keep that owner name when there is one (class expressions have no
          // class scope, so they report the method name).
          const ownerName =
            isConstructor && !inClassExpression
              ? (enclosingClassName(scopes, scopes.currentLocalId()) ?? name)
              : name;
          pushTypeParams(
            node.value.typeParameters,
            scopes.currentLocalId(),
            name,
            ctx,
          );
          pushParams(
            node.value.params,
            scopes.currentLocalId(),
            ownerName,
            ctx,
            jsDocComments,
            source,
            ownerKind,
          );
        }
      },
      "MethodDefinition:exit"(node: VisitorNode<"MethodDefinition:exit">) {
        const name =
          node.key && "name" in node.key && typeof node.key.name === "string"
            ? node.key.name
            : undefined;
        if (name && scopes.top() === name) {
          scopes.pop();
        }
      },
      // Orphan callback arrows (`arr.map((x) => …)`): push an anonymous
      // scope so params don't collide with the enclosing function's.
      // VariableDeclaration / MethodDefinition / FunctionDeclaration
      // claim their arrows in `claimedScopeNodes` so we don't double-push.
      ArrowFunctionExpression(node: VisitorNode<"ArrowFunctionExpression">) {
        const named = ctx.namedFunctions.get(node);
        if (named !== undefined) {
          enterNamedFunction(node, named, "arrow");
          return;
        }
        if (ctx.claimedScopeNodes.has(node)) return;
        const lineStart = nodeLocationLine(node, "start");
        const lineEnd = nodeLocationLine(node, "end");
        scopes.push("", "arrow", lineStart, lineEnd);
        if (node.params?.length) {
          pushParams(
            node.params,
            scopes.currentLocalId(),
            null,
            ctx,
            jsDocComments,
            source,
          );
        }
      },
      "ArrowFunctionExpression:exit"(
        node: VisitorNode<"ArrowFunctionExpression:exit">,
      ) {
        const named = ctx.namedFunctions.get(node);
        if (named !== undefined) {
          if (scopes.top() === named.name) scopes.pop();
          return;
        }
        if (ctx.claimedScopeNodes.has(node)) return;
        if (scopes.top() === "") scopes.pop();
      },
      FunctionExpression(node: VisitorNode<"FunctionExpression">) {
        const named = ctx.namedFunctions.get(node);
        if (named !== undefined) enterNamedFunction(node, named, "function");
      },
      "FunctionExpression:exit"(node: VisitorNode<"FunctionExpression:exit">) {
        const named = ctx.namedFunctions.get(node);
        if (named !== undefined && scopes.top() === named.name) scopes.pop();
      },
      // `try { … } catch (err) { … }` — `err` is bound in the catch
      // body's own scope. Bindingless `catch { … }` (TS 4.4+) has no
      // param, no symbol needed.
      CatchClause(node: VisitorNode<"CatchClause">) {
        scopes.push(
          "",
          "catch",
          nodeLocationLine(node, "start"),
          nodeLocationLine(node, "end"),
        );
        if (node.param) {
          pushParams(
            [node.param],
            scopes.currentLocalId(),
            null,
            ctx,
            jsDocComments,
            source,
          );
        }
      },
      "CatchClause:exit"() {
        if (scopes.top() === "") scopes.pop();
      },
      // Generic / type-param-bearing types: push a scope so type-params
      // resolve via the standard walk inside the body. Symbol row for
      // the interface itself was emitted by symbolsExtractor at the
      // parent scope (ran first per the EXTRACTORS array order).
      TSInterfaceDeclaration(node: VisitorNode<"TSInterfaceDeclaration">) {
        const name = node.id?.name ?? "";
        scopes.push(
          name,
          "interface",
          nodeLocationLine(node, "start"),
          nodeLocationLine(node, "end"),
        );
        ctx.claimedScopeNodes.add(node);
        pushTypeParams(node.typeParameters, scopes.currentLocalId(), name, ctx);
      },
      "TSInterfaceDeclaration:exit"(
        node: VisitorNode<"TSInterfaceDeclaration:exit">,
      ) {
        const name = node.id?.name;
        if (name && scopes.top() === name) scopes.pop();
        else if (!name && scopes.top() === "") scopes.pop();
      },
      TSTypeAliasDeclaration(node: VisitorNode<"TSTypeAliasDeclaration">) {
        const name = node.id?.name ?? "";
        scopes.push(
          name,
          "type-alias",
          nodeLocationLine(node, "start"),
          nodeLocationLine(node, "end"),
        );
        ctx.claimedScopeNodes.add(node);
        pushTypeParams(node.typeParameters, scopes.currentLocalId(), name, ctx);
      },
      "TSTypeAliasDeclaration:exit"(
        node: VisitorNode<"TSTypeAliasDeclaration:exit">,
      ) {
        const name = node.id?.name;
        if (name && scopes.top() === name) scopes.pop();
        else if (!name && scopes.top() === "") scopes.pop();
      },
      // `for (const x of …)` / `for (const x in …)` — `x` is bound in
      // the for body's own scope. ForStatement (C-style) deferred — its
      // init is a regular VariableDeclaration already handled.
      ForOfStatement(node: VisitorNode<"ForOfStatement">) {
        pushForScope(node);
      },
      "ForOfStatement:exit"() {
        if (scopes.top() === "") scopes.pop();
      },
      ForInStatement(node: VisitorNode<"ForInStatement">) {
        pushForScope(node);
      },
      "ForInStatement:exit"() {
        if (scopes.top() === "") scopes.pop();
      },
    });

    function enterNamedFunction(
      node:
        | VisitorNode<"ArrowFunctionExpression">
        | VisitorNode<"FunctionExpression">,
      { name, lineStart, lineEnd, symbolIndex, memberKind }: NamedFunction,
      kind: "arrow" | "function",
    ) {
      const creator = scopes.currentCallerName();
      const creatorSymbol = scopes.currentCallerSymbol();
      const creatorScope = scopes.currentScope();
      scopes.push(
        name,
        memberKind ? "method" : kind,
        lineStart,
        lineEnd,
        memberKind !== undefined,
      );
      scopes.setSymbol(symbolIndex);
      const localId = scopes.currentLocalId();
      if (memberKind) {
        const symbol = ctx.symbols[symbolIndex]!;
        symbol.scope_local_id = localId;
        if (creator !== "<module>") {
          ctx.calls.push({
            file_path: ctx.relPath,
            caller_name: creator,
            caller_scope: creatorScope,
            callee_name: name,
            line_start: symbol.name_line ?? symbol.line_start,
            column_start: symbol.name_column_start ?? 0,
            column_end: symbol.name_column_end ?? 0,
            provenance: "creates",
            caller_symbol_index: creatorSymbol,
          });
        }
      }
      pushTypeParams(node.typeParameters, localId, name, ctx);
      pushParams(
        node.params,
        localId,
        name,
        ctx,
        jsDocComments,
        source,
        memberKind ?? kind,
      );
    }

    function pushForScope(
      node: VisitorNode<"ForOfStatement"> | VisitorNode<"ForInStatement">,
    ) {
      scopes.push(
        "",
        "for",
        nodeLocationLine(node, "start"),
        nodeLocationLine(node, "end"),
      );
      const left = node.left;
      // VariableDeclaration form: `for (const x of …)` — emit each leaf
      // as a binding at the for-scope. Identifier form: `for (x of …)`
      // is reassignment, not a new binding — skip.
      if (left?.type === "VariableDeclaration") {
        const varKind = left.kind;
        for (const decl of left.declarations ?? []) {
          // walkPattern in pushDestructuredVars handles Identifier,
          // ObjectPattern, ArrayPattern uniformly — and crucially
          // emits `kind = varKind` rather than `"param"`.
          if (
            decl.id?.type === "Identifier" ||
            decl.id?.type === "ObjectPattern" ||
            decl.id?.type === "ArrayPattern"
          ) {
            pushDestructuredVars(
              decl.id,
              scopes.currentLocalId(),
              null,
              varKind,
              ctx,
            );
          }
        }
      }
    }
  },
  finalize(ctx) {
    // Approximate the module's line_end as the max recorded child line —
    // the orchestrator's lineMap length isn't passed to finalize.
    const recorded = ctx.scopes.getRecorded();
    let maxLine = 1;
    for (const r of recorded) {
      if (r.line_end > maxLine) maxLine = r.line_end;
    }
    ctx.scopes.finaliseModule(maxLine);
  },
};
