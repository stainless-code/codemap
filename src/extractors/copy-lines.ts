import type {
  AccessorProperty,
  MethodDefinition,
  Node,
  Program,
  PropertyDefinition,
} from "oxc-parser";

import { CopyLineWriter } from "../copies/copy-lines";
import type { CopyLines, Origin } from "../copies/copy-lines";
import { oxcParser } from "../lazy-packages";
import { offsetToLine } from "./offsets";
import { walkPattern } from "./params";
import {
  hasMeaning,
  NODES_WITHOUT_MEANING,
  ONLY_AROUND_CODE,
} from "./without-meaning";

type NodeOf<T extends Node["type"]> = Extract<Node, { type: T }>;
type NodeType = Node["type"];
type Child = Node | null | undefined;
type WithKey =
  | NodeOf<"Property">
  | NodeOf<"TSEnumMember">
  | AccessorProperty
  | MethodDefinition
  | PropertyDefinition;

const LISTED_FROM = 3;

const LINES = new Set<NodeType>([
  "BreakStatement",
  "ClassDeclaration",
  "ContinueStatement",
  "DebuggerStatement",
  "Decorator",
  "DoWhileStatement",
  "ExportDefaultDeclaration",
  "ExpressionStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "FunctionDeclaration",
  "IfStatement",
  "JSXElement",
  "LabeledStatement",
  "MethodDefinition",
  "PropertyDefinition",
  "AccessorProperty",
  "ReturnStatement",
  "StaticBlock",
  "SwitchCase",
  "SwitchStatement",
  "TSEnumDeclaration",
  "TSEnumMember",
  "TSExportAssignment",
  "TSModuleDeclaration",
  "ThrowStatement",
  "TryStatement",
  "VariableDeclaration",
  "WhileStatement",
  "WithStatement",
]);

const NOT_COUNTED = new Set<NodeType>([
  "CatchClause",
  "ChainExpression",
  "ClassBody",
  "JSXElement",
  "JSXOpeningElement",
  "ObjectExpression",
  "TSEnumBody",
  "TSModuleBlock",
  "VariableDeclarator",
]);

const LOGIC = new Set<NodeType>([
  "AssignmentExpression",
  "AwaitExpression",
  "BinaryExpression",
  "CallExpression",
  "ConditionalExpression",
  "DoWhileStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "IfStatement",
  "ImportExpression",
  "LogicalExpression",
  "NewExpression",
  "SwitchCase",
  "SwitchStatement",
  "TaggedTemplateExpression",
  "ThrowStatement",
  "UnaryExpression",
  "UpdateExpression",
  "WhileStatement",
  "YieldExpression",
]);

const HOLDS_BRANCH = new Set<NodeType>([
  "BlockStatement",
  "CatchClause",
  "IfStatement",
]);

const BLOCKS = new Set<string>(["body", "cases", "consequent", "members"]);

const COMPARED_AS_CONTENT = new Set<string>([
  "Identifier.name",
  "JSXText.value",
  "Literal.value",
]);

function memoized<T>(read: (type: NodeType) => T): (type: NodeType) => T {
  const known = new Map<NodeType, T>();
  return (type) => {
    const value = known.get(type) ?? read(type);
    known.set(type, value);
    return value;
  };
}

const childrenOf = memoized((type): readonly string[] => {
  const keys = oxcParser().visitorKeys as Record<string, readonly string[]>;
  return (keys[type] ?? []).filter((key) => hasMeaning(type, key));
});

const isSetting = memoized((type) => {
  const known = new Map<string, boolean>([["type", false]]);
  return (key: string): boolean => {
    let answer = known.get(key);
    if (answer === undefined) {
      answer =
        hasMeaning(type, key) &&
        !COMPARED_AS_CONTENT.has(`${type}.${key}`) &&
        !childrenOf(type).includes(key);
      known.set(key, answer);
    }
    return answer;
  };
});

function settingsOf(node: Node): string {
  const isCounted = isSetting(node.type);
  let settings = "";
  for (const key of Object.keys(node)) {
    if (!isCounted(key)) continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (value === false || value === null || value === undefined) continue;
    const text = typeof value === "object" ? JSON.stringify(value) : value;
    settings += ` ${key}=${String(text)}`;
  }
  return settings;
}

const isAroundExpression = (
  node: Node,
): node is Extract<Node, { expression: Node }> =>
  ONLY_AROUND_CODE.has(node.type) &&
  !LINES.has(node.type) &&
  "expression" in node;

function isDeclarationOnly(node: Node): boolean {
  if ("declare" in node && node.declare === true) return true;
  if (node.type === "PropertyDefinition") return node.value === null;
  if (node.type === "MethodDefinition") return node.value.body === null;
  return node.type === "FunctionDeclaration" && node.body === null;
}

function isRequire(node: Node): boolean {
  return (
    node.type === "VariableDeclaration" &&
    node.declarations.every(({ init }) => {
      const from = init?.type === "MemberExpression" ? init.object : init;
      return (
        from?.type === "CallExpression" &&
        from.callee.type === "Identifier" &&
        from.callee.name === "require"
      );
    })
  );
}

function keyName(key: Node): string | undefined {
  if (key.type === "Identifier") return key.name;
  if (key.type === "PrivateIdentifier") return `private ${key.name}`;
  if (key.type === "Literal") return String(key.value);
  return undefined;
}

function isComponent({ name }: NodeOf<"JSXOpeningElement">): boolean {
  return name.type !== "JSXIdentifier" || /^[A-Z]/.test(name.name);
}

type MarkupChild = NodeOf<"JSXElement">["children"][number];

function isMarkupText(node: Node): boolean {
  if (node.type === "JSXText") return true;
  return (
    node.type === "JSXExpressionContainer" &&
    node.expression.type === "Literal" &&
    typeof node.expression.value === "string" &&
    node.expression.value.trim() === ""
  );
}

const isMarkupComment = (node: Node): boolean =>
  node.type === "JSXExpressionContainer" &&
  node.expression.type === "JSXEmptyExpression";

const textOf = (node: MarkupChild): NodeOf<"JSXText"> =>
  node.type === "JSXText"
    ? node
    : { ...node, type: "JSXText", value: " ", raw: " " };

const startOfWords = ({ end, value, raw }: NodeOf<"JSXText">): number =>
  end - (raw ?? value).trimStart().length;

const endOfWords = ({ start, value, raw }: NodeOf<"JSXText">): number =>
  start + (raw ?? value).trimEnd().length - 1;

class Walk {
  readonly #writer: CopyLineWriter;
  readonly #declared = new Set<Node>();

  constructor(lineMap: number[], origin?: Origin) {
    this.#writer = new CopyLineWriter(
      (offset) => offsetToLine(lineMap, offset),
      origin,
    );
  }

  program({ body }: Program): CopyLines {
    for (const statement of body) {
      if (isRequire(statement)) continue;
      this.#span(statement, "scopeOfNames", () => this.#block([statement]));
      this.#declared.clear();
    }
    return this.#writer.finish();
  }

  #node(node: Child): void {
    if (!node || NODES_WITHOUT_MEANING.has(node.type)) return;
    if (isDeclarationOnly(node)) return;
    if (isAroundExpression(node)) {
      this.#writer.placeAt(node.start, node.end - 1);
      this.#node(node.expression);
      return;
    }
    const kind = LINES.has(node.type) ? "line" : "ownLineIfLarge";
    this.#span(node, kind, () => this.#content(node));
  }

  #span(
    node: Node,
    kind: "scopeOfNames" | "line" | "ownLineIfLarge",
    write: () => void,
  ): void {
    const first = "decorators" in node ? node.decorators?.[0] : undefined;
    const start = Math.min(node.start, first?.start ?? node.start);
    this.#writer[kind](start, node.end - 1, write);
  }

  #label(node: Node, name = ""): void {
    if (ONLY_AROUND_CODE.has(node.type)) return;
    const label = `${node.type}${settingsOf(node)}${name}`;
    if (LOGIC.has(node.type)) this.#writer.logic(label);
    else if (NOT_COUNTED.has(node.type)) this.#writer.shape(label);
    else this.#writer.token(label);
  }

  #children(node: Node, except: readonly string[] = []): void {
    for (const key of childrenOf(node.type)) {
      if (except.includes(key)) continue;
      const child = (node as unknown as Record<string, Child | Child[]>)[key];
      if (Array.isArray(child)) {
        if (BLOCKS.has(key)) this.#writer.block(() => this.#block(child));
        else if (key === "decorators") this.#decorators(child as Node[]);
        else this.#list(child);
      } else if (child) this.#node(child);
      else if (key !== "decorators") this.#writer.shape(`no ${key}`);
    }
  }

  #list(nodes: readonly Child[]): void {
    this.#writer.shape(String(nodes.length));
    this.#items(nodes);
  }

  #items(nodes: readonly Child[]): void {
    this.#writer.list(() => {
      for (const node of nodes) {
        if (node) this.#node(node);
        else this.#writer.shape("nothing");
      }
    });
  }

  #block(nodes: readonly Child[]): void {
    for (const node of nodes) {
      if (node?.type === "BlockStatement") this.#blockAlone(node);
      else this.#node(node);
    }
  }

  #blockAlone(node: NodeOf<"BlockStatement">): void {
    this.#span(node, "line", () => {
      this.#writer.token(node.type);
      this.#content(node);
    });
  }

  #decorators(decorators: readonly Node[] | undefined): void {
    if (!decorators?.length) return;
    this.#writer.block(() => this.#block(decorators));
  }

  #declares(...patterns: Parameters<typeof walkPattern>[0][]): void {
    for (const pattern of patterns) {
      for (const { id } of walkPattern(pattern)) this.#declared.add(id);
    }
  }

  #content(node: Node): void {
    switch (node.type) {
      case "Identifier":
      case "Literal":
      case "TemplateLiteral": {
        const settings = settingsOf(node);
        if (settings !== "") this.#writer.shape(settings);
        this.#nameOrValue(node);
        return;
      }
      case "ObjectExpression": {
        this.#object(node);
        return;
      }
      case "ArrayExpression": {
        this.#array(node);
        return;
      }
      case "BinaryExpression":
      case "LogicalExpression": {
        this.#chain(node);
        return;
      }
      case "ChainExpression": {
        this.#label(node);
        this.#content(node.expression);
        return;
      }
      case "MemberExpression": {
        const name = node.computed ? undefined : keyName(node.property);
        this.#label(node, ` ${name ?? "[]"}`);
        this.#node(node.object);
        if (name === undefined) this.#node(node.property);
        return;
      }
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition":
      case "AccessorProperty":
      case "TSEnumMember": {
        this.#withKey(node);
        return;
      }
      case "ExportNamedDeclaration": {
        this.#node(node.declaration);
        return;
      }
      default: {
        this.#statement(node);
      }
    }
  }

  #statement(node: Node): void {
    switch (node.type) {
      case "IfStatement": {
        this.#label(node);
        this.#node(node.test);
        this.#node(node.consequent);
        this.#branch("else", node.alternate, node.consequent.end);
        return;
      }
      case "TryStatement": {
        this.#label(node);
        this.#node(node.block);
        this.#branch("catch", node.handler);
        this.#branch("finally", node.finalizer);
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        this.#loop(node);
        return;
      }
      case "JSXElement":
      case "JSXFragment": {
        this.#markup(node);
        return;
      }
      default: {
        this.#declaresOf(node);
        this.#label(node);
        this.#children(node);
      }
    }
  }

  #declaresOf(node: Node): void {
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        this.#declares(node.id, ...node.params);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression":
      case "TSEnumDeclaration": {
        this.#declares(node.id);
        return;
      }
      case "VariableDeclaration": {
        this.#declares(...node.declarations.map(({ id }) => id));
        return;
      }
      case "CatchClause": {
        this.#declares(node.param);
        return;
      }
      default:
    }
  }

  #nameOrValue(
    node: NodeOf<"Identifier"> | NodeOf<"Literal"> | NodeOf<"TemplateLiteral">,
  ): void {
    if (node.type === "Identifier") {
      this.#decorators(node.decorators);
      const role = this.#declared.has(node) ? "declared" : "used";
      this.#writer.name(node.name, role);
    } else if (node.type === "Literal") {
      this.#literal(node);
    } else {
      const texts = node.quasis.map(({ value }) => value.raw).join("${}");
      this.#writer.value("template", texts.replace(/\s+/g, " "));
      this.#list(node.expressions);
    }
  }

  #ownLine(node: Node): void {
    if (LINES.has(node.type)) this.#node(node);
    else this.#span(node, "line", () => this.#node(node));
  }

  #object(node: NodeOf<"ObjectExpression">): void {
    this.#label(node);
    if (node.properties.length < LISTED_FROM) {
      this.#list(node.properties);
      return;
    }
    this.#writer.block(() => {
      for (const property of node.properties) this.#ownLine(property);
    });
  }

  #array(node: NodeOf<"ArrayExpression">): void {
    this.#label(node);
    const { elements } = node;
    const hasRecords = elements.some(
      (element) =>
        element?.type === "ObjectExpression" &&
        element.properties.length >= LISTED_FROM,
    );
    if (!hasRecords) {
      this.#list(elements);
      return;
    }
    this.#writer.block(() => {
      for (const element of elements) {
        if (element === null) this.#writer.shape("nothing");
        else this.#ownLine(element);
      }
    });
  }

  #chain(node: NodeOf<"BinaryExpression" | "LogicalExpression">): void {
    const operands: Node[] = [node.right];
    let first: Node = node.left;
    while (first.type === node.type && settingsOf(first) === settingsOf(node)) {
      operands.unshift(first.right);
      first = first.left;
    }
    this.#label(node);
    this.#writer.shape(String(operands.length + 1));
    this.#node(first);
    this.#items(operands);
  }

  #literal(node: NodeOf<"Literal">): void {
    if (node.value === null || typeof node.value === "boolean") {
      this.#writer.token(node.raw ?? String(node.value));
    } else {
      const kind = "regex" in node ? "regex" : typeof node.value;
      this.#writer.value(kind, String(node.value));
    }
  }

  #markupChildren(children: readonly MarkupChild[]): void {
    const hasOnlyText = children.every(isMarkupText);
    let text: NodeOf<"JSXText">[] = [];
    const writeText = () => {
      const words = text.filter(({ value }) => value.trim() !== "");
      if (words.length > 0) {
        const [start, end] = [
          startOfWords(words[0]!),
          endOfWords(words.at(-1)!),
        ];
        const all = text.map(({ value }) => value).join("");
        const write = () =>
          this.#writer.value("text", all.replace(/\s+/g, " ").trim());
        if (hasOnlyText) {
          this.#writer.placeAt(start, end);
          write();
        } else this.#writer.line(start, end, write);
      }
      text = [];
    };
    for (const child of children) {
      if (isMarkupText(child)) text.push(textOf(child));
      else {
        writeText();
        if (!isMarkupComment(child)) this.#ownLine(child);
      }
    }
    writeText();
  }

  #withKey(node: WithKey): void {
    this.#decorators("decorators" in node ? node.decorators : []);
    const key = node.type === "TSEnumMember" ? node.id : node.key;
    const name = node.computed ? undefined : keyName(key);
    this.#label(node, ` ${name ?? "[]"}`);
    if (name === undefined) this.#node(key);
    this.#children(node, ["decorators", "id", "key"]);
  }

  #branch(keyword: string, node: Node | null, start = node?.start ?? 0): void {
    if (node === null) return;
    this.#writer.branch(start, node.end - 1, () => {
      this.#writer.logic(keyword);
      if (HOLDS_BRANCH.has(node.type)) this.#content(node);
      else this.#node(node);
    });
  }

  #loop(
    node: NodeOf<"ForStatement" | "ForInStatement" | "ForOfStatement">,
  ): void {
    this.#label(node);
    const header = node.type === "ForStatement" ? node.init : node.left;
    if (header?.type === "VariableDeclaration") this.#content(header);
    else if (header) this.#node(header);
    else this.#writer.shape("no init");
    this.#children(node, ["init", "left"]);
  }

  #markup(node: NodeOf<"JSXElement"> | NodeOf<"JSXFragment">): void {
    this.#label(node);
    if (node.type === "JSXElement") {
      const { openingElement } = node;
      const { start, end } = openingElement;
      this.#writer.placeAt(start, end - 1);
      if (isComponent(openingElement)) this.#writer.logic("component");
      this.#label(openingElement);
      this.#children(openingElement);
    }
    this.#writer.block(() => this.#markupChildren(node.children));
  }
}

export function extractCopyLines(
  program: Program,
  lineMap: number[],
  origin?: Origin,
): CopyLines {
  return new Walk(lineMap, origin).program(program);
}
