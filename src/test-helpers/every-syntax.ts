import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import type { Program } from "oxc-parser";
import ts from "typescript";

type Fields = Record<string, unknown>;

interface Shape {
  kinds: string[];
  properties: Map<string, ts.TypeNode>;
}

export interface Meaning {
  isLeftOut(kind: string): boolean;
  isOnlyAroundCode(kind: string): boolean;
  hasMeaning(kind: string, property: string): boolean;
}

export interface Change {
  kind: string;
  property: string;
  programs: Program[];
  meanings: number;
}

const require = createRequire(import.meta.url);
const parserFolder = require.resolve("oxc-parser");
const DEFINITIONS = readFileSync(
  createRequire(parserFolder)
    .resolve("@oxc-project/types/package.json")
    .replace("package.json", "types.d.ts"),
  "utf8",
);

const NEVER_MISSING = new Set(["body", "value"]);
const NEVER_EMPTY = new Set(["declarations"]);

class Definitions {
  readonly shapes = new Map<string, Shape>();
  readonly #aliases = new Map<string, ts.TypeNode>();

  constructor() {
    const { statements } = ts.createSourceFile(
      "types.d.ts",
      DEFINITIONS,
      ts.ScriptTarget.Latest,
    );
    for (const statement of statements) {
      if (ts.isTypeAliasDeclaration(statement)) {
        this.#aliases.set(statement.name.text, statement.type);
      }
    }
    for (const statement of statements) {
      if (ts.isInterfaceDeclaration(statement)) this.#addShape(statement);
    }
  }

  options(type: ts.TypeNode): ts.TypeNode[] {
    if (ts.isUnionTypeNode(type)) {
      return type.types.flatMap((option) => this.options(option));
    }
    if (ts.isIntersectionTypeNode(type))
      return this.options(type.types.at(-1)!);
    if (ts.isTypeReferenceNode(type)) {
      const alias = this.#aliases.get(nameOf(type));
      if (alias) return this.options(alias);
    }
    return [type];
  }

  shapeOf(type: ts.TypeNode): Shape | undefined {
    return ts.isTypeReferenceNode(type)
      ? this.shapes.get(nameOf(type))
      : undefined;
  }

  #addShape({ name, members }: ts.InterfaceDeclaration): void {
    const properties = new Map<string, ts.TypeNode>();
    for (const member of members) {
      if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
        properties.set(member.name.text, member.type!);
      }
    }
    const kind = properties.get("type");
    if (kind === undefined) return;
    properties.delete("type");
    properties.delete("parent");
    const kinds = this.options(kind).map((type) => literalOf(type) as string);
    this.shapes.set(name.text, { kinds, properties });
  }
}

const nameOf = ({ typeName }: ts.TypeReferenceNode): string =>
  ts.isIdentifier(typeName) ? typeName.text : typeName.right.text;

function literalOf(type: ts.TypeNode): unknown {
  if (!ts.isLiteralTypeNode(type)) return undefined;
  const { literal } = type;
  if (ts.isStringLiteral(literal)) return literal.text;
  if (literal.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (literal.kind === ts.SyntaxKind.FalseKeyword) return false;
  return null;
}

export class EverySyntax {
  readonly #definitions = new Definitions();
  readonly #meaning: Meaning;

  constructor(meaning: Meaning) {
    this.#meaning = meaning;
  }

  kinds(): Set<string> {
    const shapes = [...this.#definitions.shapes.values()];
    return new Set(shapes.flatMap(({ kinds }) => kinds));
  }

  propertiesOf(kind: string): Set<string> {
    const shapes = [...this.#definitions.shapes.values()].filter(({ kinds }) =>
      kinds.includes(kind),
    );
    return new Set(shapes.flatMap(({ properties }) => [...properties.keys()]));
  }

  *changes(): Generator<Change> {
    for (const [shape, inProgram] of this.#waysIntoProgram()) {
      for (const kind of shape.kinds) {
        if (this.#meaning.isLeftOut(kind)) continue;
        yield* this.#changesOf(kind, shape, inProgram);
      }
    }
  }

  *#changesOf(
    kind: string,
    shape: Shape,
    inProgram: (node: Fields) => Program,
  ): Generator<Change> {
    const node = this.#sample(shape, kind, "x");
    const optional: string[] = [];
    for (const [property, type] of shape.properties) {
      if (!this.#meaning.hasMeaning(kind, property)) continue;
      const values = this.#values(type).filter(
        (value) => !isExpressionAsStatement(property, value),
      );
      const programs = values.map((value) =>
        inProgram({ ...node, [property]: value }),
      );
      if (values.includes(null) && values.some(isNode)) optional.push(property);
      yield this.#change(kind, property, programs);
    }
    const child = this.#sampleOf("IdentifierReference", "x");
    const nothing = Object.fromEntries(optional.map((name) => [name, null]));
    const oneOfThem = optional.map((name) =>
      inProgram({ ...node, ...nothing, [name]: child }),
    );
    yield this.#change(kind, optional.join(" or "), oneOfThem);
  }

  #change(kind: string, property: string, programs: Program[]): Change {
    const meanings = new Set(programs.map((each) => this.#meaningOf(each)));
    return { kind, property, programs, meanings: meanings.size };
  }

  #meaningOf(value: unknown): string {
    if (Array.isArray(value)) {
      return `[${value.map((each) => this.#meaningOf(each)).join()}]`;
    }
    if (!isNode(value))
      return `${typeof value} ${JSON.stringify(value, asText)}`;
    const node = value as Fields;
    const kind = String(node["type"]);
    const parts = Object.entries(node)
      .filter(([property]) => this.#meaning.hasMeaning(kind, property))
      .map(([property, inner]) => {
        const isKey = property === "key" || property === "id";
        const isName = isKey && node["computed"] === false;
        const name = isName ? nameOfKey(inner as Fields) : undefined;
        return `${property}: ${name ?? this.#meaningOf(inner)}`;
      });
    return `{${parts.join()}}`;
  }

  *#waysIntoProgram(): Generator<[Shape, (node: Fields) => Program]> {
    const { shapes } = this.#definitions;
    const program = shapes.get("Program")!;
    const seen = new Set([program]);
    const queue: [Shape, (node: Fields) => Program][] = [
      [program, (node) => node as unknown as Program],
    ];
    for (const [shape, inProgram] of queue) {
      yield [shape, inProgram];
      const [kind] = shape.kinds;
      const node = this.#sample(shape, kind!, "x");
      for (const [property, type] of shape.properties) {
        if (!this.#meaning.hasMeaning(kind!, property)) continue;
        for (const { child, isList } of this.#childrenIn(type)) {
          const isLeftOut = child.kinds.every((k) =>
            this.#meaning.isLeftOut(k),
          );
          if (seen.has(child) || isLeftOut) continue;
          seen.add(child);
          const isForStatements = isList && property === "body";
          const wrap = (inner: Fields): Program => {
            const one = isForStatements ? asStatement(inner) : inner;
            return inProgram({ ...node, [property]: isList ? [one] : one });
          };
          queue.push([child, wrap]);
        }
      }
    }
  }

  *#childrenIn(
    type: ts.TypeNode,
    isList = false,
  ): Generator<{ child: Shape; isList: boolean }> {
    for (const option of this.#definitions.options(type)) {
      const element = elementOf(option);
      const child = this.#definitions.shapeOf(option);
      if (element) yield* this.#childrenIn(element, true);
      else if (child) yield { child, isList };
    }
  }

  #values(type: ts.TypeNode): unknown[] {
    const values: unknown[] = [];
    let isFirstNode = true;
    for (const option of this.#definitions.options(type)) {
      const element = elementOf(option);
      const shape = this.#definitions.shapeOf(option);
      if (element) {
        const [one] = this.#values(element);
        values.push([], ...this.#values(element).map((value) => [value]));
        if (one !== undefined) values.push([one, one]);
      } else if (shape) {
        for (const kind of shape.kinds) {
          const isSkipped =
            this.#meaning.isLeftOut(kind) ||
            this.#meaning.isOnlyAroundCode(kind);
          if (isSkipped) continue;
          values.push(this.#sample(shape, kind, "x"));
          if (isFirstNode) values.push(this.#sample(shape, kind, "y"));
          isFirstNode = false;
        }
      } else values.push(...simpleValues(option));
    }
    return withoutRepeats(values);
  }

  #sample(shape: Shape, kind: string, text: string): Fields {
    const node: Fields = { type: kind, start: 0, end: 1 };
    for (const [property, type] of shape.properties) {
      if (property === "start" || property === "end") continue;
      node[property] = this.#simplest(type, NEVER_MISSING.has(property), text);
      if (NEVER_EMPTY.has(property)) {
        const element = elementOf(type)!;
        node[property] = [this.#simplest(element, true, text)];
      }
    }
    return node;
  }

  #sampleOf(name: string, text: string): Fields {
    const shape = this.#definitions.shapes.get(name)!;
    return this.#sample(shape, shape.kinds[0]!, text);
  }

  #simplest(type: ts.TypeNode, isNeeded: boolean, text: string): unknown {
    const options = this.#definitions.options(type);
    if (options.some((option) => elementOf(option))) return [];
    const simple = options.flatMap((option) => simpleValues(option, text));
    if (simple.includes(false)) return false;
    if (simple.includes(null) && !isNeeded) return null;
    const written = simple.find((value) => value !== null);
    if (written !== undefined) return written;
    const names = options.filter(ts.isTypeReferenceNode).map(nameOf);
    const name =
      names.find((each) => each.startsWith("Identifier")) ?? names[0];
    return name === undefined ? null : this.#sampleOf(name, text);
  }
}

function asStatement(node: Fields): Fields {
  const isExpression = String(node["type"]).endsWith("Expression");
  if (!isExpression) return node;
  return { type: "ExpressionStatement", start: 0, end: 1, expression: node };
}

function isExpressionAsStatement(property: string, value: unknown): boolean {
  const [one] = Array.isArray(value) ? (value as unknown[]) : [value];
  if (property !== "body" && property !== "declaration") return false;
  const kind = isNode(one) ? String((one as Fields)["type"]) : "";
  return /^(?:Class|Function)Expression$/.test(kind);
}

const nameOfKey = ({ type, name, value }: Fields): string | undefined => {
  if (type === "Identifier") return `name ${String(name)}`;
  return type === "Literal" ? `name ${String(value)}` : undefined;
};

const asText = (_: string, value: unknown): unknown =>
  typeof value === "bigint" || value instanceof RegExp ? String(value) : value;

const isNode = (value: unknown): boolean =>
  typeof value === "object" && value !== null && "type" in value;

function elementOf(type: ts.TypeNode): ts.TypeNode | undefined {
  if (ts.isArrayTypeNode(type)) return type.elementType;
  const isArray = ts.isTypeReferenceNode(type) && nameOf(type) === "Array";
  return isArray ? type.typeArguments![0] : undefined;
}

function simpleValues(type: ts.TypeNode, text?: string): unknown[] {
  if (ts.isLiteralTypeNode(type)) return [literalOf(type)];
  if (ts.isTupleTypeNode(type)) return [[]];
  if (ts.isTypeReferenceNode(type)) {
    const words = text === undefined ? ["x", "y"] : [text];
    if (nameOf(type) === "RegExp") return words.map((word) => new RegExp(word));
    if (nameOf(type) !== "TemplateElementValue") return [];
    return words.map((raw) => ({ raw, cooked: raw }));
  }
  switch (type.kind) {
    case ts.SyntaxKind.StringKeyword: {
      return text === undefined ? ["x", "y"] : [text];
    }
    case ts.SyntaxKind.BooleanKeyword: {
      return [false, true];
    }
    case ts.SyntaxKind.NumberKeyword: {
      return [1, 2];
    }
    case ts.SyntaxKind.BigIntKeyword: {
      return [1n, 2n];
    }
    default: {
      return [];
    }
  }
}

function withoutRepeats(values: readonly unknown[]): unknown[] {
  const known = new Map<string, unknown>();
  for (const value of values) {
    const text = JSON.stringify(value, asText);
    known.set(`${typeof value} ${text}`, value);
  }
  return [...known.values()];
}
