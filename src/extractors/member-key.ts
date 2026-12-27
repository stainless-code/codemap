import type { MemberExpression, Span } from "oxc-parser";

export interface MemberKey extends Span {
  name: string;
}

const NOT_IN_A_PATH = /^#|[.[\]\r\n]/;

function writtenInBrackets({
  computed,
  property,
}: MemberExpression): string | undefined {
  if (!computed) return undefined;
  if (property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return property.type === "TemplateLiteral" &&
    property.expressions.length === 0
    ? (property.quasis[0]?.value.cooked ?? undefined)
    : undefined;
}

export function keyInBrackets(node: MemberExpression): MemberKey | undefined {
  const name = writtenInBrackets(node);
  const start = node.property.start + 1;
  const end = node.property.end - 1;
  const isSameInSource = name?.length === end - start;
  return name && isSameInSource && !NOT_IN_A_PATH.test(name)
    ? { name, start, end }
    : undefined;
}

export function hasOpenKey(node: MemberExpression): boolean {
  const { computed, property } = node;
  if (!computed || keyInBrackets(node) !== undefined) return false;
  if (property.type === "Literal") {
    return (
      typeof property.value === "string" && !property.value.startsWith("#")
    );
  }
  return !(
    property.type === "MemberExpression" &&
    property.object.type === "Identifier" &&
    property.object.name === "Symbol"
  );
}
