/**
 * Type stringification — oxc AST type nodes → source-text-ish strings
 * for `symbols.signature`. Returns `null` on unsupported shapes so
 * callers can omit the annotation. Tier 4 will reuse `stringifyTypeNode`
 * for `function_params.type_text` / `generic_params.constraint_text`.
 */

import type {
  ArrowFunctionExpression,
  Expression,
  Function,
  ParamPattern,
  TSQualifiedName,
  TSType,
  TSTypeParameterDeclaration,
  TSTypeName,
  TSTupleElement,
  TSTypeQueryExprName,
} from "oxc-parser";

/**
 * Resolve a TSQualifiedName chain to its full dot-joined identifier.
 * `tn.left` is itself a TSQualifiedName for ≥3-segment chains (`A.B.C`).
 */
function qualifiedNameOf(
  tn: TSTypeName | TSQualifiedName | TSTypeQueryExprName,
): string | null {
  if (!tn) return null;
  if (tn.type === "Identifier") return tn.name;
  if (tn.type === "TSQualifiedName") {
    const left = qualifiedNameOf(tn.left);
    const right = tn.right?.name;
    if (!left || !right) return null;
    return `${left}.${right}`;
  }
  return null;
}

export function stringifyTypeNode(
  node: TSType | TSTupleElement | null | undefined,
): string | null {
  if (!node) return null;
  switch (node.type) {
    case "TSTypeReference": {
      const name = qualifiedNameOf(node.typeName);
      if (!name) return null;
      const ta = node.typeArguments;
      if (ta?.params?.length) {
        const args = ta.params.map(stringifyTypeNode).filter(Boolean);
        if (args.length) return `${name}<${args.join(", ")}>`;
      }
      return name;
    }
    case "TSStringKeyword": {
      return "string";
    }
    case "TSNumberKeyword": {
      return "number";
    }
    case "TSBooleanKeyword": {
      return "boolean";
    }
    case "TSVoidKeyword": {
      return "void";
    }
    case "TSNullKeyword": {
      return "null";
    }
    case "TSUndefinedKeyword": {
      return "undefined";
    }
    case "TSAnyKeyword": {
      return "any";
    }
    case "TSNeverKeyword": {
      return "never";
    }
    case "TSUnknownKeyword": {
      return "unknown";
    }
    case "TSObjectKeyword": {
      return "object";
    }
    case "TSBigIntKeyword": {
      return "bigint";
    }
    case "TSSymbolKeyword": {
      return "symbol";
    }
    case "TSArrayType": {
      const elem = stringifyTypeNode(node.elementType);
      return elem ? `${elem}[]` : null;
    }
    case "TSUnionType": {
      const types = node.types?.map(stringifyTypeNode).filter(Boolean);
      return types?.length ? types.join(" | ") : null;
    }
    case "TSIntersectionType": {
      const types = node.types?.map(stringifyTypeNode).filter(Boolean);
      return types?.length ? types.join(" & ") : null;
    }
    case "TSTupleType": {
      const elems = node.elementTypes
        ?.map((item) => stringifyTypeNode(item))
        .filter(Boolean);
      return `[${elems?.join(", ") ?? ""}]`;
    }
    case "TSLiteralType": {
      return null;
    }
    case "TSTypeQuery": {
      const name = qualifiedNameOf(node.exprName);
      return name ? `typeof ${name}` : null;
    }
    case "TSTypeOperator": {
      const inner = stringifyTypeNode(node.typeAnnotation);
      return inner ? `${node.operator} ${inner}` : null;
    }
    case "TSThisType": {
      return "this";
    }
    default: {
      return null;
    }
  }
}

export function stringifyTypeParams(
  typeParameters: TSTypeParameterDeclaration | null | undefined,
): string {
  const params = typeParameters?.params;
  if (!params?.length) return "";
  const parts = params.map((p) => {
    const name = p.name.name;
    let s = name;
    if (p.constraint) {
      const c = stringifyTypeNode(p.constraint);
      if (c) s += ` extends ${c}`;
    }
    if (p.default) {
      const d = stringifyTypeNode(p.default);
      if (d) s += ` = ${d}`;
    }
    return s;
  });
  return `<${parts.join(", ")}>`;
}

export function buildFunctionSignature(
  name: string,
  node: Function | ArrowFunctionExpression,
): string {
  const typeParams = stringifyTypeParams(node?.typeParameters);
  const params = node?.params;
  let paramStr = "";
  if (params?.length) {
    paramStr = params.map(parameterName).join(", ");
  }
  let sig = `${name}${typeParams}(${paramStr})`;
  const returnType = node?.returnType?.typeAnnotation;
  if (returnType) {
    const rt = stringifyTypeNode(returnType);
    if (rt) sig += `: ${rt}`;
  }
  return sig;
}

/** `Store` for `Store`, `Store<T>` and `Store | null`; nothing for other types. */
export function typeNameOf(
  type: TSType | null | undefined,
): string | undefined {
  switch (type?.type) {
    case "TSTypeReference": {
      return type.typeName.type === "Identifier"
        ? type.typeName.name
        : undefined;
    }
    case "TSParenthesizedType": {
      return typeNameOf(type.typeAnnotation);
    }
    case "TSUnionType": {
      const [only, ...others] = type.types.filter(
        ({ type: kind }) =>
          kind !== "TSNullKeyword" && kind !== "TSUndefinedKeyword",
      );
      return others.length === 0 ? typeNameOf(only) : undefined;
    }
    default: {
      return undefined;
    }
  }
}

/** The type a variable or field is declared with, or the class it starts with. */
export function valueTypeName(
  annotation: TSType | null | undefined,
  init: Expression | null | undefined,
): string | undefined {
  if (annotation) return typeNameOf(annotation);
  if (init?.type !== "NewExpression") return undefined;
  const { callee } = init;
  if (callee.type === "Identifier") return callee.name;
  return callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier"
    ? `${callee.object.name}.${callee.property.name}`
    : undefined;
}

/** Structured function-shape columns for Tier 4 (`symbols.return_type`, etc.). */
export function functionShapeColumns(
  node: Function | ArrowFunctionExpression,
): {
  return_type: string | null;
  is_async: number;
  is_generator: number;
} {
  const returnType = node?.returnType?.typeAnnotation;
  const rt = returnType ? stringifyTypeNode(returnType) : null;
  return {
    return_type: rt,
    is_async: node?.async ? 1 : 0,
    is_generator: node?.generator ? 1 : 0,
  };
}

/**
 * Literal initialiser → string for `symbols.value`. Unwraps
 * `TSAsExpression` / `TSSatisfiesExpression`; handles unary `-N` and
 * interpolation-free template literals; returns `null` otherwise.
 */
export function extractLiteralValue(
  init: Expression | null | undefined,
): string | null {
  if (!init) return null;
  let node = init;
  if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression") {
    node = node.expression;
  }
  if (node.type === "Literal") {
    return node.value === null ? "null" : String(node.value);
  }
  if (
    node.type === "UnaryExpression" &&
    node.prefix &&
    node.operator === "-" &&
    node.argument?.type === "Literal" &&
    typeof node.argument.value === "number"
  ) {
    return String(-node.argument.value);
  }
  if (
    node.type === "TemplateLiteral" &&
    node.expressions?.length === 0 &&
    node.quasis?.length === 1
  ) {
    return node.quasis[0].value?.cooked ?? null;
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
