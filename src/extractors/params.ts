/**
 * Function/method parameter + variable-destructuring symbol emission.
 * Helpers called from the function-shape handlers in `symbolsExtractor`
 * / `scopesExtractor` so the caller's already-pushed scope is the
 * binding's scope_local_id. `walkPattern` handles Identifier /
 * AssignmentPattern / RestElement / TSParameterProperty / ObjectPattern
 * / ArrayPattern recursively.
 */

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
import type { JsDocEntry } from "./jsdoc";
import { findJsDoc } from "./jsdoc";
import { identifierEnd, offsetToLine } from "./offsets";
import { stringifyTypeNode, valueTypeName } from "./type-stringify";
import type { ExtractContext } from "./types";

interface PatternBinding {
  id: BindingIdentifier;
  typeAnnotation: TSType | null;
  isRest: boolean;
  isOptional: boolean;
}

/**
 * Recursively yield every leaf Identifier binding in a binding-position
 * pattern. Handles `function f(a, { b, c: x } = {}, ...rest)`-style
 * destructuring + TS parameter properties.
 */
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
): Generator<PatternBinding> {
  if (!p) return;
  if (p.type === "Identifier") {
    yield {
      id: p,
      typeAnnotation: p.typeAnnotation?.typeAnnotation ?? null,
      isRest: false,
      isOptional: hasOptionalMarker(p),
    };
    return;
  }
  if (p.type === "AssignmentPattern") {
    yield* walkPattern(p.left);
    return;
  }
  if (p.type === "RestElement") {
    for (const inner of walkPattern(p.argument)) {
      yield { ...inner, isRest: true };
    }
    return;
  }
  if (p.type === "ObjectPattern") {
    for (const prop of p.properties ?? []) {
      if (prop.type === "RestElement") {
        for (const inner of walkPattern(prop.argument)) {
          yield { ...inner, isRest: true };
        }
      } else {
        // Property — shorthand `{ a }` has value === key; renamed
        // `{ a: b }` binds the local name `b`. Either way the binding
        // is the `value` slot.
        yield* walkPattern(prop.value);
      }
    }
    return;
  }
  if (p.type === "ArrayPattern") {
    for (const el of p.elements ?? []) {
      yield* walkPattern(el);
    }
    return;
  }
  if (p.type === "TSParameterProperty" && p.parameter) {
    yield* walkPattern(p.parameter);
  }
}

/**
 * Push type-parameter symbols (kind='type-param') for a generic
 * function/class. Caller's already-pushed scope is the type-param's
 * scope_local_id. Interfaces/type aliases skipped — they don't push
 * their own scope, so same-letter type params (`interface A<T>`,
 * `interface B<T>`) can't be disambiguated. Tracked as follow-up.
 */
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

/**
 * The annotation as written, on one line and without comments. The stringified
 * form of the signature leaves out function types, object types and literals,
 * which a search by type has to see.
 */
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

/** The default of `a = …`, also behind `private`; none for a pattern. */
function defaultOf(param: ParamPattern | undefined): Expression | undefined {
  const pattern =
    param?.type === "TSParameterProperty" ? param.parameter : param;
  return pattern?.type === "AssignmentPattern" &&
    pattern.left.type === "Identifier"
    ? pattern.right
    : undefined;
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
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    // Capture default-text from the AssignmentPattern wrapper before
    // walking into its left side; nested patterns inherit the same
    // default for now (rare case).
    const defaultText =
      p?.type === "AssignmentPattern" && p.right
        ? source.slice(p.right.start, p.right.end)
        : null;
    const named = p?.type === "AssignmentPattern" ? p.left : p;
    // `/** … */ @Inject(…) a`: a parameter's comment stands before its decorator.
    const decorator =
      p && "decorators" in p && !named?.type.endsWith("Pattern")
        ? p.decorators?.[0]
        : undefined;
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
        type_name: isRest
          ? undefined
          : valueTypeName(typeAnnotation, defaultOf(p)),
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

/**
 * Emit each leaf binding of a `const`/`let`/`var` destructuring as a
 * `kind=varKind` symbol in the declarator's scope. Same walker as
 * function params; the scope is the parent (declarator scope), not a
 * pushed function scope.
 */
export function pushDestructuredVars(
  pattern: Pattern | null | undefined,
  scopeLocalId: number,
  parentName: string | null,
  varKind: string,
  ctx: ExtractContext,
  exportFlags?: (
    name: string,
  ) => Pick<SymbolRow, "is_exported" | "is_default_export">,
) {
  if (!pattern) return;
  const { symbols, relPath, lineMap } = ctx;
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
    });
  }
}
