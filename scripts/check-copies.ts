#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";

import { parseSync, visitorKeys } from "oxc-parser";
import type { Node, Program } from "oxc-parser";

const USAGE = `usage: bun scripts/check-copies.ts <folder> <findings.jsonl>

Reads the source files again and checks every statement about copied code. Each
line of the file is a finding: a place, and how many other places have the same
code apart from the listed names, texts and pieces. Uses no code of the engine.`;

const ONLY_AROUND_CODE = new Set([
  "ExportNamedDeclaration",
  "ExpressionStatement",
  "JSXExpressionContainer",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);
const NO_CODE = new Set(
  `EmptyStatement ExportAllDeclaration ImportDeclaration JSXClosingElement
  JSXClosingFragment JSXEmptyExpression JSXOpeningFragment
  TSAbstractAccessorProperty TSAbstractMethodDefinition
  TSAbstractPropertyDefinition TSDeclareFunction TSEmptyBodyFunctionExpression
  TSImportEqualsDeclaration TSIndexSignature TSInterfaceDeclaration
  TSNamespaceExportDeclaration TSTypeAliasDeclaration`.split(/\s+/),
);
const ONLY_FOR_TYPES_OR_WRITING = new Set(
  `abstract accessibility bigint declare definite directive end exportKind
  name override range raw readonly selfClosing shorthand start type value
  AccessorProperty.optional ArrayPattern.optional AssignmentPattern.optional
  Identifier.optional MethodDefinition.optional ObjectPattern.optional
  PropertyDefinition.optional RestElement.optional
  TSModuleDeclaration.kind`.split(/\s+/),
);
const CHILDREN_WITHOUT_CODE = new Set(
  `implements returnType superTypeArguments typeAnnotation typeArguments
  typeParameters`.split(/\s+/),
);
const BRANCHES = new Set(["alternate", "body", "consequent"]);
const IS_OPERATION = /^(?:Binary|Logical)Expression$/;
const IS_NAME = /^(?:PrivateIdentifier|Identifier|Literal)$/;
const BRANCH_OF = /^(?:If|For|ForIn|ForOf|While|DoWhile|With)Statement|^else/;

interface Range {
  start: number;
  end: number;
}

interface Piece extends Range {
  except: Range[];
}

interface Side extends Range {
  file: string;
  startLine: number;
  endLine: number;
  onlyHere: Piece[];
  linesOnlyHere: number;
}

export interface Statement {
  a: Side;
  b: Side;
  names: [string, string][];
  values: [string, string][];
}

export interface Finding {
  otherPlaces: number;
  statements: Statement[];
}

interface Item extends Range {
  key: string;
  parent: Item | undefined;
  goesWithParent?: boolean;
  isSilent?: boolean;
  label: string;
  name?: string;
  value?: string;
  firstLine: number;
  lastLine: number;
}

interface Source {
  items: Item[];
  lineAt(offset: number): number;
}

type AnyNode = Node & Record<string, unknown>;
type NodeOf<T extends Node["type"]> = Extract<Node, { type: T }>;
type Operation = NodeOf<"BinaryExpression" | "LogicalExpression"> & AnyNode;

const isNode = (value: unknown): value is AnyNode =>
  typeof value === "object" && value !== null && "type" in value;

function isLeftOut(node: AnyNode, isTopLevel: boolean): boolean {
  if (NO_CODE.has(node.type) || node.declare === true) return true;
  switch (node.type) {
    case "JSXExpressionContainer": {
      return node.expression.type === "JSXEmptyExpression";
    }
    case "ExportNamedDeclaration": {
      return node.declaration === null;
    }
    case "VariableDeclaration": {
      return isTopLevel && onlyRequires(node);
    }
    case "PropertyDefinition": {
      return node.value === null;
    }
    case "MethodDefinition": {
      return node.value.body === null;
    }
    case "FunctionDeclaration": {
      return node.body === null;
    }
    default: {
      return false;
    }
  }
}

const onlyRequires = (node: Node): boolean =>
  node.type === "VariableDeclaration" &&
  node.declarations.every(({ init }) => {
    const called = init?.type === "MemberExpression" ? init.object : init;
    return (
      called?.type === "CallExpression" &&
      called.callee.type === "Identifier" &&
      called.callee.name === "require"
    );
  });

function withDecorators(node: AnyNode): Range {
  const decorators = "decorators" in node ? (node.decorators as Node[]) : [];
  const starts = [node, ...(decorators ?? [])].map(({ start }) => start);
  return { start: Math.min(...starts), end: node.end };
}

function trimmed(node: Node): Range {
  const { start, end } = node;
  if (node.type !== "JSXText" || node.raw === null) return { start, end };
  return {
    start: end - node.raw.trimStart().length,
    end: start + node.raw.trimEnd().length,
  };
}

const oneSpace = (text: string): string => text.replace(/\s+/g, " ");

function labelOf(node: AnyNode): string {
  const settings = Object.entries(node).flatMap(([key, value]) => {
    const isLeftOut =
      ONLY_FOR_TYPES_OR_WRITING.has(key) ||
      ONLY_FOR_TYPES_OR_WRITING.has(`${node.type}.${key}`) ||
      (visitorKeys[node.type] ?? []).includes(key) ||
      key === "regex";
    const isSet = value !== null && value !== undefined && value !== false;
    if (isLeftOut || !isSet) return [];
    return [`${key}=${JSON.stringify(value)}`];
  });
  return [node.type, ...settings].join(" ");
}

class Reader {
  readonly items: Item[] = [];
  readonly #lineStarts: number[];
  #parent: Item | undefined;

  constructor(source: string) {
    this.#lineStarts = [0];
    for (const { index } of source.matchAll(/\n/g)) {
      this.#lineStarts.push(index + 1);
    }
  }

  lineAt = (offset: number): number => {
    let [low, high] = [0, this.#lineStarts.length];
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (this.#lineStarts[middle]! <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };

  read(node: AnyNode, key = "", isTopLevel = false): void {
    if (isLeftOut(node, isTopLevel)) return;
    if (ONLY_AROUND_CODE.has(node.type)) {
      this.#open(node, key, "").isSilent = true;
      this.#children(node, key, isTopLevel);
      return;
    }
    const isWithoutBraces =
      this.#parent !== undefined &&
      BRANCH_OF.test(this.#parent.label) &&
      BRANCHES.has(key) &&
      node.type !== "BlockStatement";
    if (isWithoutBraces) {
      const block = this.#open(node, key, "BlockStatement");
      block.goesWithParent = true;
      this.#inside(block, () => this.read(node, "body"));
      return;
    }
    const item = this.#open(withDecorators(node), key, labelOf(node));
    if (IS_OPERATION.test(node.type)) {
      this.#operands(node as Operation, item);
      return;
    }
    const isKey = this.#nameOrText(node, item);
    this.#inside(item, () => {
      if (!isKey) this.#children(node);
    });
  }

  #operands(node: Operation, item: Item): void {
    const later: AnyNode[] = [];
    let first: AnyNode = node as AnyNode;
    while (
      first.type === node.type &&
      labelOf(first) === labelOf(node as AnyNode)
    ) {
      later.unshift((first as Operation).right as AnyNode);
      first = (first as Operation).left as AnyNode;
    }
    item.label += ` of ${later.length + 1}`;
    this.#inside(item, () => {
      this.read(first, "first operand");
      for (const operand of later) this.read(operand, "later operand");
    });
  }

  #inside(item: Item, read: () => void): void {
    const outer = this.#parent;
    this.#parent = item;
    read();
    this.#parent = outer;
    this.items.push({ ...item, label: "end" });
  }

  #open({ start, end }: Range, key: string, label: string): Item {
    const item: Item = {
      key,
      parent: this.#parent,
      start,
      end,
      label,
      firstLine: this.lineAt(start),
      lastLine: this.lineAt(end - 1),
    };
    this.items.push(item);
    return item;
  }

  #nameOrText(node: AnyNode, item: Item): boolean {
    if (item.key === "fixed key" && IS_NAME.test(node.type)) {
      const name =
        "name" in node ? node.name : (node as { value?: unknown }).value;
      const mark = node.type === "PrivateIdentifier" ? "private " : "";
      item.label = `key ${mark}${String(name)}`;
      return true;
    }
    if (node.type === "Identifier") item.name = node.name;
    else if (node.type === "Literal") {
      const isWord = node.value === null || typeof node.value === "boolean";
      if (isWord) item.label += ` ${String(node.value)}`;
      else {
        item.label += "regex" in node ? " regex" : ` ${typeof node.value}`;
        item.value = String(node.value);
      }
    } else if (node.type === "TemplateLiteral") {
      const texts = node.quasis.map(({ value }) => value.raw);
      item.value = oneSpace(texts.join("${}"));
    } else if ("name" in node && typeof node.name === "string") {
      item.label += ` ${node.name}`;
    }
    return false;
  }

  #children(node: AnyNode, inherited?: string, isTopLevel = false): void {
    const isKeyFixed = "computed" in node && node.computed === false;
    for (const key of visitorKeys[node.type] ?? []) {
      if (CHILDREN_WITHOUT_CODE.has(key)) continue;
      if (node.type === "TemplateLiteral" && key === "quasis") continue;
      const isFixed = isKeyFixed && (key === "key" || key === "property");
      const label =
        inherited ??
        (isFixed || (key === "id" && node.type === "TSEnumMember")
          ? "fixed key"
          : key);
      const child = node[key];
      if (key === "children") this.#markup(child as AnyNode[]);
      else if (Array.isArray(child)) {
        for (const each of child as (AnyNode | null)[]) {
          if (each)
            this.read(each, label, node.type === "Program" || isTopLevel);
          else this.#open(node, label, "nothing");
        }
      } else if (isNode(child)) {
        if (key === "alternate" && node.type === "IfStatement") {
          this.#else(node, child);
        } else this.read(child, label, isTopLevel);
      }
    }
  }

  #else({ consequent }: NodeOf<"IfStatement">, alternate: AnyNode): void {
    const range = { start: consequent.end, end: alternate.end };
    const item = this.#open(range, "", "else");
    this.#inside(item, () => this.read(alternate, "alternate"));
  }

  #markup(children: AnyNode[]): void {
    let text: (Range & { words: string }) | undefined;
    const write = () => {
      const words = text && oneSpace(text.words).trim();
      if (text && words) this.#open(text, "child", "text").value = words;
      text = undefined;
    };
    for (const child of children) {
      const words =
        child.type === "JSXText"
          ? child.value
          : child.type === "JSXExpressionContainer" &&
              child.expression.type === "Literal" &&
              typeof child.expression.value === "string" &&
              child.expression.value.trim() === ""
            ? " "
            : undefined;
      if (words === undefined) {
        write();
        this.read(child, "child");
      } else {
        const before = text?.words ?? "";
        const { start, end } = trimmed(child);
        text = {
          start: before.trim() === "" ? start : text!.start,
          end: words.trim() === "" ? (text?.end ?? end) : end,
          words: before + words,
        };
      }
    }
    write();
  }
}

function readSource(folder: string, file: string): Source {
  const source = readFileSync(join(folder, file), "utf8");
  const extension = extname(file);
  const lang = !extension.includes("ts")
    ? "jsx"
    : extension === ".tsx"
      ? "tsx"
      : "ts";
  const { program } = parseSync(file, source, { lang, preserveParens: false });
  return readProgram(program, source);
}

export function readProgram({ body }: Program, source: string): Source {
  const reader = new Reader(source);
  for (const statement of body) reader.read(statement as AnyNode, "", true);
  return { items: reader.items, lineAt: reader.lineAt };
}

const contains = (outer: Range, inner: Range): boolean =>
  inner.start >= outer.start && inner.end <= outer.end;

function isOnlyHere(item: Range, pieces: readonly Piece[]): boolean {
  let smallest = Infinity;
  let isOnly = false;
  const consider = (range: Range, isPiece: boolean): void => {
    const size = range.end - range.start;
    if (!contains(range, item) || size > smallest) return;
    if (size === smallest && isPiece) return;
    [smallest, isOnly] = [size, isPiece];
  };
  for (const piece of pieces) {
    consider(piece, true);
    for (const range of piece.except) consider(range, false);
  }
  return isOnly;
}

interface CheckedSide {
  same: Item[];
  onlyHere: Set<string>;
  problems: string[];
}

function checkSide(side: Side, { items, lineAt }: Source): CheckedSide {
  const problems: string[] = [];
  if (
    lineAt(side.start) !== side.startLine ||
    lineAt(side.end - 1) !== side.endLine
  ) {
    problems.push("the lines don't belong to the place");
  }
  const near = items.filter(
    ({ start, end }) => start < side.end && end > side.start,
  );
  const inside = near.filter((item) => contains(side, item));
  const cut = near.find(
    (item) => !item.isSilent && !contains(side, item) && !contains(item, side),
  );
  if (cut) {
    problems.push(
      `the place cuts through ${cut.label} in lines ${cut.firstLine} to ${cut.lastLine}`,
    );
  }
  if (!inside.some(({ start }) => start === side.start))
    problems.push("no code begins at the start");
  const same: Item[] = [];
  const lines = new Set<number>();
  const pieces = side.onlyHere.map((piece) => ({ piece, at: "", code: "" }));
  for (const item of inside) {
    let decides = item;
    while (decides.goesWithParent && decides.parent) decides = decides.parent;
    if (!isOnlyHere(decides, side.onlyHere)) {
      if (item.isSilent) continue;
      same.push(item);
      for (const each of pieces) {
        const isWhole = each.piece.except.some(
          ({ start, end }) => start === item.start && end === item.end,
        );
        if (isWhole && item.label === "end") each.code += "…";
      }
      continue;
    }
    if (!item.goesWithParent) lines.add(item.firstLine).add(item.lastLine);
    if (item.isSilent) continue;
    const { piece } = pieces.findLast((each) => contains(each.piece, item))!;
    const holder = pieces.find((each) => each.piece === piece)!;
    if (holder.code === "") holder.at = `${same.length} ${item.key}`;
    holder.code += `${item.label} ${item.name ?? item.value ?? ""}\n`;
  }
  if (pieces.some((piece) => piece.code === ""))
    problems.push("a listed piece holds no code");
  if (lines.size !== side.linesOnlyHere) {
    problems.push(
      `${side.linesOnlyHere} lines are said to be only here, but it is ${lines.size}`,
    );
  }
  const onlyHere = new Set(pieces.map(({ at, code }) => `${at} ${code}`));
  return { same, onlyHere, problems };
}

function compareLists(
  what: string,
  said: [string, string][],
  found: ReadonlyMap<string, [string, string]>,
): string[] {
  const listed = new Set(said.map((change) => JSON.stringify(change)));
  const problems: string[] = [];
  for (const key of found.keys())
    if (!listed.has(key)) problems.push(`${what} not listed: ${key}`);
  for (const key of listed)
    if (!found.has(key)) problems.push(`${what} listed, but not there: ${key}`);
  if (listed.size !== said.length) problems.push(`${what} listed twice`);
  return problems;
}

function usesAny(
  code: string,
  names: ReadonlyMap<string, [string, string]>,
): boolean {
  const words = new Set(code.split(/\s/));
  return [...names.values()].flat().some((name) => words.has(name));
}

export function checkStatement(
  statement: Statement,
  sourceOf: (file: string) => Source,
): string[] {
  const a = checkSide(statement.a, sourceOf(statement.a.file));
  const b = checkSide(statement.b, sourceOf(statement.b.file));
  const problems = [...a.problems, ...b.problems];
  const names = new Map<string, [string, string]>();
  const values = new Map<string, [string, string]>();
  const [keptA, keptB] = [new Set(a.same), new Set(b.same)];
  for (let at = 0; at < Math.max(a.same.length, b.same.length); at++) {
    const [one, other] = [a.same[at], b.same[at]];
    const isElsewhere =
      one?.parent !== undefined &&
      other?.parent !== undefined &&
      keptA.has(one.parent) &&
      keptB.has(other.parent) &&
      one.key !== other.key;
    if (one?.label !== other?.label || isElsewhere) {
      const describe = (item: Item | undefined) =>
        item
          ? `${item.key} ${item.label} in line ${item.firstLine}`
          : "nothing";
      problems.push(`different code: ${describe(one)} and ${describe(other)}`);
      return problems;
    }
    if (!one || !other || one.label === "end") continue;
    for (const [found, x, y] of [
      [names, one.name, other.name],
      [values, one.value, other.value],
    ] as const) {
      if (x !== undefined && y !== undefined && x !== y)
        found.set(JSON.stringify([x, y]), [x, y]);
    }
  }
  const equal = [...a.onlyHere].find(
    (code) => b.onlyHere.has(code) && !usesAny(code, names),
  );
  if (equal) problems.push(`listed as different, but equal: ${equal}`);
  return [
    ...problems,
    ...compareLists("name", statement.names, names),
    ...compareLists("value", statement.values, values),
  ];
}

export function sourcesIn(folder: string): (file: string) => Source {
  const known = new Map<string, Source>();
  return (file) => {
    const source = known.get(file) ?? readSource(folder, file);
    known.set(file, source);
    return source;
  };
}

const overlap = (x: Side, y: Side): boolean =>
  x.file === y.file && x.start < y.end && y.start < x.end;

export function checkFinding(
  { otherPlaces, statements }: Finding,
  sourceOf: (file: string) => Source,
): string[] {
  const problems = statements.flatMap((statement) =>
    checkStatement(statement, sourceOf),
  );
  if (otherPlaces !== statements.length || otherPlaces === 0) {
    problems.push(
      `${otherPlaces} other places said, ${statements.length} given`,
    );
  }
  const [first] = statements;
  const references = new Set(
    statements.map(({ a }) => `${a.file} ${a.start} ${a.end}`),
  );
  if (references.size > 1) problems.push("the places have several references");
  const places = first ? [first.a, ...statements.map(({ b }) => b)] : [];
  if (places.some((x, at) => places.slice(at + 1).some((y) => overlap(x, y)))) {
    problems.push("two places of one finding overlap");
  }
  return problems;
}

function report(folder: string, path: string): number {
  const sourceOf = sourcesIn(folder);
  const kinds = new Map<string, { count: number; example: string }>();
  let [findings, checked, wrong] = [0, 0, 0];
  for (const row of readFileSync(path, "utf8").trim().split("\n")) {
    const finding = JSON.parse(row) as Finding;
    const problems = checkFinding(finding, sourceOf);
    findings++;
    checked += finding.statements.length;
    if (problems.length > 0) wrong++;
    const { a, b } = finding.statements[0]!;
    for (const problem of problems) {
      const kind = problem.replace(/\d+/g, "N");
      const known = kinds.get(kind) ?? {
        count: 0,
        example: `${a.file}:${a.startLine} and ${b.file}:${b.startLine}: ${problem}`,
      };
      known.count++;
      kinds.set(kind, known);
    }
  }
  console.log(
    `${findings} findings with ${checked} statements, ${wrong} wrong`,
  );
  for (const { count, example } of kinds.values()) {
    console.log(`${count} × ${example}`);
  }
  return wrong;
}

if (import.meta.main) {
  const [folder, path] = process.argv.slice(2);
  if (folder === undefined || path === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  process.exitCode = report(folder, path) > 0 ? 1 : 0;
}
