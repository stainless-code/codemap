import type {
  ArrowFunctionExpression,
  Expression,
  Function,
  PropertyKey,
  TSMethodSignature,
  TSType,
  TSTypeAliasDeclaration,
  TSTypeParameterDeclaration,
} from "oxc-parser";

import { withStep } from "../value-type";
import type { ValueRoot, ValueType } from "../value-type";
import type { ExtractContext } from "./types";

export interface Names {
  self?: ValueRoot | undefined;
  onlyInsideFunction?: ReadonlyMap<string, () => ValueType | undefined>;
}

export const MEMBER_NAMES: Names = { self: "this" };

export function namesHere({ thisClass }: ExtractContext): Names {
  const current = thisClass.current();
  return {
    self: current && {
      this: current.scopeId,
      ...(current.isStatic && { isStatic: true }),
    },
  };
}

const LONGEST_CHAIN = 20;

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
      return name === "Promise"
        ? withStep(
            annotatedType(type.typeArguments?.params[0], names),
            "promise",
          )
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
      if (node.computed) return undefined;
      const hash = node.property.type === "PrivateIdentifier" ? "#" : "";
      return withStep(inner(node.object), `.${hash}${node.property.name}`);
    }
    case "NewExpression": {
      return withStep(inner(node.callee), "new");
    }
    case "AwaitExpression": {
      return withStep(inner(node.argument), "await");
    }
    case "CallExpression": {
      const [argument] = node.arguments;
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
      return objectOf(
        node.properties
          .slice(spread + 1)
          .map((property) =>
            property.type === "Property" && property.kind === "init"
              ? [
                  keyName(property.key, property.computed),
                  inner(property.value),
                ]
              : [],
          ),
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
  return annotatedType(typeAnnotation, {
    onlyInsideFunction: ownTypeNames(typeParameters),
  });
}

export function annotatedResult({
  typeParameters,
  returnType,
}: Function | ArrowFunctionExpression | TSMethodSignature):
  | ValueType
  | undefined {
  return annotatedType(returnType?.typeAnnotation, {
    ...MEMBER_NAMES,
    onlyInsideFunction: ownTypeNames(typeParameters),
  });
}
