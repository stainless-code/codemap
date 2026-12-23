/**
 * Symbols extractor — emits rows into `symbols` (and `type_members` for
 * interface / type-alias members). Coordinates with the shared trackers
 * on `ExtractContext`: `scopes` for `parent_name`, `complexity` for
 * cyclomatic counts, `componentDetector` for component-row enter signals.
 *
 * Registered first in `EXTRACTORS` so its handlers push symbol rows + set
 * up scope / complexity / component state BEFORE downstream extractors
 * that depend on them (`callsExtractor`, `componentsExtractor`).
 */

import type {
  ArrowFunctionExpression,
  ClassElement,
  Function,
  MethodDefinition,
  ParamPattern,
  PropertyDefinition,
  PropertyKey,
  Span,
  TSSignature,
  ExportNamedDeclaration,
  TSGlobalDeclaration,
  TSModuleDeclaration,
  TSTypeName,
  Program,
  VisitorObject,
} from "oxc-parser";

import type { SymbolRow } from "../db";
import { isComponentCandidate } from "./components";
import { recordClassHeritage, recordInterfaceHeritage } from "./heritage";
import { buildJsDocIndex, findJsDoc } from "./jsdoc";
import type { JsDocEntry } from "./jsdoc";
import { offsetToLine } from "./offsets";
import { pushDestructuredVars, pushParams, pushTypeParams } from "./params";
import {
  buildFunctionSignature,
  functionShapeColumns,
  extractLiteralValue,
  stringifyTypeNode,
  stringifyTypeParams,
  typeNameOf,
  valueTypeName,
} from "./type-stringify";
import type { ExtractContext, TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

function identifierKeyName(key: PropertyKey): string | null {
  if (key.type === "Identifier" || key.type === "PrivateIdentifier") {
    return key.name;
  }
  return null;
}

function propertyKeyName(key: PropertyKey): string | number | null {
  const identifierName = identifierKeyName(key);
  if (identifierName) return identifierName;
  if (
    key.type === "Literal" &&
    (typeof key.value === "string" || typeof key.value === "number")
  ) {
    return key.value;
  }
  return null;
}

/** The name a member always has: `a`, `#a`, `"a"` and `["a"]`, but not `[a]`. */
function memberName(key: PropertyKey, computed: boolean): string | null {
  if (computed && key.type !== "Literal") return null;
  return propertyKeyName(key)?.toString() || null;
}

/** Where the name itself stands: a quoted key without its quotes. */
function keyToken(key: PropertyKey): Span {
  const quote = key.type === "Literal" && typeof key.value === "string" ? 1 : 0;
  return { start: key.start + quote, end: key.end - quote };
}

function parameterName(param: ParamPattern): string {
  if (param.type === "Identifier") return param.name;
  if (param.type === "AssignmentPattern") {
    return param.left.type === "Identifier" ? param.left.name : "...";
  }
  if (param.type === "RestElement") {
    return param.argument.type === "Identifier" ? param.argument.name : "...";
  }
  return "...";
}

function isFunctionInit(
  init: VisitorNode<"Property">["value"] | null,
): init is Function | ArrowFunctionExpression {
  return (
    init?.type === "FunctionExpression" ||
    init?.type === "ArrowFunctionExpression"
  );
}

export const symbolsExtractor: TierExtractor = {
  tierId: "symbols",
  register(visitor, ctx) {
    const jsDocComments = buildJsDocIndex(ctx.comments);
    registerSymbolHandlers(visitor, ctx, jsDocComments);
  },
};

/**
 * Compute `name_column_start` / `name_column_end` (per [R.6]) for the
 * identifier token `idNode`, on the line of the token. `name_line` is set when
 * that is not `lineStart`. Returns zeros when the node lacks position data so
 * the column-precise contract degrades gracefully.
 */
function nameTokenColumns(
  idNode: Span | null | undefined,
  lineStart: number,
  lineMap: number[],
): { name_line?: number; name_column_start: number; name_column_end: number } {
  if (!idNode) {
    return { name_column_start: 0, name_column_end: 0 };
  }
  const nameLine = offsetToLine(lineMap, idNode.start);
  const lineStartOffset = lineMap[nameLine - 1] ?? 0;
  return {
    ...(nameLine !== lineStart && { name_line: nameLine }),
    name_column_start: idNode.start - lineStartOffset,
    name_column_end: idNode.end - lineStartOffset,
  };
}

function registerSymbolHandlers(
  visitor: VisitorObject,
  ctx: ExtractContext,
  jsDocComments: JsDocEntry[],
): void {
  const {
    relPath,
    source,
    isTsx,
    lineMap,
    exportedNames,
    defaultExportedNames,
    symbols,
    scopes,
    complexity,
    componentDetector,
  } = ctx;

  const directlyExported = new WeakSet<object>();
  const moduleSignatures = new WeakSet<object>();
  // Overload signatures have no row, so their comment is the function's.
  const overloadDocs = new Map<string, string | null>();
  const overloadKey = (name: string) => `${scopes.currentLocalId()} ${name}`;
  const interfaces = new WeakMap<object, SymbolRow>();
  const moduleContexts: {
    scopeCount: number;
    restoreScope: (() => void) | undefined;
    scopeId: number;
    ambient: boolean;
    implicitExports: boolean;
    /** `declare global { … }`: declares global names, never file exports. */
    globalAugmentation: boolean;
    namedExports: Set<string>;
    defaultExports: Set<string>;
  }[] = [];
  const isDeclarationFile = /\.d\.[cm]?ts$/.test(relPath);

  function isNamedExport(node: object, name: string): boolean {
    const moduleContext = moduleContexts.at(-1);
    if (!moduleContext) return exportedNames.has(name);
    return (
      directlyExported.has(node) ||
      (moduleContext.scopeId === scopes.currentLocalId() &&
        (moduleContext.implicitExports || moduleContext.namedExports.has(name)))
    );
  }

  function isDefaultExport(name: string): boolean {
    const moduleContext = moduleContexts.at(-1);
    if (!moduleContext) return defaultExportedNames.has(name);
    return (
      moduleContext.scopeId === scopes.currentLocalId() &&
      moduleContext.defaultExports.has(name)
    );
  }

  function exportFlags(
    node: object,
    name: string,
  ): Pick<SymbolRow, "is_exported" | "is_default_export"> {
    const isDefault = isDefaultExport(name);
    return {
      is_exported: isDefault || isNamedExport(node, name) ? 1 : 0,
      is_default_export: isDefault ? 1 : 0,
    };
  }

  function emitFunction(node: Function) {
    const name = node.id?.name;
    if (!name) return;
    const lineStart = offsetToLine(lineMap, node.start);
    const lineEnd = offsetToLine(lineMap, node.end);
    const globalPrefix =
      !node.body && moduleContexts.at(-1)?.globalAugmentation ? "global " : "";

    const symbolIndex = symbols.length;
    symbols.push({
      file_path: relPath,
      name,
      kind: "function",
      line_start: lineStart,
      line_end: lineEnd,
      signature: `${globalPrefix}${buildFunctionSignature(name, node)}`,
      ...exportFlags(node, name),
      members: null,
      doc_comment:
        findJsDoc(jsDocComments, node.start, source) ??
        (node.body ? (overloadDocs.get(overloadKey(name)) ?? null) : null),
      value: null,
      parent_name: scopes.currentParent(),
      visibility: null,
      ...nameTokenColumns(node.id, lineStart, lineMap),
      scope_local_id: scopes.currentLocalId(),
      body_line_count: node.body ? lineEnd - lineStart + 1 : null,
      param_count: node.params?.length ?? 0,
      ...functionShapeColumns(node),
    });
    ctx.claimedScopeNodes.add(node);
    if (node.body) {
      overloadDocs.delete(overloadKey(name));
      complexity.pushFor(symbolIndex);
      complexity.markArrowSymbol(node, symbolIndex);
    }

    scopes.push(name, "function", lineStart, lineEnd);
    scopes.setSymbol(symbolIndex);
    pushTypeParams(node.typeParameters, scopes.currentLocalId(), name, ctx);
    pushParams(
      node.params,
      scopes.currentLocalId(),
      name,
      ctx,
      jsDocComments,
      source,
    );
    if (node.body && isComponentCandidate(name, isTsx)) {
      componentDetector.enter(name);
    }
  }

  /** Adds the row of a function that is stored under a fixed member name. */
  function addMember(
    value: Function | ArrowFunctionExpression,
    memberKind: "method" | "getter" | "setter",
    symbol: SymbolRow,
  ): number {
    const symbolIndex = symbols.length;
    symbols.push(symbol);
    ctx.claimedScopeNodes.add(value);
    ctx.namedFunctions.set(value, {
      name: symbol.name,
      lineStart: symbol.line_start,
      lineEnd: symbol.line_end,
      symbolIndex,
      memberKind,
    });
    return symbolIndex;
  }

  function addMethod(
    node: Span,
    key: PropertyKey,
    computed: boolean,
    value: VisitorNode<"Property">["value"],
    memberKind: "method" | "getter" | "setter" = "method",
  ) {
    const name = memberName(key, computed);
    if (!name || !isFunctionInit(value)) return;
    // The name can stand below the start: `registry\n  .save = () => {}`.
    const lineStart = offsetToLine(lineMap, key.start);
    const lineEnd = offsetToLine(lineMap, node.end);
    const symbolIndex = addMember(value, memberKind, {
      file_path: relPath,
      name,
      kind: memberKind,
      line_start: lineStart,
      line_end: lineEnd,
      signature: `${value.async ? "async " : ""}${buildFunctionSignature(name, value)}`,
      is_exported: 0,
      is_default_export: 0,
      members: null,
      doc_comment: findJsDoc(jsDocComments, node.start, source),
      value: null,
      parent_name: scopes.currentParent(),
      visibility: null,
      ...nameTokenColumns(keyToken(key), lineStart, lineMap),
      body_line_count: lineEnd - lineStart + 1,
      param_count: value.params?.length ?? 0,
      ...functionShapeColumns(value),
    });
    complexity.markArrowSymbol(value, symbolIndex);
  }

  function collectModuleSignatures(program: Program) {
    const represented = new Set<string>();
    const signatures: Function[] = [];
    for (const statement of program.body) {
      const declaration =
        statement.type === "ExportNamedDeclaration" ||
        statement.type === "ExportDefaultDeclaration"
          ? statement.declaration
          : statement;
      if (declaration?.type === "TSDeclareFunction") {
        signatures.push(declaration);
      } else if (declaration?.type === "FunctionDeclaration") {
        if (declaration.id) represented.add(declaration.id.name);
      }
    }
    for (const signature of signatures) {
      const name = signature.id?.name;
      if (!name || represented.has(name)) continue;
      represented.add(name);
      moduleSignatures.add(signature);
    }
  }

  Object.assign(visitor, {
    Program: collectModuleSignatures,
    ExportNamedDeclaration(node: ExportNamedDeclaration) {
      // `export` inside `declare global` publishes into the global scope, not
      // the file: the declaration is no more a file export than a bare one.
      if (moduleContexts.at(-1)?.globalAugmentation) return;
      if (moduleContexts.length > 0 && node.declaration) {
        directlyExported.add(node.declaration);
      }
    },
    FunctionDeclaration: emitFunction,
    TSDeclareFunction(node: Function) {
      const doc = findJsDoc(jsDocComments, node.start, source);
      if (node.id && !overloadDocs.has(overloadKey(node.id.name))) {
        overloadDocs.set(overloadKey(node.id.name), doc);
      }
      if (
        moduleSignatures.has(node) ||
        moduleContexts.at(-1)?.scopeId === scopes.currentLocalId()
      ) {
        emitFunction(node);
      }
    },
    "TSDeclareFunction:exit"(node: Function) {
      if (ctx.claimedScopeNodes.has(node)) scopes.pop();
    },
    "FunctionDeclaration:exit"(node: VisitorNode<"FunctionDeclaration:exit">) {
      const name = node.id?.name;
      if (name && scopes.top() === name) {
        scopes.pop();
      }
      complexity.popTop();
      // ComponentRow push happens in `componentsExtractor` exit (chained).
    },

    VariableDeclaration(node: VisitorNode<"VariableDeclaration">) {
      const varKind = node.kind;
      for (const decl of node.declarations) {
        const name = decl.id.type === "Identifier" ? decl.id.name : null;
        if (!name) {
          // Destructuring pattern: `const { a, b } = ...` or `let [x] = ...`.
          // Emit each leaf as a kind=varKind symbol at the current scope.
          if (
            decl.id?.type === "ObjectPattern" ||
            decl.id?.type === "ArrayPattern"
          ) {
            // Each leaf is its own binding, so `export const { a, b } = obj`
            // publishes `a` and `b`: the export flags are per name, not per
            // declaration, and the file-level export list answers them too.
            pushDestructuredVars(
              decl.id,
              scopes.currentLocalId(),
              scopes.currentParent(),
              varKind,
              ctx,
              (binding) => exportFlags(node, binding),
            );
          }
          continue;
        }
        const init = decl.init;
        // Per-declarator span — `const a = (…) => long, b = (…) => longer`
        // must NOT use the whole-statement range or every row inflates.
        const lineStart = offsetToLine(lineMap, decl.start);
        const lineEnd = offsetToLine(lineMap, decl.end);

        const isArrowOrFn = isFunctionInit(init);

        const symbolIndex = symbols.length;
        symbols.push({
          file_path: relPath,
          name,
          kind: isArrowOrFn ? "function" : varKind,
          line_start: lineStart,
          line_end: lineEnd,
          signature: isArrowOrFn
            ? buildFunctionSignature(name, init)
            : `${varKind} ${name}`,
          ...exportFlags(node, name),
          members: null,
          doc_comment: findJsDoc(jsDocComments, node.start, source),
          value: isArrowOrFn ? null : extractLiteralValue(init),
          parent_name: scopes.currentParent(),
          visibility: null,
          ...nameTokenColumns(decl.id, lineStart, lineMap),
          scope_local_id: scopes.currentLocalId(),
          body_line_count: isArrowOrFn ? lineEnd - lineStart + 1 : null,
          param_count: isArrowOrFn ? (init.params?.length ?? 0) : null,
          ...(isArrowOrFn
            ? functionShapeColumns(init)
            : {
                type_name: valueTypeName(
                  decl.id.typeAnnotation?.typeAnnotation,
                  init,
                ),
              }),
        });

        if (init?.type === "ArrowFunctionExpression") {
          ctx.namedFunctions.set(init, {
            name,
            lineStart,
            lineEnd,
            symbolIndex,
          });
          ctx.claimedScopeNodes.add(init);
          complexity.markArrowSymbol(init, symbolIndex);
        } else if (init?.type === "FunctionExpression") {
          ctx.namedFunctions.set(init, {
            name,
            lineStart,
            lineEnd,
            symbolIndex,
          });
          ctx.claimedScopeNodes.add(init);
          complexity.markArrowSymbol(init, symbolIndex);
        }
        if (isArrowOrFn && isComponentCandidate(name, isTsx)) {
          componentDetector.enter(name);
        }
      }
    },
    Property(node: VisitorNode<"Property">) {
      const kind = { init: "method", get: "getter", set: "setter" } as const;
      addMethod(node, node.key, node.computed, node.value, kind[node.kind]);
    },
    PropertyDefinition(node: VisitorNode<"PropertyDefinition">) {
      const { value } = node;
      const name = memberName(node.key, node.computed);
      if (!name || !isFunctionInit(value) || ctx.namedFunctions.has(value)) {
        return;
      }
      const parent = scopes.currentParent();
      addMember(
        value,
        "method",
        classFieldRow(ctx, jsDocComments, node, name, parent),
      );
    },
    AssignmentExpression(node: VisitorNode<"AssignmentExpression">) {
      const { left, operator, right } = node;
      if (operator !== "=" || left.type !== "MemberExpression") return;
      const isModuleExports =
        left.object.type === "Identifier" &&
        left.object.name === "module" &&
        memberName(left.property, left.computed) === "exports";
      if (isModuleExports) return;
      addMethod(node, left.property, left.computed, right);
    },

    "VariableDeclaration:exit"() {
      // ComponentRow push happens in `componentsExtractor` exit (chained).
    },

    TSTypeAliasDeclaration(node: VisitorNode<"TSTypeAliasDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const isDefault = moduleContexts.length > 0 && isDefaultExport(name);
      const isExported = isNamedExport(node, name) || isDefault;
      const tp = stringifyTypeParams(node.typeParameters);
      const lineStart = offsetToLine(lineMap, node.start);
      symbols.push({
        file_path: relPath,
        name,
        kind: "type",
        line_start: lineStart,
        line_end: offsetToLine(lineMap, node.end),
        signature: `type ${name}${tp}`,
        is_exported: isExported ? 1 : 0,
        is_default_export: isDefault ? 1 : 0,
        members: null,
        doc_comment: findJsDoc(jsDocComments, node.start, source),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, lineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
      });
      const body = node.typeAnnotation;
      const parts = body?.type === "TSIntersectionType" ? body.types : [body];
      for (const part of parts) {
        if (part?.type === "TSTypeLiteral") {
          extractObjectMembers(part.members, name, ctx, jsDocComments);
        }
      }
    },

    TSInterfaceDeclaration(node: VisitorNode<"TSInterfaceDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const isDefault = moduleContexts.length > 0 && isDefaultExport(name);
      const isExported = isNamedExport(node, name) || isDefault;
      const tp = stringifyTypeParams(node.typeParameters);
      let sig = `interface ${name}${tp}`;
      if (node.extends?.length) {
        const bases = node.extends
          .map((e) => {
            const base =
              e.expression.type === "Identifier" ? e.expression.name : "";
            if (!base) return null;
            const ta = e.typeArguments;
            if (ta?.params?.length) {
              const args = ta.params.map(stringifyTypeNode).filter(Boolean);
              if (args.length) return `${base}<${args.join(", ")}>`;
            }
            return base;
          })
          .filter(Boolean);
        if (bases.length) sig += ` extends ${bases.join(", ")}`;
      }
      const interfaceLineStart = offsetToLine(lineMap, node.start);
      const child: SymbolRow = {
        file_path: relPath,
        name,
        kind: "interface",
        line_start: interfaceLineStart,
        line_end: offsetToLine(lineMap, node.end),
        signature: sig,
        is_exported: isExported ? 1 : 0,
        is_default_export: isDefault ? 1 : 0,
        members: null,
        doc_comment: findJsDoc(jsDocComments, node.start, source),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, interfaceLineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
      };
      symbols.push(child);
      interfaces.set(node.body, child);
      extractObjectMembers(node.body?.body, name, ctx, jsDocComments);
      recordInterfaceHeritage(ctx, child, node);
    },

    TSInterfaceBody(node: VisitorNode<"TSInterfaceBody">) {
      const owner = interfaces.get(node);
      if (owner === undefined) return;
      owner.class_scope_id = scopes.currentLocalId();
      for (const member of node.body) {
        const row = interfaceMemberRow(ctx, jsDocComments, member, owner);
        if (row) symbols.push(row);
      }
    },

    TSModuleDeclaration(node: TSModuleDeclaration | TSGlobalDeclaration) {
      const restoreScope =
        node.kind === "global" ? scopes.enterModuleRoot() : undefined;
      const segments = [];
      let id: TSModuleDeclaration["id"] | TSTypeName = node.id;
      // Oxc represents dotted namespaces as one declaration with a qualified id.
      while (id.type === "TSQualifiedName") {
        segments.push(id.right);
        id = id.left;
      }
      if (node.kind !== "global" && id.type !== "ThisExpression") {
        segments.push(id);
      }

      for (const segment of segments.reverse()) {
        const name =
          segment.type === "Identifier" ? segment.name : segment.value;
        const displayName = segment.type === "Identifier" ? name : segment.raw;
        const lineStart = offsetToLine(lineMap, segment.start);
        const lineEnd = offsetToLine(lineMap, node.end);
        const isFirst = segment === id;
        const isDefault =
          isFirst && segment.type === "Identifier" && isDefaultExport(name);
        // A namespace declared directly in a `declare global` body sits at
        // module scope like a file-local one; the signature keeps the two
        // declaration spaces apart (they never merge in TypeScript).
        const inGlobalAugmentation =
          isFirst && (moduleContexts.at(-1)?.globalAugmentation ?? false);
        symbols.push({
          file_path: relPath,
          name,
          kind: "namespace",
          line_start: lineStart,
          line_end: lineEnd,
          signature: `${isFirst && node.declare ? "declare " : ""}${inGlobalAugmentation ? "global " : ""}${node.kind} ${displayName}`,
          is_exported:
            !isFirst || isNamedExport(node, name) || isDefault ? 1 : 0,
          is_default_export: isDefault ? 1 : 0,
          members: null,
          doc_comment: isFirst
            ? findJsDoc(jsDocComments, node.start, source)
            : null,
          value: null,
          parent_name: scopes.currentParent(),
          visibility: null,
          ...nameTokenColumns(segment, lineStart, lineMap),
          scope_local_id: scopes.currentLocalId(),
        });
        scopes.push(name, "namespace", lineStart, lineEnd);
      }

      const ambient =
        node.declare ||
        isDeclarationFile ||
        (moduleContexts.at(-1)?.ambient ?? false);
      // A global augmentation declares global names, never file exports.
      const globalAugmentation = node.kind === "global";
      const namedExports = new Set<string>();
      const defaultExports = new Set<string>();
      // Standalone export declarations and assignments opt out of implicit exports.
      let implicitExports = ambient && !globalAugmentation;
      for (const statement of node.body?.body ?? []) {
        switch (statement.type) {
          case "ExportNamedDeclaration": {
            if (statement.declaration) break;
            implicitExports = false;
            if (statement.source) break;
            for (const { local, exported } of statement.specifiers) {
              if (local.type !== "Identifier") continue;
              const exportName =
                exported.type === "Identifier" ? exported.name : exported.value;
              (exportName === "default" ? defaultExports : namedExports).add(
                local.name,
              );
            }
            break;
          }
          case "ExportDefaultDeclaration": {
            const declaration = statement.declaration;
            switch (declaration.type) {
              case "ClassDeclaration":
              case "FunctionDeclaration":
              case "TSDeclareFunction":
              case "TSInterfaceDeclaration": {
                // A named default declaration is a standalone export
                // declaration like `export { … }`: the body's other
                // declarations are no longer implicitly exported.
                implicitExports = false;
                if (declaration.id) defaultExports.add(declaration.id.name);
                break;
              }
              default: {
                implicitExports = false;
                if (declaration.type === "Identifier")
                  defaultExports.add(declaration.name);
              }
            }
            break;
          }
          case "ExportAllDeclaration":
          case "TSExportAssignment": {
            implicitExports = false;
            break;
          }
        }
      }
      moduleContexts.push({
        scopeCount: segments.length,
        restoreScope,
        scopeId: scopes.currentLocalId(),
        ambient,
        globalAugmentation,
        implicitExports,
        namedExports,
        defaultExports,
      });
    },
    "TSModuleDeclaration:exit"() {
      const moduleContext = moduleContexts.pop();
      const count = moduleContext?.scopeCount ?? 0;
      for (let i = 0; i < count; i++) scopes.pop();
      moduleContext?.restoreScope?.();
    },

    TSEnumDeclaration(node: VisitorNode<"TSEnumDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const isDefault = moduleContexts.length > 0 && isDefaultExport(name);
      const isExported = isNamedExport(node, name) || isDefault;
      const enumMembers = node.body?.members;
      let members: string | null = null;
      if (enumMembers?.length) {
        const extracted = enumMembers.map((m) => {
          const mName = propertyKeyName(m.id);
          if (!mName) return null;
          const init = m.initializer;
          let mValue: string | number | boolean | null = null;
          if (init?.type === "Literal") {
            if (
              typeof init.value === "string" ||
              typeof init.value === "number"
            ) {
              mValue = init.value;
            } else if (typeof init.value === "boolean") {
              mValue = init.value;
            }
          }
          return mValue !== null && mValue !== undefined
            ? { name: mName, value: mValue }
            : { name: mName };
        });
        members = JSON.stringify(extracted.filter(Boolean));
      }
      const enumLineStart = offsetToLine(lineMap, node.start);
      symbols.push({
        file_path: relPath,
        name,
        kind: "enum",
        line_start: enumLineStart,
        line_end: offsetToLine(lineMap, node.end),
        signature: `enum ${name}`,
        is_exported: isExported ? 1 : 0,
        is_default_export: isDefault ? 1 : 0,
        members,
        doc_comment: findJsDoc(jsDocComments, node.start, source),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, enumLineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
      });
    },

    ClassDeclaration(node: VisitorNode<"ClassDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const tp = stringifyTypeParams(node.typeParameters);
      let sig = `class ${name}${tp}`;
      if (node.superClass?.type === "Identifier") {
        sig += ` extends ${node.superClass.name}`;
        const sta = node.superTypeArguments;
        if (sta?.params?.length) {
          const args = sta.params.map(stringifyTypeNode).filter(Boolean);
          if (args.length) sig += `<${args.join(", ")}>`;
        }
      }
      if (node.implements?.length) {
        const impls = node.implements
          .map((i) => {
            const n =
              i.expression.type === "Identifier" ? i.expression.name : "";
            if (!n) return null;
            const ta = i.typeArguments;
            if (ta?.params?.length) {
              const args = ta.params.map(stringifyTypeNode).filter(Boolean);
              if (args.length) return `${n}<${args.join(", ")}>`;
            }
            return n;
          })
          .filter(Boolean);
        if (impls.length) sig += ` implements ${impls.join(", ")}`;
      }
      const classLineStart = offsetToLine(lineMap, node.start);
      const child: SymbolRow = {
        file_path: relPath,
        name,
        kind: "class",
        line_start: classLineStart,
        line_end: offsetToLine(lineMap, node.end),
        signature: sig,
        ...exportFlags(node, name),
        members: null,
        doc_comment:
          findJsDoc(jsDocComments, node.start, source) ??
          // `@Dec({ … }) export class X`: the decorator stands before the class.
          (node.decorators?.[0]
            ? findJsDoc(jsDocComments, node.decorators[0].start, source)
            : null),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, classLineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
      };
      const symbolIndex = symbols.length;
      symbols.push(child);
      recordClassHeritage(ctx, child, node);
      scopes.push(
        name,
        "class",
        classLineStart,
        offsetToLine(lineMap, node.end),
      );
      scopes.setSymbol(symbolIndex);
      ctx.claimedScopeNodes.add(node);
      const classScopeLocalId = scopes.currentLocalId();
      child.class_scope_id = classScopeLocalId;
      pushTypeParams(node.typeParameters, classScopeLocalId, name, ctx);
      extractClassMembers(
        node.body?.body,
        relPath,
        name,
        classScopeLocalId,
        lineMap,
        symbols,
        jsDocComments,
        source,
        ctx,
      );
    },
    "ClassDeclaration:exit"(node: VisitorNode<"ClassDeclaration:exit">) {
      const name = node.id?.name;
      if (name && scopes.top() === name) {
        scopes.pop();
      }
    },
  });
}

function isMethod(member: ClassElement): member is MethodDefinition {
  return (
    member.type === "MethodDefinition" ||
    member.type === "TSAbstractMethodDefinition"
  );
}

function isField(member: ClassElement): member is PropertyDefinition {
  return (
    member.type === "PropertyDefinition" ||
    member.type === "TSAbstractPropertyDefinition"
  );
}

// `parent_name` is set to `className` directly rather than via
// `scopes.currentParent()` — members emit synchronously inside
// ClassDeclaration before children visit, so the scope stack hasn't
// pushed yet.
function extractClassMembers(
  members: ClassElement[] | undefined,
  filePath: string,
  className: string,
  classScopeLocalId: number,
  lineMap: number[],
  out: SymbolRow[],
  jsDocComments: JsDocEntry[],
  source: string,
  ctx: ExtractContext,
) {
  if (!members?.length) return;
  const { complexity, namedFunctions } = ctx;
  // The first overload signature's comment is the implementation's too.
  const overloadDocs = new Map<string, string | null>();
  for (const m of members) {
    if (!isMethod(m) && !isField(m)) continue;
    const name = identifierKeyName(m.key);
    if (!name) continue;

    if (isMethod(m)) {
      const fn = m.value;
      const kind =
        m.kind === "get" ? "getter" : m.kind === "set" ? "setter" : "method";
      let prefix = "";
      if (m.accessibility && m.accessibility !== "public") {
        prefix += `${m.accessibility} `;
      }
      const isAbstract = m.type === "TSAbstractMethodDefinition";
      if (isAbstract) prefix += "abstract ";
      if (m.static) prefix += "static ";
      if (fn?.async) prefix += "async ";
      const sig = `${prefix}${buildFunctionSignature(name, fn)}`;
      const methodLineStart = offsetToLine(lineMap, m.start);
      const methodLineEnd = offsetToLine(lineMap, m.end);
      const ownDoc = findJsDoc(jsDocComments, m.start, source);
      const overload = `${m.static} ${m.kind} ${name}`;
      const doc = ownDoc ?? (fn?.body ? overloadDocs.get(overload) : null);
      if (fn?.body) overloadDocs.delete(overload);
      else if (!overloadDocs.has(overload)) {
        overloadDocs.set(overload, ownDoc);
      }
      const symbolIndex = out.length;
      out.push({
        file_path: filePath,
        name,
        kind,
        line_start: methodLineStart,
        line_end: methodLineEnd,
        signature: sig,
        is_exported: 0,
        is_default_export: 0,
        members: null,
        doc_comment: doc ?? null,
        value: null,
        parent_name: className,
        visibility: null,
        ...nameTokenColumns(m.key, methodLineStart, lineMap),
        scope_local_id: classScopeLocalId,
        class_scope_id: classScopeLocalId,
        body_line_count: isAbstract
          ? null
          : methodLineEnd - methodLineStart + 1,
        param_count: fn?.params?.length ?? 0,
        ...functionShapeColumns(fn),
        type_name:
          kind === "getter"
            ? typeNameOf(fn?.returnType?.typeAnnotation)
            : undefined,
      });
      // Method bodies are FunctionExpression nodes — mark for the same
      // push/pop bridge as named arrow inits (see complexityExtractor).
      if (fn?.type === "FunctionExpression") {
        complexity.markArrowSymbol(fn, symbolIndex);
      }
    } else {
      const symbol = classFieldRow(ctx, jsDocComments, m, name, className);
      symbol.scope_local_id = classScopeLocalId;
      symbol.class_scope_id = classScopeLocalId;
      if (!m.computed && isFunctionInit(m.value)) {
        namedFunctions.set(m.value, {
          name,
          lineStart: symbol.line_start,
          lineEnd: symbol.line_end,
          symbolIndex: out.length,
          memberKind: "method",
        });
      }
      out.push(symbol);
    }
  }
}

const SIGNATURE_KINDS = {
  method: "method",
  get: "getter",
  set: "setter",
} as const;

function interfaceMemberRow(
  { relPath, lineMap, source }: ExtractContext,
  jsDocComments: JsDocEntry[],
  member: TSSignature,
  owner: SymbolRow,
): SymbolRow | undefined {
  const isMethodSignature = member.type === "TSMethodSignature";
  if (!isMethodSignature && member.type !== "TSPropertySignature") return;
  const name = memberName(member.key, member.computed);
  if (!name) return;
  const annotation = isMethodSignature
    ? member.returnType?.typeAnnotation
    : member.typeAnnotation?.typeAnnotation;
  const type = annotation ? stringifyTypeNode(annotation) : null;
  const params = isMethodSignature
    ? `${stringifyTypeParams(member.typeParameters)}(${member.params.map(parameterName).join(", ")})`
    : "";
  const lineStart = offsetToLine(lineMap, member.start);
  return {
    file_path: relPath,
    name,
    kind: isMethodSignature ? SIGNATURE_KINDS[member.kind] : "property",
    line_start: lineStart,
    line_end: offsetToLine(lineMap, member.end),
    signature: `${name}${params}${type ? `: ${type}` : ""}`,
    is_exported: 0,
    is_default_export: 0,
    members: null,
    doc_comment: findJsDoc(jsDocComments, member.start, source),
    value: null,
    parent_name: owner.name,
    visibility: null,
    ...nameTokenColumns(keyToken(member.key), lineStart, lineMap),
    scope_local_id: owner.class_scope_id ?? 0,
    class_scope_id: owner.class_scope_id,
    type_name:
      isMethodSignature && member.kind !== "get"
        ? undefined
        : typeNameOf(annotation),
    ...(isMethodSignature && {
      param_count: member.params.length,
      return_type: type,
    }),
  };
}

function classFieldRow(
  { relPath, lineMap, source }: ExtractContext,
  jsDocComments: JsDocEntry[],
  field: PropertyDefinition,
  name: string,
  parentName: string | null,
): SymbolRow {
  let prefix = "";
  if (field.accessibility && field.accessibility !== "public") {
    prefix += `${field.accessibility} `;
  }
  if (field.type === "TSAbstractPropertyDefinition") prefix += "abstract ";
  if (field.static) prefix += "static ";
  if (field.readonly) prefix += "readonly ";
  const annotation = field.typeAnnotation?.typeAnnotation;
  const type = annotation ? stringifyTypeNode(annotation) : null;
  const lineStart = offsetToLine(lineMap, field.start);
  return {
    file_path: relPath,
    name,
    kind: "property",
    line_start: lineStart,
    line_end: offsetToLine(lineMap, field.end),
    signature: type ? `${prefix}${name}: ${type}` : `${prefix}${name}`,
    is_exported: 0,
    is_default_export: 0,
    members: null,
    doc_comment: findJsDoc(jsDocComments, field.start, source),
    value: extractLiteralValue(field.value),
    type_name: valueTypeName(annotation, field.value),
    parent_name: parentName,
    visibility: null,
    ...nameTokenColumns(keyToken(field.key), lineStart, lineMap),
  };
}

// Reusable substrate for Tier 4 (`function_params` will lift the
// method-signature path here). Method signatures stringify their
// full callable shape into `type`.
function extractObjectMembers(
  members: TSSignature[] | undefined,
  symbolName: string,
  ctx: ExtractContext,
  jsDocComments: JsDocEntry[],
) {
  if (!members?.length) return;
  const { relPath, source, lineMap, typeMembers } = ctx;
  for (const m of members) {
    if (m.type !== "TSMethodSignature" && m.type !== "TSPropertySignature")
      continue;
    const name = propertyKeyName(m.key);
    if (!name) continue;
    let type: string | null = null;
    if (m.type === "TSMethodSignature") {
      const rt = m.returnType?.typeAnnotation;
      const rtStr = rt ? stringifyTypeNode(rt) : null;
      const params = m.params;
      let paramStr = "";
      if (params?.length) {
        // Preserve the base extractor's formatting: it cannot name a rest
        // parameter and records it as "...".
        paramStr = params
          .map((param) =>
            param.type === "RestElement" ? "..." : parameterName(param),
          )
          .join(", ");
      }
      type = `(${paramStr})${rtStr ? ` => ${rtStr}` : ""}`;
    } else {
      const ta = m.typeAnnotation?.typeAnnotation;
      if (ta) type = stringifyTypeNode(ta);
    }
    typeMembers.push({
      file_path: relPath,
      symbol_name: symbolName,
      name: name as string,
      type,
      is_optional: m.optional ? 1 : 0,
      is_readonly: m.readonly ? 1 : 0,
      doc_comment: findJsDoc(jsDocComments, m.start, source),
      line_start: offsetToLine(lineMap, m.start),
    });
  }
}
