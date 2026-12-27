import type {
  BindingPattern,
  BindingIdentifier,
  BindingRestElement,
  Expression,
  FormalParameterRest,
  ParamPattern,
  TSParameterProperty,
  TSType,
  TSTypeParameterDeclaration,
} from "oxc-parser";

import type { SymbolRow } from "../db";
import { elementOf, withStep } from "../value-type";
import type { ValueType } from "../value-type";
import type { JsDocEntry } from "./jsdoc";
import { findJsDoc } from "./jsdoc";
import { identifierEnd, offsetToLine } from "./offsets";
import { stringifyTypeNode } from "./type-stringify";
import type { ExtractContext } from "./types";
import { annotatedType, keyName, namesHere, valueTypeOf } from "./value-types";
import type { Names } from "./value-types";

interface PatternBinding {
  id: BindingIdentifier;
  typeAnnotation: TSType | null;
  isRest: boolean;
  isOptional: boolean;
  path: readonly (string | number)[] | null;
}

type Pattern =
  | BindingPattern
  | BindingRestElement
  | TSParameterProperty
  | FormalParameterRest;

function hasOptionalMarker(pattern: Pattern): boolean {
  return "optional" in pattern && Reflect.get(pattern, "optional") === true;
}

export function* walkPattern(
  p: Pattern | null | undefined,
  path: PatternBinding["path"] = [],
): Generator<PatternBinding> {
  if (!p) return;
  if (p.type === "Identifier") {
    yield {
      id: p,
      typeAnnotation: p.typeAnnotation?.typeAnnotation ?? null,
      isRest: false,
      isOptional: hasOptionalMarker(p),
      path,
    };
    return;
  }
  if (p.type === "AssignmentPattern") {
    yield* walkPattern(p.left, path?.length === 0 ? path : null);
    return;
  }
  if (p.type === "RestElement") {
    for (const inner of walkPattern(p.argument, null)) {
      yield { ...inner, isRest: true };
    }
    return;
  }
  if (p.type === "ObjectPattern") {
    for (const prop of p.properties ?? []) {
      if (prop.type === "RestElement") yield* walkPattern(prop, null);
      else {
        const name = keyName(prop.key, prop.computed);
        yield* walkPattern(
          prop.value,
          name === undefined ? null : path && [...path, name],
        );
      }
    }
    return;
  }
  if (p.type === "ArrayPattern") {
    for (const [index, el] of (p.elements ?? []).entries()) {
      yield* walkPattern(el, path && [...path, index]);
    }
    return;
  }
  if (p.type === "TSParameterProperty" && p.parameter) {
    yield* walkPattern(p.parameter, path);
  }
}

export function patternType(
  pattern: Pattern,
  names: Names,
  init?: ValueType,
): ValueType | undefined {
  if (pattern.type === "TSParameterProperty") {
    return patternType(pattern.parameter, names, init);
  }
  if (pattern.type === "AssignmentPattern") {
    return patternType(pattern.left, names, valueTypeOf(pattern.right, names));
  }
  const annotation =
    "typeAnnotation" in pattern && pattern.typeAnnotation?.typeAnnotation;
  return annotation ? annotatedType(annotation, names) : init;
}

export function bindingType(
  { path }: PatternBinding,
  type: ValueType | undefined,
): ValueType | undefined {
  if (path === null) return undefined;
  return path.reduce<ValueType | undefined>(
    (from, key) =>
      typeof key === "string"
        ? withStep(from, `.${key}`)
        : elementOf(from, key),
    type,
  );
}

export function pushTypeParams(
  typeParameters: TSTypeParameterDeclaration | null | undefined,
  scopeLocalId: number,
  parentName: string | null,
  ctx: ExtractContext,
) {
  const params = typeParameters?.params;
  if (!params?.length) return;
  const { symbols, relPath, lineMap } = ctx;
  for (const tp of params) {
    const id = tp.name;
    if (!id || typeof id.name !== "string") continue;
    const lineStart = offsetToLine(lineMap, id.start ?? tp.start);
    const lineStartOffset = lineMap[lineStart - 1] ?? 0;
    let sig = id.name;
    const constraint = tp.constraint;
    const def = tp.default;
    if (constraint) {
      const cstr = stringifyTypeNode(constraint);
      if (cstr) sig += ` extends ${cstr}`;
    }
    if (def) {
      const dstr = stringifyTypeNode(def);
      if (dstr) sig += ` = ${dstr}`;
    }
    symbols.push({
      file_path: relPath,
      name: id.name,
      kind: "type-param",
      line_start: lineStart,
      line_end: lineStart,
      signature: sig,
      is_exported: 0,
      is_default_export: 0,
      members: null,
      doc_comment: null,
      value: null,
      parent_name: parentName,
      visibility: null,
      name_column_start: (id.start ?? tp.start) - lineStartOffset,
      name_column_end: (id.end ?? tp.end) - lineStartOffset,
      scope_local_id: scopeLocalId,
    });
  }
}

function writtenType(
  type: TSType,
  ctx: ExtractContext,
  source: string,
): string {
  let text = "";
  let from = type.start;
  for (const comment of ctx.comments) {
    if (comment.start < from || comment.end > type.end) continue;
    text += `${source.slice(from, comment.start)} `;
    from = comment.end;
  }
  return (text + source.slice(from, type.end))
    .replace(/\s*\n\s*/g, " ")
    .replace(/^[|&]\s*/, "")
    .trim();
}

export function pushParams(
  params: ParamPattern[] | undefined,
  scopeLocalId: number,
  parentName: string | null,
  ctx: ExtractContext,
  jsDocComments: JsDocEntry[],
  source: string,
  ownerKind: string = "function",
) {
  if (!params?.length) return;
  const { symbols, functionParams, relPath, lineMap } = ctx;
  const names = namesHere(ctx);
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    const defaultText =
      p?.type === "AssignmentPattern" && p.right
        ? source.slice(p.right.start, p.right.end)
        : null;
    const named = p?.type === "AssignmentPattern" ? p.left : p;
    const decorator =
      p && "decorators" in p && !named?.type.endsWith("Pattern")
        ? p.decorators?.[0]
        : undefined;
    const type =
      p &&
      patternType(
        p,
        names,
        i === 0 ? ctx.valuesOfThenCallbacks.get(params) : undefined,
      );
    for (const parsed of walkPattern(p)) {
      const { id, typeAnnotation, isRest, isOptional } = parsed;
      const lineStart = offsetToLine(lineMap, id.start);
      const lineStartOffset = lineMap[lineStart - 1] ?? 0;
      const typeStr = typeAnnotation ? stringifyTypeNode(typeAnnotation) : null;
      const prefix = isRest ? "..." : "";
      const suffix = isOptional ? "?" : "";
      const sig = typeStr
        ? `${prefix}${id.name}${suffix}: ${typeStr}`
        : `${prefix}${id.name}${suffix}`;
      symbols.push({
        file_path: relPath,
        name: id.name,
        kind: "param",
        line_start: lineStart,
        line_end: lineStart,
        signature: sig,
        is_exported: 0,
        is_default_export: 0,
        members: null,
        doc_comment:
          findJsDoc(jsDocComments, id.start, source) ??
          (decorator
            ? findJsDoc(jsDocComments, decorator.start, source)
            : null),
        value: null,
        parent_name: parentName,
        visibility: null,
        name_column_start: id.start - lineStartOffset,
        name_column_end: identifierEnd(id) - lineStartOffset,
        scope_local_id: scopeLocalId,
        class_scope_id:
          p?.type === "TSParameterProperty"
            ? ctx.thisClass.current()?.scopeId
            : undefined,
        value_type: bindingType(parsed, type),
      });
      if (parentName) {
        functionParams.push({
          file_path: relPath,
          owner_name: parentName,
          owner_kind: ownerKind,
          position: i,
          name: id.name,
          type_text: typeAnnotation
            ? writtenType(typeAnnotation, ctx, source)
            : null,
          default_text: defaultText,
          is_rest: isRest ? 1 : 0,
          is_optional: isOptional ? 1 : 0,
          line_start: lineStart,
          column_start: id.start - lineStartOffset,
          column_end: identifierEnd(id) - lineStartOffset,
        });
      }
    }
  }
}

export function pushDestructuredVars(
  pattern: Pattern | null | undefined,
  scopeLocalId: number,
  parentName: string | null,
  varKind: string,
  ctx: ExtractContext,
  init?: Expression | null,
  exportFlags?: (
    name: string,
  ) => Pick<SymbolRow, "is_exported" | "is_default_export">,
) {
  if (!pattern) return;
  const { symbols, relPath, lineMap } = ctx;
  const names = namesHere(ctx);
  const type = patternType(
    pattern,
    names,
    init ? valueTypeOf(init, names) : undefined,
  );
  for (const parsed of walkPattern(pattern)) {
    const { id, typeAnnotation, isRest } = parsed;
    const lineStart = offsetToLine(lineMap, id.start);
    const lineStartOffset = lineMap[lineStart - 1] ?? 0;
    const typeStr = typeAnnotation ? stringifyTypeNode(typeAnnotation) : null;
    const prefix = isRest ? "..." : "";
    const sig = typeStr
      ? `${prefix}${id.name}: ${typeStr}`
      : `${prefix}${id.name}`;
    symbols.push({
      file_path: relPath,
      name: id.name,
      kind: varKind,
      line_start: lineStart,
      line_end: lineStart,
      signature: sig,
      is_exported: 0,
      is_default_export: 0,
      ...exportFlags?.(id.name),
      members: null,
      doc_comment: null,
      value: null,
      parent_name: parentName,
      visibility: null,
      name_column_start: id.start - lineStartOffset,
      name_column_end: identifierEnd(id) - lineStartOffset,
      scope_local_id: scopeLocalId,
      value_type: bindingType(parsed, type),
    });
  }
}
