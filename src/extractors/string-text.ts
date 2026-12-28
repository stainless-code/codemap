import type { Expression } from "oxc-parser";

export function stringText(node: Expression): string | undefined {
  if (node.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  if (node.type !== "BinaryExpression" || node.operator !== "+") {
    return undefined;
  }
  const left = stringText(node.left as Expression);
  const right = left === undefined ? undefined : stringText(node.right);
  return right === undefined ? undefined : `${left}${right}`;
}
