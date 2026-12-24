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
import type { CopyLines } from "../copies/copy-lines";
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

const LINES = new Set<NodeType>([
  "BreakStatement",
  "CatchClause",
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
  "JSXFragment",
  "JSXOpeningFragment",
  "ParenthesizedExpression",
  "Program",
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

function isBlankText(node: Node): boolean {
  if (node.type === "JSXText") return node.value.trim() === "";
  return (
    node.type === "JSXExpressionContainer" &&
    node.expression.type === "Literal" &&
    typeof node.expression.value === "string" &&
    node.expression.value.trim() === ""
  );
}

class Walk {
  readonly #writer: CopyLineWriter;
  readonly #keys = oxcParser().visitorKeys as Record<string, readonly string[]>;
  readonly #declared = new Set<Node>();

  constructor(lineMap: number[]) {
    this.#writer = new CopyLineWriter((offset) =>
      offsetToLine(lineMap, offset),
    );
  }

  program({ body }: Program): CopyLines {
    for (const statement of body) {
      if (isRequire(statement)) continue;
      this.#span(statement, "scopeOfNames", () => this.#node(statement));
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
    this.#writer[kind](node.start, node.end - 1, write);
  }

  #children(node: Node, except: readonly string[] = []): void {
    for (const key of this.#keys[node.type] ?? []) {
      if (except.includes(key)) continue;
      const child = (node as unknown as Record<string, Child | Child[]>)[key];
      if (Array.isArray(child)) this.#list(child, LISTS.has(key));
      else this.#node(child);
    }
  }

  #list(nodes: readonly Child[], counted: boolean): void {
    if (counted) this.#writer.shape(nodes.length);
    for (const node of nodes) {
      if (node === null) this.#writer.shape(0);
      else this.#node(node);
    }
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
        writer.name(node.name, this.#declared.has(node) ? "declared" : "used");
        return;
      }
      case "Literal": {
        this.#literal(node);
        return;
      }
      case "TemplateLiteral": {
        const texts = node.quasis.map(({ value }) =>
          value.raw.replace(/\s+/g, ""),
        );
        writer.value("template", texts.join("${}"));
        this.#list(node.expressions, true);
        return;
      }
      case "MemberExpression": {
        this.#member(node);
        return;
      }
      case "ObjectExpression": {
        writer.shape(node.properties.length);
        for (const property of node.properties) {
          if (node.properties.length < LISTED_FROM) this.#node(property);
          else this.#span(property, "line", () => this.#node(property));
        }
        return;
      }
      case "BinaryExpression":
      case "LogicalExpression":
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
        this.#list(node.decorators, false);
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
        this.#branch("else", node.alternate);
        return;
      }
      case "TryStatement": {
        this.#writer.token("try");
        this.#node(node.block);
        this.#node(node.handler);
        this.#branch("finally", node.finalizer);
        return;
      }
      case "CatchClause": {
        this.#declares(node.param);
        this.#writer.logic("catch");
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
        this.#node(node.openingElement);
        this.#markupChildren(node.children);
        return;
      }
      case "JSXFragment": {
        this.#markupChildren(node.children);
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

  #markupChildren(
    children: readonly NodeOf<"JSXElement">["children"][number][],
  ): void {
    let text = "";
    const writeText = () => {
      const words = text.replace(/\s+/g, " ").trim();
      if (words !== "") this.#writer.value("text", words);
      text = "";
    };
    for (const child of children) {
      if (child.type === "JSXText") text += child.value;
      else if (isBlankText(child)) text += " ";
      else {
        writeText();
        this.#node(child);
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
    if ("decorators" in node) this.#list(node.decorators, false);
    const name = node.computed ? undefined : keyName(node.key);
    const kind = "kind" in node ? node.kind : "init";
    const owner = "static" in node && node.static ? "static " : "";
    this.#writer.token(`${owner}${kind} ${name ?? "[]"}`);
    if (name === undefined) this.#node(node.key);
    this.#node(node.value);
  }

  #function(node: FunctionNode | ArrowFunctionExpression): void {
    this.#declares(node.id, ...node.params);
    const kind = node.type === "ArrowFunctionExpression" ? "=>" : "function";
    this.#writer.token(
      `${node.async ? "async " : ""}${kind}${node.generator ? "*" : ""}`,
    );
    this.#children(node);
  }

  #branch(keyword: string, node: Node | null): void {
    if (node === null) return;
    this.#span(node, "line", () => {
      this.#writer.token(keyword);
      this.#node(node);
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
): CopyLines {
  return new Walk(lineMap).program(program);
}
