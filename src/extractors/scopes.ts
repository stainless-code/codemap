import type { Span, VisitorObject } from "oxc-parser";

import type { ScopeRow } from "../db";
import { buildJsDocIndex } from "./jsdoc";
import { memberName } from "./member-name";
import { offsetToLine } from "./offsets";
import { pushDestructuredVars, pushParams, pushTypeParams } from "./params";
import type { NamedFunction, ScopeTracker, TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

function enclosingClassName(
  scopes: ScopeTracker,
  fromLocalId: number,
): string | null {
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
  const fieldOfClass = new Map<
    number,
    { name: string; symbolIndex: number; hasFunction: boolean }
  >();
  const fieldOfFunction = new Map<number, string>();
  let scopeStr = "";
  let lexicalParent = 0;
  const recorded: ScopeRow[] = [
    {
      file_path: filePath,
      local_id: 0,
      kind: "module",
      parent_local_id: null,
      line_start: 1,
      line_end: 1,
      owner_symbol_name: null,
    },
  ];
  let nextLocalId = 1;

  function callerId(): number {
    let localId = stack.at(-1)?.localId ?? 0;
    while (localId !== 0) {
      const { kind, owner_symbol_name, parent_local_id } = recorded[localId]!;
      if (fieldOfFunction.has(localId)) return localId;
      if (owner_symbol_name && CALLER_KINDS.has(kind)) return localId;
      localId = parent_local_id ?? 0;
    }
    return 0;
  }

  return {
    push(name, kind, lineStart, lineEnd, isMember = false) {
      const parent = stack.at(-1)?.localId ?? lexicalParent;
      const localId = nextLocalId++;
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
      const field = fieldOfClass.get(parent);
      if (field && !name && (kind === "arrow" || kind === "function")) {
        field.hasFunction = true;
        fieldOfFunction.set(localId, field.name);
        symbolOf.set(localId, field.symbolIndex);
      }
    },
    pop(nameForRowOnly) {
      const closed = stack.pop();
      if (closed && nameForRowOnly) {
        recorded[closed.localId]!.owner_symbol_name = nameForRowOnly;
      }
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
    innermostScopeName() {
      for (let i = stack.length - 1; i >= 0; i--) {
        const { name } = stack[i]!;
        if (name) return name;
      }
      return null;
    },
    scopePath() {
      return scopeStr;
    },
    currentCallerName() {
      const localId = callerId();
      return (
        fieldOfFunction.get(localId) ??
        recorded[localId]!.owner_symbol_name ??
        "<module>"
      );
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
    enterField(name, symbolIndex) {
      fieldOfClass.set(stack.at(-1)!.localId, {
        name,
        symbolIndex,
        hasFunction: false,
      });
    },
    exitField() {
      const classId = stack.at(-1)?.localId ?? 0;
      const field = fieldOfClass.get(classId);
      fieldOfClass.delete(classId);
      return field;
    },
    top() {
      return stack[stack.length - 1]?.name;
    },
    isMemberFunction(localId) {
      return members.has(localId);
    },
    declarationScopeId() {
      return stack.length ? stack[stack.length - 1]!.localId : 0;
    },
    lookupScopeId() {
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
    const { scopes, comments, source, lineMap } = ctx;
    const linesOf = (node: Span) => ({
      start: offsetToLine(lineMap, node.start),
      end: offsetToLine(lineMap, node.end),
    });
    const jsDocComments = buildJsDocIndex(comments);
    Object.assign(visitor, {
      MethodDefinition(node: VisitorNode<"MethodDefinition">) {
        const name = memberName(node.key, node.computed);
        if (!name) return;
        const { start: lineStart, end: lineEnd } = linesOf(node);
        scopes.push(name, "method", lineStart, lineEnd);
        scopes.setSymbol(ctx.complexity.getArrowSymbol(node.value));
        ctx.nodesWithPushedScope.add(node);
        if (node.value) ctx.nodesWithPushedScope.add(node.value);
        if (node.value?.params?.length) {
          const isConstructor = node.kind === "constructor";
          const ownerKind = isConstructor
            ? "constructor"
            : node.kind === "get"
              ? "getter"
              : node.kind === "set"
                ? "setter"
                : "method";
          const ownerName = isConstructor
            ? (enclosingClassName(scopes, scopes.declarationScopeId()) ?? name)
            : name;
          pushTypeParams(
            node.value.typeParameters,
            scopes.declarationScopeId(),
            name,
            ctx,
          );
          pushParams(
            node.value.params,
            scopes.declarationScopeId(),
            ownerName,
            ctx,
            jsDocComments,
            source,
            ownerKind,
          );
        }
      },
      "MethodDefinition:exit"(node: VisitorNode<"MethodDefinition:exit">) {
        const name = memberName(node.key, node.computed);
        if (name && scopes.top() === name) {
          scopes.pop();
        }
      },
      PropertyDefinition: enterFieldValue,
      "Decorator:exit": enterFieldValue,
      "PropertyDefinition:exit"() {
        const field = scopes.exitField();
        if (field?.hasFunction) recordCreation(field.symbolIndex);
      },
      ArrowFunctionExpression(node: VisitorNode<"ArrowFunctionExpression">) {
        const named = ctx.namedFunctions.get(node);
        if (named !== undefined) {
          enterNamedFunction(node, named, "arrow");
          return;
        }
        if (ctx.nodesWithPushedScope.has(node)) return;
        const { start: lineStart, end: lineEnd } = linesOf(node);
        scopes.push("", "arrow", lineStart, lineEnd);
        if (node.params?.length) {
          pushParams(
            node.params,
            scopes.declarationScopeId(),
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
        if (ctx.nodesWithPushedScope.has(node)) return;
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
      CatchClause(node: VisitorNode<"CatchClause">) {
        scopes.push("", "catch", linesOf(node).start, linesOf(node).end);
        if (node.param) {
          pushParams(
            [node.param],
            scopes.declarationScopeId(),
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
      TSInterfaceDeclaration(node: VisitorNode<"TSInterfaceDeclaration">) {
        const name = node.id?.name ?? "";
        scopes.push(name, "interface", linesOf(node).start, linesOf(node).end);
        ctx.nodesWithPushedScope.add(node);
        pushTypeParams(
          node.typeParameters,
          scopes.declarationScopeId(),
          name,
          ctx,
        );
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
        scopes.push(name, "type-alias", linesOf(node).start, linesOf(node).end);
        ctx.nodesWithPushedScope.add(node);
        pushTypeParams(
          node.typeParameters,
          scopes.declarationScopeId(),
          name,
          ctx,
        );
      },
      "TSTypeAliasDeclaration:exit"(
        node: VisitorNode<"TSTypeAliasDeclaration:exit">,
      ) {
        const name = node.id?.name;
        if (name && scopes.top() === name) scopes.pop();
        else if (!name && scopes.top() === "") scopes.pop();
      },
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

    function enterFieldValue(node: object) {
      const symbolIndex = ctx.fieldValueAfter.get(node);
      if (symbolIndex === undefined) return;
      scopes.enterField(ctx.symbols[symbolIndex]!.name, symbolIndex);
    }

    function recordCreation(symbolIndex: number) {
      const creator = scopes.currentCallerName();
      if (creator === "<module>") return;
      const symbol = ctx.symbols[symbolIndex]!;
      ctx.calls.push({
        file_path: ctx.relPath,
        caller_name: creator,
        caller_scope: scopes.scopePath(),
        callee_name: symbol.name,
        line_start: symbol.name_line ?? symbol.line_start,
        column_start: symbol.name_column_start ?? 0,
        column_end: symbol.name_column_end ?? 0,
        provenance: "creates",
        caller_symbol_index: scopes.currentCallerSymbol(),
      });
    }

    function enterNamedFunction(
      node:
        | VisitorNode<"ArrowFunctionExpression">
        | VisitorNode<"FunctionExpression">,
      { name, lineStart, lineEnd, symbolIndex, memberKind }: NamedFunction,
      kind: "arrow" | "function",
    ) {
      if (memberKind) recordCreation(symbolIndex);
      scopes.push(
        name,
        memberKind ? "method" : kind,
        lineStart,
        lineEnd,
        memberKind !== undefined,
      );
      scopes.setSymbol(symbolIndex);
      const localId = scopes.declarationScopeId();
      if (memberKind) ctx.symbols[symbolIndex]!.scope_local_id = localId;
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
      scopes.push("", "for", linesOf(node).start, linesOf(node).end);
      const left = node.left;
      if (left?.type === "VariableDeclaration") {
        const varKind = left.kind;
        for (const decl of left.declarations ?? []) {
          if (
            decl.id?.type === "Identifier" ||
            decl.id?.type === "ObjectPattern" ||
            decl.id?.type === "ArrayPattern"
          ) {
            pushDestructuredVars(
              decl.id,
              scopes.declarationScopeId(),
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
    const last = Math.max(0, ctx.source.length - 1);
    ctx.scopes.finaliseModule(offsetToLine(ctx.lineMap, last));
  },
};
