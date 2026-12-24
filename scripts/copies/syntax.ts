import type { Node } from "oxc-parser";

import { oxcParser } from "../../src/lazy-packages";

function childrenOf(node: Node): Node[] {
  const keys =
    (oxcParser().visitorKeys as Record<string, readonly string[]>)[node.type] ??
    [];
  return keys
    .flatMap((key) => (node as unknown as Record<string, Node | Node[]>)[key])
    .filter((child) => child !== null && child !== undefined);
}

export function* nodesIn(node: Node): Generator<Node> {
  yield node;
  for (const child of childrenOf(node)) yield* nodesIn(child);
}

export interface Edit {
  start: number;
  end: number;
  text: string;
}

export function applyEdits(source: string, edits: readonly Edit[]): string {
  let edited = source;
  for (const { start, end, text } of edits.toSorted(
    (x, y) => y.start - x.start || y.end - x.end,
  )) {
    edited = edited.slice(0, start) + text + edited.slice(end);
  }
  return edited;
}

export function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)]!;
}

export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  return items
    .map((item) => ({ item, order: random() }))
    .toSorted((x, y) => x.order - y.order)
    .map(({ item }) => item);
}

export function renameLocals(root: Node, locals: ReadonlySet<string>): Edit[] {
  const edits: Edit[] = [];
  const visit = (node: Node): void => {
    if (
      /^TS(?!AsExpression|TypeAssertion|NonNull|Satisfies|Instantiation|ParameterProperty)/.test(
        node.type,
      )
    )
      return;
    switch (node.type) {
      case "Identifier": {
        if (locals.has(node.name)) {
          edits.push({
            start: node.start,
            end: node.start + node.name.length,
            text: `${node.name}Renamed`,
          });
        }
        break;
      }
      case "MemberExpression": {
        visit(node.object);
        if (node.computed) visit(node.property);
        return;
      }
      case "Property": {
        if (node.shorthand && node.key.type === "Identifier") {
          edits.push({
            start: node.start,
            end: node.start,
            text: `${node.key.name}: `,
          });
        } else if (node.computed) visit(node.key);
        visit(node.value);
        return;
      }
      case "MethodDefinition":
      case "PropertyDefinition": {
        if (node.value) visit(node.value);
        return;
      }
      default:
    }
    for (const child of childrenOf(node)) visit(child);
  };
  visit(root);
  return edits;
}
