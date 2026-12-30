import type {
  ArrayExpression,
  ArrowFunctionExpression,
  Expression,
  Function,
  ParamPattern,
  PropertyKey,
  TSInterfaceDeclaration,
  TSIntersectionType,
  TSMethodSignature,
  TSType,
  TSTypeAliasDeclaration,
  TSTypeParameterDeclaration,
} from "oxc-parser";

import { withStep } from "../value-type";
import type { ValueRoot, ValueType } from "../value-type";
import { keyInBrackets } from "./member-key";
import { usesOfThisIn } from "./object-paths";
import { testLoadOf } from "./test-loaders";
import type { Mock } from "./test-loaders";
import type { ExtractContext } from "./types";
import { unwrapTypes } from "./unwrap-types";

export interface Names {
  self?: ValueRoot | undefined;
  onlyInsideFunction?: ReadonlyMap<string, () => ValueType | undefined>;
  mocks?: readonly Mock[];
  isInOpenObject?: boolean;
}

export const MEMBER_NAMES: Names = { self: "this" };

export function namesHere({ thisClass, mocks }: ExtractContext): Names {
  const current = thisClass.current();
  return {
    self: current && {
      this: current.scopeId,
      ...(current.isStatic && { isStatic: true }),
    },
    mocks,
  };
}

const isWrittenElsewhere = (value: Expression): boolean => {
  const { type } = unwrapTypes(value);
  return type === "Identifier" || type === "MemberExpression";
};

const LONGEST_CHAIN = 20;

const SAME_MEMBERS = new Set([
  "NonNullable",
  "Omit",
  "Partial",
  "Pick",
  "Readonly",
  "Required",
]);

const NOTHING = new Set(["TSNullKeyword", "TSUndefinedKeyword"]);

export function annotatedType(
  type: TSType | null | undefined,
  names: Names,
): ValueType | undefined {
  switch (type?.type) {
    case "TSTypeReference": {
      if (type.typeName.type !== "Identifier") return undefined;
      const { name } = type.typeName;
      if (names.onlyInsideFunction?.has(name)) return undefined;
      const argument = type.typeArguments?.params[0];
      if (name === "Promise") {
        return withStep(annotatedType(argument, names), "promise");
      }
      return argument && SAME_MEMBERS.has(name)
        ? annotatedType(argument, names)
        : name;
    }
    case "TSThisType": {
      return names.self && [names.self];
    }
    case "TSTypeLiteral": {
      return objectOf(
        type.members.map((member) =>
          member.type === "TSPropertySignature"
            ? [
                keyName(member.key, member.computed),
                annotatedType(member.typeAnnotation?.typeAnnotation, names),
              ]
            : [],
        ),
      );
    }
    case "TSParenthesizedType": {
      return annotatedType(type.typeAnnotation, names);
    }
    case "TSIntersectionType": {
      return typeWithMore(type, names);
    }
    case "TSUnionType": {
      const [only, ...others] = type.types.filter(
        ({ type: kind }) => !NOTHING.has(kind),
      );
      return others.length === 0 ? annotatedType(only, names) : undefined;
    }
    default: {
      return undefined;
    }
  }
}

function typeWithMore(
  { types }: TSIntersectionType,
  names: Names,
): ValueType | undefined {
  const added = types.filter((type) => type.type === "TSTypeLiteral");
  const [only, ...others] = types.filter(
    (type) => type.type !== "TSTypeLiteral",
  );
  const type = others.length === 0 ? annotatedType(only, names) : undefined;
  const without = added
    .flatMap(({ members }) => members)
    .map((member) =>
      member.type === "TSPropertySignature" ||
      member.type === "TSMethodSignature"
        ? keyName(member.key, member.computed)
        : undefined,
    );
  return type !== undefined && without.every((name) => name !== undefined)
    ? [{ type, without }]
    : undefined;
}

export function valueTypeOf(
  node: Expression,
  names: Names,
  depth = 0,
): ValueType | undefined {
  if (depth > LONGEST_CHAIN) return undefined;
  const inner = (part: Expression) => valueTypeOf(part, names, depth + 1);
  switch (node.type) {
    case "ParenthesizedExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "ChainExpression": {
      return inner(node.expression);
    }
    case "TSAsExpression":
    case "TSTypeAssertion": {
      return isConst(node.typeAnnotation)
        ? inner(node.expression)
        : annotatedType(node.typeAnnotation, names);
    }
    case "Identifier": {
      return namedValue(node.name, names);
    }
    case "ThisExpression": {
      return names.self && [names.self];
    }
    case "MemberExpression": {
      if (node.computed) {
        const key = keyInBrackets(node);
        return key && withStep(inner(node.object), `.${key.name}`);
      }
      const hash = node.property.type === "PrivateIdentifier" ? "#" : "";
      return withStep(inner(node.object), `.${hash}${node.property.name}`);
    }
    case "NewExpression": {
      return withStep(inner(node.callee), "new");
    }
    case "AwaitExpression": {
      return withStep(inner(node.argument), "await");
    }
    case "ImportExpression": {
      return node.source.type === "Literal" &&
        typeof node.source.value === "string"
        ? [{ import: node.source.value }, "promise"]
        : undefined;
    }
    case "CallExpression": {
      const load = testLoadOf(node, names.mocks ?? []);
      if (load) {
        const module = { import: load.path };
        return load.isPromise ? [module, "promise"] : [module];
      }
      const [argument] = node.arguments;
      if (isPromiseAll(node.callee) && argument?.type === "ArrayExpression") {
        return withStep(settledElements(argument.elements, inner), "promise");
      }
      const isName =
        argument?.type === "Identifier" ||
        argument?.type === "MemberExpression";
      const passed = isName ? inner(argument) : undefined;
      return withStep(inner(node.callee), passed === undefined ? [] : [passed]);
    }
    case "ObjectExpression": {
      const spread = node.properties.findLastIndex(
        ({ type }) => type === "SpreadElement",
      );
      const { mayReplace, read } = usesOfThisIn(node);
      const isOpen = names.isInOpenObject === true || mayReplace;
      return objectOf(
        node.properties.slice(spread + 1).map((property) => {
          if (property.type !== "Property" || property.kind !== "init") {
            return [];
          }
          const { key, computed, value } = property;
          const name = keyName(key, computed);
          const isInOpenObject =
            isOpen || (name !== undefined && read.has(name));
          const type = valueTypeOf(
            value,
            { ...names, isInOpenObject },
            depth + 1,
          );
          return [
            name,
            type !== undefined && isOpen && isWrittenElsewhere(value)
              ? [{ type, isReplaceable: true }]
              : type,
          ];
        }),
      );
    }
    default: {
      return undefined;
    }
  }
}

function namedValue(
  name: string,
  { onlyInsideFunction }: Names,
): ValueType | undefined {
  const inside = onlyInsideFunction?.get(name);
  return inside ? inside() : [name];
}

function isConst(type: TSType): boolean {
  return (
    type.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    type.typeName.name === "const"
  );
}

function isPromiseAll(callee: Expression): boolean {
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Promise" &&
    callee.property.name === "all"
  );
}

function settledElements(
  elements: ArrayExpression["elements"],
  valueOf: (element: Expression) => ValueType | undefined,
): ValueType | undefined {
  const spread = elements.findIndex(
    (element) => element?.type === "SpreadElement",
  );
  return objectOf(
    elements
      .slice(0, spread < 0 ? undefined : spread)
      .map((element, index) =>
        element === null || element.type === "SpreadElement"
          ? []
          : [String(index), withStep(valueOf(element), "await")],
      ),
  );
}

export function keyName(
  key: PropertyKey,
  isComputed: boolean,
): string | undefined {
  if (key.type === "Identifier") return isComputed ? undefined : key.name;
  return key.type === "Literal" ? String(key.value) : undefined;
}

function objectOf(
  properties: readonly (readonly [string?, ValueType?])[],
): ValueType | undefined {
  const known = Object.entries(
    Object.fromEntries(
      properties.flatMap(([name, type]) =>
        name === undefined ? [] : [[name, type]],
      ),
    ),
  ).filter((entry): entry is [string, ValueType] => entry[1] !== undefined);
  return known.length === 0 ? undefined : Object.fromEntries(known);
}

const isNamed = (type: TSType | null | undefined, name: string): boolean =>
  type?.type === "TSTypeReference" &&
  type.typeName.type === "Identifier" &&
  type.typeName.name === name;

function typesThatConstruct(
  type: TSType | null | undefined,
  created: string,
): string[] | undefined {
  switch (type?.type) {
    case "TSConstructorType": {
      return isNamed(type.returnType.typeAnnotation, created) ? [] : undefined;
    }
    case "TSTypeReference": {
      return type.typeName.type === "Identifier" &&
        isNamed(type.typeArguments?.params[0], created)
        ? [type.typeName.name]
        : undefined;
    }
    case "TSParenthesizedType": {
      return typesThatConstruct(type.typeAnnotation, created);
    }
    case "TSUnionType": {
      const parts = type.types.map((part) => typesThatConstruct(part, created));
      return parts.every((part) => part !== undefined)
        ? parts.flat()
        : undefined;
    }
    default: {
      return undefined;
    }
  }
}

const unknown = () => undefined;

export function ownTypeNames(
  typeParameters: TSTypeParameterDeclaration | null | undefined,
): Map<string, () => ValueType | undefined> {
  return new Map(
    typeParameters?.params.map(({ name }) => [name.name, unknown]),
  );
}

export function aliasedType({
  typeParameters,
  typeAnnotation,
}: TSTypeAliasDeclaration): ValueType | undefined {
  const created = typeParameters?.params[0]?.name.name;
  const constructs =
    created === undefined
      ? undefined
      : typesThatConstruct(typeAnnotation, created);
  return constructs === undefined
    ? annotatedType(typeAnnotation, {
        onlyInsideFunction: ownTypeNames(typeParameters),
      })
    : [{ constructs }];
}

export function constructedByInterface({
  typeParameters,
  body,
}: TSInterfaceDeclaration): ValueType | undefined {
  const created = typeParameters?.params[0]?.name.name;
  return created !== undefined &&
    body.body.some(
      (member) =>
        member.type === "TSConstructSignatureDeclaration" &&
        isNamed(member.returnType?.typeAnnotation, created),
    )
    ? [{ constructs: [] }]
    : undefined;
}

export function annotatedResult({
  typeParameters,
  params,
  returnType,
}: Function | ArrowFunctionExpression | TSMethodSignature):
  | ValueType
  | undefined {
  const result = returnType?.typeAnnotation;
  if (!result) return undefined;
  const own = ownTypeNames(typeParameters);
  const isPromise = isNamed(result, "Promise");
  const settled =
    isPromise && result.type === "TSTypeReference"
      ? result.typeArguments?.params[0]
      : result;
  const instance = instanceOfArgument(settled, params[0], own);
  if (instance === undefined) {
    return annotatedType(result, { ...MEMBER_NAMES, onlyInsideFunction: own });
  }
  return isPromise ? withStep(instance, "promise") : instance;
}

function instanceOfArgument(
  result: TSType | undefined,
  parameter: ParamPattern | undefined,
  typeParameters: ReadonlyMap<string, unknown>,
): ValueType | undefined {
  if (
    result?.type !== "TSTypeReference" ||
    result.typeName.type !== "Identifier" ||
    parameter?.type !== "Identifier"
  ) {
    return undefined;
  }
  const taken = parameter.typeAnnotation?.typeAnnotation;
  const { name } = result.typeName;
  const argument = typeParameters.has(name)
    ? typesThatConstruct(taken, name)
    : undefined;
  return argument && [{ argument }, "new"];
}
