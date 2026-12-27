import type { Expression, MemberExpression, Span } from "oxc-parser";

import { stringText } from "./type-stringify";

export interface MemberKey extends Span {
  name: string;
}

const NOT_IN_A_PATH = /^#|[.[\]\r\n]/;

export function textInBrackets(node: MemberExpression): string | undefined {
  return node.computed ? stringText(node.property as Expression) : undefined;
}

export const keyInBrackets = (node: MemberExpression): MemberKey | undefined =>
  node.computed ? quotedKey(node.property as Expression) : undefined;

export function quotedKey(node: Expression): MemberKey | undefined {
  const name = stringText(node);
  const start = node.start + 1;
  const end = node.end - 1;
  const isSameInSource = name?.length === end - start;
  return name && isSameInSource && !NOT_IN_A_PATH.test(name)
    ? { name, start, end }
    : undefined;
}

export function isOpenKey(node: MemberExpression): boolean {
  const { computed, property } = node;
  return (
    computed &&
    property.type !== "Literal" &&
    textInBrackets(node) === undefined &&
    !(
      property.type === "MemberExpression" &&
      property.object.type === "Identifier" &&
      property.object.name === "Symbol"
    )
  );
}

export function writtenKey(node: MemberExpression): string | undefined {
  const text = textInBrackets(node);
  if (text !== undefined) {
    return text.startsWith("#") ? undefined : JSON.stringify(text);
  }
  if (!isOpenKey(node)) return undefined;
  const { property } = node;
  if (property.type === "Identifier") return property.name;
  return property.type === "MemberExpression" &&
    !property.computed &&
    property.object.type === "Identifier"
    ? `${property.object.name}.${property.property.name}`
    : "*";
}
