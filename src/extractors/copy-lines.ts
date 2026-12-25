import type {
  AccessorProperty,
  ArrowFunctionExpression,
  Function as FunctionNode,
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

type NodeOf<T extends Node["type"]> = Extract<Node, { type: T }>;
type NodeType = Node["type"];
type Child = Node | null | undefined;
type PropertyNode =
  | NodeOf<"Property">
  | AccessorProperty
  | MethodDefinition
  | PropertyDefinition;

const LISTED_FROM = 3;

const WITHOUT_CODE = new Set<NodeType>([
  "EmptyStatement",
  "ExportAllDeclaration",
  "ImportDeclaration",
  "JSXClosingElement",
  "JSXEmptyExpression",
]);

const TYPE_WRAPPERS = new Set<NodeType>([
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

const NAMESPACES = new Set<NodeType>(["TSModuleBlock", "TSModuleDeclaration"]);

const ENUMS = new Set<NodeType>([
  "TSEnumBody",
  "TSEnumDeclaration",
  "TSEnumMember",
]);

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
  "ThrowStatement",
  "TryStatement",
  "VariableDeclaration",
  "WhileStatement",
  "WithStatement",
]);

const WITHOUT_TOKEN = new Set<NodeType>([
  "BlockStatement",
  "ChainExpression",
  "ClassBody",
  "ExpressionStatement",
  "JSXClosingFragment",
  "JSXExpressionContainer",
  "JSXOpeningFragment",
  "ParenthesizedExpression",
  "Program",
  "TSEnumBody",
  "VariableDeclarator",
  ...TYPE_WRAPPERS,
  ...NAMESPACES,
]);

const LOGIC = new Set<NodeType>([
  "AwaitExpression",
  "ConditionalExpression",
  "DoWhileStatement",
  "ImportExpression",
  "NewExpression",
  "SwitchCase",
  "SwitchStatement",
  "TaggedTemplateExpression",
  "ThrowStatement",
  "WhileStatement",
]);

const HOLDS_BRANCH = new Set<NodeType>([
  "BlockStatement",
  "CatchClause",
  "IfStatement",
]);

const BLOCKS = new Set<string>(["body", "cases", "consequent", "members"]);

const LISTS = new Set<string>([
  "arguments",
  "elements",
  "params",
  "properties",
]);

function isType(node: Node): boolean {
  return (
    /^(?:TS|JSDoc)/.test(node.type) &&
    !TYPE_WRAPPERS.has(node.type) &&
    !NAMESPACES.has(node.type) &&
    !ENUMS.has(node.type) &&
    node.type !== "TSParameterProperty"
  );
}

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
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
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
  readonly #keys = oxcParser().visitorKeys as Record<string, readonly string[]>;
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
      this.#span(statement, "scopeOfNames", () =>
        this.#list([statement], false),
      );
      this.#declared.clear();
    }
    return this.#writer.finish();
  }

  #node(node: Child): void {
    if (!node || WITHOUT_CODE.has(node.type) || isType(node)) return;
    if (isDeclarationOnly(node)) return;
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

  #children(node: Node, except: readonly string[] = []): void {
    for (const key of this.#keys[node.type] ?? []) {
      if (except.includes(key)) continue;
      const child = (node as unknown as Record<string, Child | Child[]>)[key];
      if (Array.isArray(child) && BLOCKS.has(key)) {
        this.#writer.block(() => this.#list(child, false));
      } else if (Array.isArray(child)) this.#list(child, LISTS.has(key));
      else this.#node(child);
    }
  }

  #list(nodes: readonly Child[], counted: boolean): void {
    if (counted) this.#writer.shape(nodes.length);
    for (const node of nodes) {
      if (node === null) this.#writer.shape(0);
      else if (node?.type === "BlockStatement") this.#blockAlone(node);
      else this.#node(node);
    }
  }

  #blockAlone(node: NodeOf<"BlockStatement">): void {
    this.#span(node, "line", () => {
      this.#writer.token("block");
      this.#content(node);
    });
  }

  #decorators(decorators: readonly Node[] | undefined): void {
    this.#writer.block(() => this.#list(decorators ?? [], false));
  }

  #declares(...patterns: Parameters<typeof walkPattern>[0][]): void {
    for (const pattern of patterns) {
      for (const { id } of walkPattern(pattern)) this.#declared.add(id);
    }
  }

  #content(node: Node): void {
    const writer = this.#writer;
    switch (node.type) {
      case "Identifier": {
        if (node.decorators?.length) this.#decorators(node.decorators);
        writer.name(node.name, this.#declared.has(node) ? "declared" : "used");
        return;
      }
      case "Literal": {
        this.#literal(node);
        return;
      }
      case "TemplateLiteral": {
        const texts = node.quasis.map(({ value }) => value.raw).join("${}");
        writer.value("template", texts.replace(/\s+/g, " "));
        this.#list(node.expressions, true);
        return;
      }
      case "MemberExpression": {
        this.#member(node);
        return;
      }
      case "ObjectExpression": {
        writer.shape("object");
        if (node.properties.length < LISTED_FROM) {
          this.#list(node.properties, true);
          return;
        }
        writer.block(() => {
          for (const property of node.properties) this.#ownLine(property);
        });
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
      case "AssignmentExpression":
      case "UnaryExpression": {
        writer.logic(`${node.type} ${node.operator}`);
        this.#children(node);
        return;
      }
      case "UpdateExpression": {
        writer.logic(`${node.prefix ? "before" : "after"} ${node.operator}`);
        this.#children(node);
        return;
      }
      case "CallExpression": {
        writer.logic(node.optional ? "call?." : "call");
        this.#children(node);
        return;
      }
      case "YieldExpression": {
        writer.logic(node.delegate ? "yield*" : "yield");
        this.#children(node);
        return;
      }
      default: {
        this.#declaration(node);
      }
    }
  }

  #ownLine(node: Node): void {
    if (LINES.has(node.type)) this.#node(node);
    else this.#span(node, "line", () => this.#node(node));
  }

  #array({ elements }: NodeOf<"ArrayExpression">): void {
    this.#writer.token("ArrayExpression");
    const hasRecords = elements.some(
      (element) =>
        element?.type === "ObjectExpression" &&
        element.properties.length >= LISTED_FROM,
    );
    if (!hasRecords) {
      this.#list(elements, true);
      return;
    }
    this.#writer.block(() => {
      for (const element of elements) {
        if (element === null) this.#writer.shape(0);
        else this.#ownLine(element);
      }
    });
  }

  #chain(node: NodeOf<"BinaryExpression" | "LogicalExpression">): void {
    const operands: Node[] = [];
    let first: Node = node;
    while (first.type === node.type && first.operator === node.operator) {
      operands.unshift(first.right);
      first = first.left;
    }
    this.#writer.logic(`${node.type} ${node.operator}`);
    this.#list([first, ...operands], true);
  }

  #declaration(node: Node): void {
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        this.#function(node);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        this.#declares(node.id);
        this.#decorators(node.decorators);
        this.#writer.token("class");
        this.#children(node, ["decorators"]);
        return;
      }
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition":
      case "AccessorProperty": {
        this.#property(node);
        return;
      }
      case "VariableDeclaration": {
        for (const { id } of node.declarations) this.#declares(id);
        this.#writer.token(node.kind);
        this.#children(node);
        return;
      }
      case "TSEnumDeclaration": {
        this.#declares(node.id);
        this.#writer.token("enum");
        this.#children(node);
        return;
      }
      case "TSEnumMember": {
        this.#writer.token(`member ${keyName(node.id) ?? "[]"}`);
        this.#node(node.initializer);
        return;
      }
      case "ExportNamedDeclaration": {
        this.#node(node.declaration);
        return;
      }
      case "TSModuleDeclaration": {
        this.#node(node.body);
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
        this.#writer.logic("if");
        this.#node(node.test);
        this.#node(node.consequent);
        this.#branch("else", node.alternate, node.consequent.end);
        return;
      }
      case "TryStatement": {
        this.#writer.token("try");
        this.#node(node.block);
        this.#branch("catch", node.handler);
        this.#branch("finally", node.finalizer);
        return;
      }
      case "CatchClause": {
        this.#declares(node.param);
        this.#children(node);
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        this.#loop(node);
        return;
      }
      default: {
        this.#markup(node);
      }
    }
  }

  #markup(node: Node): void {
    switch (node.type) {
      case "JSXElement": {
        const { start, end } = node.openingElement;
        this.#writer.placeAt(start, end - 1);
        this.#content(node.openingElement);
        this.#writer.block(() => this.#markupChildren(node.children));
        return;
      }
      case "JSXFragment": {
        this.#writer.token("fragment");
        this.#writer.block(() => this.#markupChildren(node.children));
        return;
      }
      case "JSXOpeningElement": {
        if (isComponent(node)) this.#writer.logic("component");
        this.#children(node);
        return;
      }
      case "JSXIdentifier":
      case "PrivateIdentifier": {
        this.#writer.token(node.name);
        return;
      }
      default: {
        if (LOGIC.has(node.type)) this.#writer.logic(node.type);
        else if (!WITHOUT_TOKEN.has(node.type)) this.#writer.token(node.type);
        this.#children(node);
      }
    }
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

  #member(node: NodeOf<"MemberExpression">): void {
    const access = node.optional ? "?." : ".";
    const name = node.computed ? undefined : keyName(node.property);
    this.#writer.token(`${access}${name ?? "[]"}`);
    this.#node(node.object);
    if (name === undefined) this.#node(node.property);
  }

  #property(node: PropertyNode): void {
    if ("decorators" in node) this.#decorators(node.decorators);
    const name = node.computed ? undefined : keyName(node.key);
    const isMethod = "method" in node && node.method;
    const kind = isMethod ? "method" : "kind" in node ? node.kind : "field";
    const owner = "static" in node && node.static ? "static " : "";
    this.#writer.token(`${owner}${kind} ${name ?? "[]"}`);
    if (name === undefined) this.#node(node.key);
    this.#node(node.value);
  }

  #function(node: FunctionNode | ArrowFunctionExpression): void {
    this.#declares(node.id, ...node.params);
    const isArrow = node.type === "ArrowFunctionExpression";
    const kind = !isArrow ? "function" : node.expression ? "=> value" : "=>";
    this.#writer.token(
      `${node.async ? "async " : ""}${kind}${node.generator ? "*" : ""}`,
    );
    this.#children(node);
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
    const waits = node.type === "ForOfStatement" && node.await;
    this.#writer.logic(`${node.type}${waits ? " await" : ""}`);
    const header = node.type === "ForStatement" ? node.init : node.left;
    if (header?.type === "VariableDeclaration") this.#content(header);
    else this.#node(header);
    this.#children(node, ["init", "left"]);
  }
}

export function extractCopyLines(
  program: Program,
  lineMap: number[],
  origin?: Origin,
): CopyLines {
  return new Walk(lineMap, origin).program(program);
}
