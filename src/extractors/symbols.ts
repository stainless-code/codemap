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
  Expression,
  Function,
  ParamPattern,
  PropertyKey,
  Span,
  TSSignature,
  VisitorObject,
} from "oxc-parser";

import type { SymbolRow, TypeMemberRow } from "../db";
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
  init: Expression | null,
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
 * identifier token `idNode`. Returns zeros when the node lacks position
 * data so the column-precise contract degrades gracefully.
 */
function nameTokenColumns(
  idNode: Span | null | undefined,
  lineStart: number,
  lineMap: number[],
): { name_column_start: number; name_column_end: number } {
  if (!idNode) {
    return { name_column_start: 0, name_column_end: 0 };
  }
  const lineStartOffset = lineMap[lineStart - 1] ?? 0;
  return {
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
    typeMembers,
    scopes,
    complexity,
    componentDetector,
  } = ctx;

  Object.assign(visitor, {
    FunctionDeclaration(node: VisitorNode<"FunctionDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const lineStart = offsetToLine(lineMap, node.start);
      const lineEnd = offsetToLine(lineMap, node.end);
      const isExported =
        exportedNames.has(name) || defaultExportedNames.has(name);
      const isDefault = defaultExportedNames.has(name);

      const symbolIndex = symbols.length;
      symbols.push({
        file_path: relPath,
        name,
        kind: "function",
        line_start: lineStart,
        line_end: lineEnd,
        signature: buildFunctionSignature(name, node),
        is_exported: isExported ? 1 : 0,
        is_default_export: isDefault ? 1 : 0,
        members: null,
        doc_comment: findJsDoc(jsDocComments, node.start, source),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, lineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
        body_line_count: lineEnd - lineStart + 1,
        param_count: node.params?.length ?? 0,
        ...functionShapeColumns(node),
      });
      complexity.pushFor(symbolIndex);
      complexity.markArrowSymbol(node, symbolIndex);

      scopes.push(name, "function", lineStart, lineEnd);
      ctx.claimedScopeNodes.add(node);
      pushTypeParams(node.typeParameters, scopes.currentLocalId(), name, ctx);
      pushParams(
        node.params,
        scopes.currentLocalId(),
        name,
        ctx,
        jsDocComments,
        source,
      );
      if (isComponentCandidate(name, isTsx)) {
        componentDetector.enter(name);
      }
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
            pushDestructuredVars(
              decl.id,
              scopes.currentLocalId(),
              scopes.currentParent(),
              varKind,
              ctx,
            );
          }
          continue;
        }
        const init = decl.init;
        // Per-declarator span — `const a = (…) => long, b = (…) => longer`
        // must NOT use the whole-statement range or every row inflates.
        const lineStart = offsetToLine(lineMap, decl.start);
        const lineEnd = offsetToLine(lineMap, decl.end);
        const isExported =
          exportedNames.has(name) || defaultExportedNames.has(name);
        const isDefault = defaultExportedNames.has(name);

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
          is_exported: isExported ? 1 : 0,
          is_default_export: isDefault ? 1 : 0,
          members: null,
          doc_comment: findJsDoc(jsDocComments, node.start, source),
          value: isArrowOrFn ? null : extractLiteralValue(init),
          parent_name: scopes.currentParent(),
          visibility: null,
          ...nameTokenColumns(decl.id, lineStart, lineMap),
          scope_local_id: scopes.currentLocalId(),
          body_line_count: isArrowOrFn ? lineEnd - lineStart + 1 : null,
          param_count: isArrowOrFn ? (init.params?.length ?? 0) : null,
          ...(isArrowOrFn ? functionShapeColumns(init) : {}),
        });

        if (init?.type === "ArrowFunctionExpression") {
          ctx.declaratorArrowScopes.set(init, {
            name,
            lineStart,
            lineEnd,
          });
          ctx.claimedScopeNodes.add(init);
          complexity.markArrowSymbol(init, symbolIndex);
        } else if (init?.type === "FunctionExpression") {
          ctx.declaratorArrowScopes.set(init, {
            name,
            lineStart,
            lineEnd,
          });
          ctx.claimedScopeNodes.add(init);
          complexity.markArrowSymbol(init, symbolIndex);
        }
        if (isArrowOrFn && isComponentCandidate(name, isTsx)) {
          componentDetector.enter(name);
        }
      }
    },
    "VariableDeclaration:exit"() {
      // ComponentRow push happens in `componentsExtractor` exit (chained).
    },

    TSTypeAliasDeclaration(node: VisitorNode<"TSTypeAliasDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const isExported = exportedNames.has(name);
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
        is_default_export: 0,
        members: null,
        doc_comment: findJsDoc(jsDocComments, node.start, source),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, lineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
      });
      if (node.typeAnnotation?.type === "TSTypeLiteral") {
        extractObjectMembers(
          node.typeAnnotation.members,
          relPath,
          name,
          typeMembers,
        );
      }
    },

    TSInterfaceDeclaration(node: VisitorNode<"TSInterfaceDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const isExported = exportedNames.has(name);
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
      symbols.push({
        file_path: relPath,
        name,
        kind: "interface",
        line_start: interfaceLineStart,
        line_end: offsetToLine(lineMap, node.end),
        signature: sig,
        is_exported: isExported ? 1 : 0,
        is_default_export: 0,
        members: null,
        doc_comment: findJsDoc(jsDocComments, node.start, source),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, interfaceLineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
      });
      extractObjectMembers(node.body?.body, relPath, name, typeMembers);
      recordInterfaceHeritage(
        ctx,
        relPath,
        name,
        "interface",
        interfaceLineStart,
        node,
      );
    },

    TSEnumDeclaration(node: VisitorNode<"TSEnumDeclaration">) {
      const name = node.id?.name;
      if (!name) return;
      const isExported = exportedNames.has(name);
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
        is_default_export: 0,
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
      const isExported =
        exportedNames.has(name) || defaultExportedNames.has(name);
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
      symbols.push({
        file_path: relPath,
        name,
        kind: "class",
        line_start: classLineStart,
        line_end: offsetToLine(lineMap, node.end),
        signature: sig,
        is_exported: isExported ? 1 : 0,
        is_default_export: defaultExportedNames.has(name) ? 1 : 0,
        members: null,
        doc_comment: findJsDoc(jsDocComments, node.start, source),
        value: null,
        parent_name: scopes.currentParent(),
        visibility: null,
        ...nameTokenColumns(node.id, classLineStart, lineMap),
        scope_local_id: scopes.currentLocalId(),
      });
      recordClassHeritage(ctx, relPath, name, "class", classLineStart, node);
      scopes.push(
        name,
        "class",
        classLineStart,
        offsetToLine(lineMap, node.end),
      );
      ctx.claimedScopeNodes.add(node);
      const classScopeLocalId = scopes.currentLocalId();
      pushTypeParams(node.typeParameters, classScopeLocalId, name, ctx);
      // Constructor params live in the class scope (constructor is a
      // method but its params with `public`/`private` modifiers also
      // become class properties — TSParameterProperty handled in
      // `pushParams`).
      const ctor = node.body.body.find(
        (member) =>
          member.type === "MethodDefinition" && member.kind === "constructor",
      );
      if (ctor?.type === "MethodDefinition" && ctor.value.params.length) {
        pushParams(
          ctor.value.params,
          classScopeLocalId,
          name,
          ctx,
          jsDocComments,
          source,
          "constructor",
        );
      }
      extractClassMembers(
        node.body?.body,
        relPath,
        name,
        classScopeLocalId,
        lineMap,
        symbols,
        jsDocComments,
        source,
        complexity,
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
  complexity: ExtractContext["complexity"],
) {
  if (!members?.length) return;
  for (const m of members) {
    if (m.type !== "MethodDefinition" && m.type !== "PropertyDefinition")
      continue;
    const name = identifierKeyName(m.key);
    if (!name) continue;

    if (m.type === "MethodDefinition") {
      const fn = m.value;
      const kind =
        m.kind === "get" ? "getter" : m.kind === "set" ? "setter" : "method";
      let prefix = "";
      if (m.accessibility && m.accessibility !== "public") {
        prefix += `${m.accessibility} `;
      }
      if (m.static) prefix += "static ";
      if (fn?.async) prefix += "async ";
      const sig = `${prefix}${buildFunctionSignature(name, fn)}`;
      const methodLineStart = offsetToLine(lineMap, m.start);
      const methodLineEnd = offsetToLine(lineMap, m.end);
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
        doc_comment: findJsDoc(jsDocComments, m.start, source),
        value: null,
        parent_name: className,
        visibility: null,
        ...nameTokenColumns(m.key, methodLineStart, lineMap),
        scope_local_id: classScopeLocalId,
        body_line_count: methodLineEnd - methodLineStart + 1,
        param_count: fn?.params?.length ?? 0,
        ...functionShapeColumns(fn),
      });
      // Method bodies are FunctionExpression nodes — mark for the same
      // push/pop bridge as named arrow inits (see complexityExtractor).
      if (fn?.type === "FunctionExpression") {
        complexity.markArrowSymbol(fn, symbolIndex);
      }
    } else if (m.type === "PropertyDefinition") {
      let prefix = "";
      if (m.accessibility && m.accessibility !== "public") {
        prefix += `${m.accessibility} `;
      }
      if (m.static) prefix += "static ";
      if (m.readonly) prefix += "readonly ";
      const ta = m.typeAnnotation?.typeAnnotation;
      const typeStr = ta ? stringifyTypeNode(ta) : null;
      const sig = typeStr ? `${prefix}${name}: ${typeStr}` : `${prefix}${name}`;
      const propLineStart = offsetToLine(lineMap, m.start);
      out.push({
        file_path: filePath,
        name,
        kind: "property",
        line_start: propLineStart,
        line_end: offsetToLine(lineMap, m.end),
        signature: sig,
        is_exported: 0,
        is_default_export: 0,
        members: null,
        doc_comment: findJsDoc(jsDocComments, m.start, source),
        value: extractLiteralValue(m.value),
        parent_name: className,
        visibility: null,
        ...nameTokenColumns(m.key, propLineStart, lineMap),
        scope_local_id: classScopeLocalId,
      });
    }
  }
}

// Reusable substrate for Tier 4 (`function_params` will lift the
// method-signature path here). Method signatures stringify their
// full callable shape into `type`.
function extractObjectMembers(
  members: TSSignature[] | undefined,
  filePath: string,
  symbolName: string,
  out: TypeMemberRow[],
) {
  if (!members?.length) return;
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
    out.push({
      file_path: filePath,
      symbol_name: symbolName,
      name: name as string,
      type,
      is_optional: m.optional ? 1 : 0,
      is_readonly: m.readonly ? 1 : 0,
    });
  }
}
