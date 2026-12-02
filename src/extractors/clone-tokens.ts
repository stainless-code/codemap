/**
 * Normalised token stream for clone detection (opt-in, `clones.enabled`).
 *
 * Emitted from the **same** `parseSync` AST the tier extractors walk — a
 * second `Visitor` pass, never a second parse — so enabling clones adds a
 * traversal, not a lexer. Tokens are structural: identifiers keep their name,
 * literals keep their value, operators and statement kinds become keywords,
 * and punctuation/whitespace/comments are dropped (noise for duplication).
 *
 * Structure is encoded with a matching close token: every emitted token is
 * followed, after its children, by a `"/"` close. The stream is then a
 * well-formed parenthesisation of the emitted-node forest, so two fragments
 * with different tree shapes (e.g. `f(g(x), y)` vs `f(g(x, y))`) differ, while
 * identical code still yields identical streams. A close token carries the
 * line where its node ends; an open token carries the line where it starts.
 *
 * Only emitted when `ParseContext.collectCloneTokens` is set, so a default
 * (clones-off) run pays nothing.
 */

import type { Node, VisitorObject } from "oxc-parser";

import { offsetToLine } from "./offsets";

/**
 * One file's normalised token stream. `tokens[i]` is the normalised text at
 * `lines[i]` (1-based), so a span maps back to a line range without the
 * source. Stored verbatim in `clone_token_streams` (opt-in only).
 */
export interface CloneTokenStream {
  tokens: string[];
  lines: number[];
}

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

/**
 * Node types whose identity is fully described by the keyword alone. Keeping
 * this table declarative (instead of one handler per statement) keeps the
 * stream definition readable — every entry is a token the stream emits.
 */
const KEYWORD_TOKENS: Readonly<Record<string, string>> = {
  // Control flow / statements
  IfStatement: "if",
  ForStatement: "for",
  ForInStatement: "for-in",
  ForOfStatement: "for-of",
  WhileStatement: "while",
  DoWhileStatement: "do",
  SwitchStatement: "switch",
  SwitchCase: "case",
  TryStatement: "try",
  CatchClause: "catch",
  ThrowStatement: "throw",
  ReturnStatement: "return",
  BreakStatement: "break",
  ContinueStatement: "continue",
  LabeledStatement: "label",
  DebuggerStatement: "debugger",
  WithStatement: "with",
  EmptyStatement: "empty",
  // Functions / classes / declarations (function tokens are emitted by
  // dedicated handlers so `async` / `generator` reach the stream).
  ClassDeclaration: "class",
  ClassExpression: "class:expr",
  StaticBlock: "class:static",
  PropertyDefinition: "field",
  // Expressions
  ConditionalExpression: "cond",
  SequenceExpression: "seq",
  CallExpression: "call",
  NewExpression: "new",
  ChainExpression: "chain",
  SpreadElement: "spread",
  RestElement: "rest",
  AwaitExpression: "await",
  YieldExpression: "yield",
  TaggedTemplateExpression: "tagged",
  ThisExpression: "this",
  Super: "super",
  MetaProperty: "meta",
  ImportExpression: "import()",
  ArrayExpression: "array",
  ObjectExpression: "object",
  // Modules
  ImportDeclaration: "import",
  ExportNamedDeclaration: "export",
  ExportDefaultDeclaration: "export:default",
  ExportAllDeclaration: "export:*",
  // TS declarations that carry no runtime token of their own
  TSInterfaceDeclaration: "ts:interface",
  TSTypeAliasDeclaration: "ts:type",
  TSEnumDeclaration: "ts:enum",
  TSModuleDeclaration: "ts:module",
  TSAsExpression: "ts:as",
  TSSatisfiesExpression: "ts:satisfies",
  TSNonNullExpression: "ts:non-null",
  // JSX
  JSXElement: "jsx",
  JSXFragment: "jsx:fragment",
  JSXAttribute: "jsx:attr",
  JSXSpreadAttribute: "jsx:spread",
};

function literalToken(node: VisitorNode<"Literal">): string {
  if ("regex" in node) {
    return `lit:re:${node.regex.pattern}/${node.regex.flags}`;
  }
  // `raw` is absent on Boolean/Null literals and null when the parser elided it.
  const raw = (node as { raw?: string | null }).raw ?? null;
  const value: unknown = node.value;
  if (value === null) return "lit:null";
  switch (typeof value) {
    case "string": {
      return `lit:s:${value}`;
    }
    case "boolean": {
      return `lit:b:${value}`;
    }
    case "bigint": {
      return `lit:big:${raw ?? String(value)}`;
    }
    case "number": {
      // `raw` keeps `0x10` and `16` distinct — strict mode is exact tokens.
      return `lit:n:${raw ?? String(value)}`;
    }
    default: {
      return "lit:?";
    }
  }
}

/**
 * Function token with modifiers. A sync function keeps the bare token (`fn`),
 * `async` / `generator` append in source order, so `async function f(){}` and
 * `function f(){}` never share a stream.
 */
function fnToken(
  base: "fn" | "fn:expr" | "fn:arrow",
  isAsync: boolean,
  isGenerator: boolean,
): string {
  let token = base;
  if (isAsync) token += ":async";
  if (isGenerator) token += ":generator";
  return token;
}

/**
 * Build the clone-token visitor for one file. `lineMap` is the same
 * `buildLineMap(source)` the tier extractors use, so token lines match every
 * other row's line numbers. Every emitted token gets a matching `"/"` close
 * emitted on node exit (carrying the node's end line), so the stream encodes
 * tree shape per the module doc.
 */
export function cloneTokenVisitor(
  lineMap: number[],
  out: CloneTokenStream,
): VisitorObject {
  const push = (token: string, start: number) => {
    out.tokens.push(token);
    out.lines.push(offsetToLine(lineMap, start));
  };
  const pushClose = (node: Node) => {
    out.tokens.push("/");
    out.lines.push(offsetToLine(lineMap, node.end));
  };

  const visitor = Object.fromEntries(
    Object.entries(KEYWORD_TOKENS).flatMap(([nodeType, token]) => [
      [nodeType, (node: Node) => push(token, node.start)],
      [`${nodeType}:exit`, pushClose],
    ]),
  ) as VisitorObject;

  Object.assign(visitor, {
    Identifier(node: VisitorNode<"Identifier">) {
      push(`id:${node.name}`, node.start);
    },
    "Identifier:exit": pushClose,
    PrivateIdentifier(node: VisitorNode<"PrivateIdentifier">) {
      push(`id:#${node.name}`, node.start);
    },
    "PrivateIdentifier:exit": pushClose,
    Literal(node: VisitorNode<"Literal">) {
      push(literalToken(node), node.start);
    },
    "Literal:exit": pushClose,
    TemplateElement(node: VisitorNode<"TemplateElement">) {
      push(`tpl:${node.value.raw}`, node.start);
    },
    "TemplateElement:exit": pushClose,
    JSXIdentifier(node: VisitorNode<"JSXIdentifier">) {
      push(`jsx:${node.name}`, node.start);
    },
    "JSXIdentifier:exit": pushClose,
    FunctionDeclaration(node: VisitorNode<"FunctionDeclaration">) {
      push(fnToken("fn", node.async, node.generator), node.start);
    },
    "FunctionDeclaration:exit": pushClose,
    FunctionExpression(node: VisitorNode<"FunctionExpression">) {
      push(fnToken("fn:expr", node.async, node.generator), node.start);
    },
    "FunctionExpression:exit": pushClose,
    ArrowFunctionExpression(node: VisitorNode<"ArrowFunctionExpression">) {
      push(fnToken("fn:arrow", node.async, node.generator), node.start);
    },
    "ArrowFunctionExpression:exit": pushClose,
    Property(node: VisitorNode<"Property">) {
      push(`prop:${node.kind}`, node.start);
    },
    "Property:exit": pushClose,
    VariableDeclaration(node: VisitorNode<"VariableDeclaration">) {
      push(`var:${node.kind}`, node.start);
    },
    "VariableDeclaration:exit": pushClose,
    MemberExpression(node: VisitorNode<"MemberExpression">) {
      // Computed access (`a[b]`) is a different token from `a.b`.
      push(node.computed ? "member[]" : "member", node.start);
    },
    "MemberExpression:exit": pushClose,
    MethodDefinition(node: VisitorNode<"MethodDefinition">) {
      push(`method:${node.kind}`, node.start);
    },
    "MethodDefinition:exit": pushClose,
    BinaryExpression(node: VisitorNode<"BinaryExpression">) {
      push(`bin:${node.operator}`, node.start);
    },
    "BinaryExpression:exit": pushClose,
    LogicalExpression(node: VisitorNode<"LogicalExpression">) {
      push(`logic:${node.operator}`, node.start);
    },
    "LogicalExpression:exit": pushClose,
    UnaryExpression(node: VisitorNode<"UnaryExpression">) {
      push(`un:${node.operator}`, node.start);
    },
    "UnaryExpression:exit": pushClose,
    UpdateExpression(node: VisitorNode<"UpdateExpression">) {
      // `value++` and `++value` are different operations.
      push(`upd:${node.operator}:${node.prefix ? "pre" : "post"}`, node.start);
    },
    "UpdateExpression:exit": pushClose,
    AssignmentExpression(node: VisitorNode<"AssignmentExpression">) {
      push(`assign:${node.operator}`, node.start);
    },
    "AssignmentExpression:exit": pushClose,
  });

  return visitor;
}
