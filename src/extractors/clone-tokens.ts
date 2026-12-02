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
 * Node coverage is deny-listed, not allow-listed (issue #420): every node
 * type oxc can visit must either emit a token — directly, or via the children
 * that carry all of its meaning — or appear in the test `silent` set in
 * `clone-tokens.test.ts`. Pure wrappers whose children carry every meaning
 * (`Program`, `BlockStatement`, `ExpressionStatement`, `ClassBody`, the `TS*`
 * body wrappers, `TSTypeAnnotation`, `TemplateLiteral`) and parentheses (a
 * formatting detail, see the #420 requirements) stay silent. An explicit
 * table was chosen over a blanket "one token per node type" default: a default
 * would grow every stream with wrapper tokens that never distinguish code
 * (breaking pinned streams for the common case), while the table keeps the
 * stream definition declarative and the coverage test still fails loudly on a
 * future unlisted node type.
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

/**
 * Stream-format version recorded in `clones_settings` next to the clone
 * settings. Bump when the token stream changes so an existing index rebuilds
 * instead of mixing old and new streams: 1 is the pre-#420 stream, 2 adds
 * JSX text and TypeScript type tokens.
 */
export const CLONE_TOKEN_VERSION = 2;

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

/**
 * Node types whose identity is fully described by the keyword alone. Keeping
 * this table declarative (instead of one handler per statement) keeps the
 * stream definition readable — every entry is a token the stream emits.
 * Nodes carrying a meaning field (`importKind`, `optional`, `declare`, …)
 * get a handler below instead of a plain entry.
 */
const KEYWORD_TOKENS: Readonly<Record<string, string>> = {
  // Control flow / statements
  IfStatement: "if",
  ForStatement: "for",
  ForInStatement: "for-in",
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
  StaticBlock: "class:static",
  // Expressions
  ConditionalExpression: "cond",
  SequenceExpression: "seq",
  CallExpression: "call",
  NewExpression: "new",
  ChainExpression: "chain",
  SpreadElement: "spread",
  RestElement: "rest",
  AwaitExpression: "await",
  TaggedTemplateExpression: "tagged",
  ThisExpression: "this",
  Super: "super",
  MetaProperty: "meta",
  ImportExpression: "import()",
  ArrayExpression: "array",
  ObjectExpression: "object",
  ArrayPattern: "pattern:array",
  ObjectPattern: "pattern:object",
  AssignmentPattern: "pattern:default",
  V8IntrinsicExpression: "v8",
  // Modules
  ExportDefaultDeclaration: "export:default",
  ImportAttribute: "import:attribute",
  ImportDefaultSpecifier: "import:default",
  ImportNamespaceSpecifier: "import:ns",
  // TypeScript types
  TSArrayType: "ts:array",
  TSUnionType: "ts:union",
  TSIntersectionType: "ts:intersection",
  TSTupleType: "ts:tuple",
  TSIndexedAccessType: "ts:indexed-access",
  TSLiteralType: "ts:literal",
  TSFunctionType: "ts:function-type",
  TSConditionalType: "ts:conditional",
  TSTypeQuery: "ts:typeof",
  TSImportType: "ts:import-type",
  TSInferType: "ts:infer",
  TSTemplateLiteralType: "ts:template-type",
  TSTypeReference: "ts:ref",
  TSQualifiedName: "ts:qualified",
  TSTypeParameterInstantiation: "ts:type-args",
  TSTypeParameterDeclaration: "ts:type-params",
  TSOptionalType: "ts:optional-type",
  TSRestType: "ts:rest-type",
  TSNamedTupleMember: "ts:named-tuple-member",
  TSTypeLiteral: "ts:type-literal",
  TSCallSignatureDeclaration: "ts:call-sig",
  TSConstructSignatureDeclaration: "ts:ctor-sig",
  TSInterfaceHeritage: "ts:heritage",
  TSClassImplements: "ts:implements",
  TSExternalModuleReference: "ts:external-module",
  TSTypeAssertion: "ts:assertion",
  TSInstantiationExpression: "ts:instantiation",
  TSExportAssignment: "ts:export-assign",
  TSNamespaceExportDeclaration: "ts:namespace-export",
  TSAsExpression: "ts:as",
  TSSatisfiesExpression: "ts:satisfies",
  TSNonNullExpression: "ts:non-null",
  // TypeScript keyword types
  TSAnyKeyword: "ts:any",
  TSStringKeyword: "ts:string",
  TSBooleanKeyword: "ts:boolean",
  TSNumberKeyword: "ts:number",
  TSNeverKeyword: "ts:never",
  TSIntrinsicKeyword: "ts:intrinsic",
  TSUnknownKeyword: "ts:unknown",
  TSNullKeyword: "ts:null",
  TSUndefinedKeyword: "ts:undefined",
  TSVoidKeyword: "ts:void",
  TSSymbolKeyword: "ts:symbol",
  TSObjectKeyword: "ts:object",
  TSBigIntKeyword: "ts:bigint",
  TSThisType: "ts:this",
  // JSX
  JSXElement: "jsx",
  JSXFragment: "jsx:fragment",
  JSXAttribute: "jsx:attr",
  JSXSpreadAttribute: "jsx:spread",
  JSXClosingElement: "jsx:close",
  JSXOpeningFragment: "jsx:fragment:open",
  JSXClosingFragment: "jsx:fragment:close",
  JSXNamespacedName: "jsx:ns-name",
  JSXMemberExpression: "jsx:member",
  JSXExpressionContainer: "jsx:expr",
  JSXEmptyExpression: "jsx:empty",
  JSXSpreadChild: "jsx:spread-child",
  Decorator: "decorator",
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
  base: "fn" | "fn:expr" | "fn:arrow" | "fn:empty",
  isAsync: boolean,
  isGenerator: boolean,
): string {
  let token = base;
  if (isAsync) token += ":async";
  if (isGenerator) token += ":generator";
  return token;
}

/**
 * JSX text as React would keep it (`cleanJSXElementLiteralChild` from
 * `@babel/types`): split on line breaks, tabs become spaces, leading spaces
 * are stripped except on the first line and trailing spaces except on the
 * last, and lines are joined with a single space. Text that is only whitespace
 * with a line break yields `null` (it disappears from the stream); single-line
 * spaces are kept — they render the same.
 */
function jsxTextToken(value: string): string | null {
  const lines = value.split(/\r\n|\n|\r/);
  let lastNonEmptyLine = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/[^ \t]/.test(lines[i]!)) lastNonEmptyLine = i;
  }
  let str = "";
  for (let i = 0; i < lines.length; i++) {
    const isFirstLine = i === 0;
    const isLastLine = i === lines.length - 1;
    const isLastNonEmptyLine = i === lastNonEmptyLine;
    let trimmedLine = lines[i]!.replace(/\t/g, " ");
    if (!isFirstLine) trimmedLine = trimmedLine.replace(/^ +/, "");
    if (!isLastLine) trimmedLine = trimmedLine.replace(/ +$/, "");
    if (trimmedLine !== "") {
      if (!isLastNonEmptyLine) trimmedLine += " ";
      str += trimmedLine;
    }
  }
  return str === "" ? null : `lit:${str}`;
}

/**
 * Modifier suffixes for class elements, in a fixed order so the stream is
 * stable: `static`, accessibility (`private` / `protected` / `public`),
 * `override`, `optional`. `abstract` and `definite` / `readonly` come from
 * the caller (order differs per field shape).
 */
function classModifierSuffixes(node: {
  static?: boolean | undefined;
  accessibility?: string | null | undefined;
  override?: boolean | undefined;
  optional?: boolean | undefined;
}): string {
  let suffix = "";
  if (node.static === true) suffix += ":static";
  if (node.accessibility != null) suffix += `:${node.accessibility}`;
  if (node.override === true) suffix += ":override";
  if (node.optional === true) suffix += ":optional";
  return suffix;
}

function methodToken(
  kind: VisitorNode<"MethodDefinition">["kind"],
  abstract: boolean,
  node: VisitorNode<"MethodDefinition">,
): string {
  let token = `method:${kind}`;
  if (abstract) token += ":abstract";
  token += classModifierSuffixes(node);
  if (node.computed) token += ":computed";
  return token;
}

function fieldToken(
  base: "field" | "field:accessor",
  abstract: boolean,
  node: {
    static?: boolean | undefined;
    accessibility?: string | null | undefined;
    override?: boolean | undefined;
    optional?: boolean | undefined;
    definite?: boolean | undefined;
    readonly?: boolean | undefined;
    declare?: boolean | undefined;
    computed?: boolean | undefined;
  },
): string {
  let token = base;
  if (abstract) token += ":abstract";
  token += classModifierSuffixes(node);
  if (node.readonly === true) token += ":readonly";
  if (node.declare === true) token += ":declare";
  if (node.definite === true) token += ":definite";
  if (node.computed === true) token += ":computed";
  return token;
}

function classToken(
  base: "class" | "class:expr",
  node: { abstract?: boolean | undefined; declare?: boolean | undefined },
): string {
  let token = base;
  if (node.abstract === true) token += ":abstract";
  if (node.declare === true) token += ":declare";
  return token;
}

/**
 * Build the clone-token visitor for one file. `lineMap` is the same
 * `buildLineMap(source)` the tier extractors use, so token lines match every
 * other row's line numbers. Every emitted token gets a matching `"/"` close
 * emitted on node exit (carrying the node's end line), so the stream encodes
 * tree shape per the module doc. Two nodes emit nothing at all — `JSXText`
 * with no kept text and a `VariableDeclarator` without `!` — which skips the
 * close as well via `noClose` (keyed by node start, unique per node).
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
  const noClose = new Set<number>();
  const closeUnlessSkipped = (node: Node) => {
    if (noClose.delete(node.start)) return;
    pushClose(node);
  };

  const visitor = Object.fromEntries(
    Object.entries(KEYWORD_TOKENS).flatMap(([nodeType, token]) => [
      [nodeType, (node: Node) => push(token, node.start)],
      [`${nodeType}:exit`, pushClose],
    ]),
  ) as VisitorObject;

  Object.assign(visitor, {
    Identifier(node: VisitorNode<"Identifier">) {
      // A formal parameter `a?` and a plain `a` are different declarations.
      const optional = (node as { optional?: boolean | undefined }).optional;
      push(
        `id:${(node as { name: string }).name}${optional === true ? ":optional" : ""}`,
        node.start,
      );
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
    JSXText(node: VisitorNode<"JSXText">) {
      const token = jsxTextToken(node.value);
      if (token === null) {
        noClose.add(node.start);
        return;
      }
      push(token, node.start);
    },
    "JSXText:exit": closeUnlessSkipped,
    JSXOpeningElement(node: VisitorNode<"JSXOpeningElement">) {
      push(node.selfClosing ? "jsx:open:self" : "jsx:open", node.start);
    },
    "JSXOpeningElement:exit": pushClose,
    FunctionDeclaration(node: VisitorNode<"FunctionDeclaration">) {
      let token = fnToken("fn", node.async, node.generator);
      if ((node as { declare?: boolean | undefined }).declare === true)
        token += ":declare";
      push(token, node.start);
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
    TSDeclareFunction(node: VisitorNode<"TSDeclareFunction">) {
      push(`${fnToken("fn", node.async, node.generator)}:declare`, node.start);
    },
    "TSDeclareFunction:exit": pushClose,
    TSEmptyBodyFunctionExpression(
      node: VisitorNode<"TSEmptyBodyFunctionExpression">,
    ) {
      push(fnToken("fn:empty", node.async, node.generator), node.start);
    },
    "TSEmptyBodyFunctionExpression:exit": pushClose,
    ClassDeclaration(node: VisitorNode<"ClassDeclaration">) {
      push(classToken("class", node), node.start);
    },
    "ClassDeclaration:exit": pushClose,
    ClassExpression(node: VisitorNode<"ClassExpression">) {
      push(classToken("class:expr", node), node.start);
    },
    "ClassExpression:exit": pushClose,
    Property(node: VisitorNode<"Property">) {
      let token = `prop:${node.kind}`;
      if (node.computed) token += ":computed";
      if (node.method) token += ":method";
      if (node.shorthand) token += ":shorthand";
      push(token, node.start);
    },
    "Property:exit": pushClose,
    VariableDeclaration(node: VisitorNode<"VariableDeclaration">) {
      push(
        `var:${node.kind}${node.declare === true ? ":declare" : ""}`,
        node.start,
      );
    },
    "VariableDeclaration:exit": pushClose,
    VariableDeclarator(node: VisitorNode<"VariableDeclarator">) {
      // Only `x!:` carries meaning on the wrapper; the plain declarator is a
      // structural wrapper whose children already emit.
      if (node.definite === true) push("var:decl:definite", node.start);
      else noClose.add(node.start);
    },
    "VariableDeclarator:exit": closeUnlessSkipped,
    MemberExpression(node: VisitorNode<"MemberExpression">) {
      // Computed access (`a[b]`) is a different token from `a.b`.
      push(node.computed ? "member[]" : "member", node.start);
    },
    "MemberExpression:exit": pushClose,
    MethodDefinition(node: VisitorNode<"MethodDefinition">) {
      push(methodToken(node.kind, false, node), node.start);
    },
    "MethodDefinition:exit": pushClose,
    TSAbstractMethodDefinition(
      node: VisitorNode<"TSAbstractMethodDefinition">,
    ) {
      push(methodToken(node.kind, true, node), node.start);
    },
    "TSAbstractMethodDefinition:exit": pushClose,
    PropertyDefinition(node: VisitorNode<"PropertyDefinition">) {
      push(fieldToken("field", false, node), node.start);
    },
    "PropertyDefinition:exit": pushClose,
    TSAbstractPropertyDefinition(
      node: VisitorNode<"TSAbstractPropertyDefinition">,
    ) {
      push(fieldToken("field", true, node), node.start);
    },
    "TSAbstractPropertyDefinition:exit": pushClose,
    AccessorProperty(node: VisitorNode<"AccessorProperty">) {
      push(fieldToken("field:accessor", false, node), node.start);
    },
    "AccessorProperty:exit": pushClose,
    TSAbstractAccessorProperty(
      node: VisitorNode<"TSAbstractAccessorProperty">,
    ) {
      push(fieldToken("field:accessor", true, node), node.start);
    },
    "TSAbstractAccessorProperty:exit": pushClose,
    TSParameterProperty(node: VisitorNode<"TSParameterProperty">) {
      let token = "ts:param-prop";
      token += classModifierSuffixes(node);
      if (node.readonly) token += ":readonly";
      push(token, node.start);
    },
    "TSParameterProperty:exit": pushClose,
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
    ForOfStatement(node: VisitorNode<"ForOfStatement">) {
      push(node.await ? "for-of:await" : "for-of", node.start);
    },
    "ForOfStatement:exit": pushClose,
    YieldExpression(node: VisitorNode<"YieldExpression">) {
      push(node.delegate ? "yield:delegate" : "yield", node.start);
    },
    "YieldExpression:exit": pushClose,
    ImportDeclaration(node: VisitorNode<"ImportDeclaration">) {
      push(node.importKind === "type" ? "import:type" : "import", node.start);
    },
    "ImportDeclaration:exit": pushClose,
    ImportSpecifier(node: VisitorNode<"ImportSpecifier">) {
      push(
        node.importKind === "type" ? "import:spec:type" : "import:spec",
        node.start,
      );
    },
    "ImportSpecifier:exit": pushClose,
    ExportNamedDeclaration(node: VisitorNode<"ExportNamedDeclaration">) {
      push(node.exportKind === "type" ? "export:type" : "export", node.start);
    },
    "ExportNamedDeclaration:exit": pushClose,
    ExportAllDeclaration(node: VisitorNode<"ExportAllDeclaration">) {
      push(
        node.exportKind === "type" ? "export:*:type" : "export:*",
        node.start,
      );
    },
    "ExportAllDeclaration:exit": pushClose,
    ExportSpecifier(node: VisitorNode<"ExportSpecifier">) {
      push(
        node.exportKind === "type" ? "export:spec:type" : "export:spec",
        node.start,
      );
    },
    "ExportSpecifier:exit": pushClose,
    TSInterfaceDeclaration(node: VisitorNode<"TSInterfaceDeclaration">) {
      push(
        `ts:interface${node.declare === true ? ":declare" : ""}`,
        node.start,
      );
    },
    "TSInterfaceDeclaration:exit": pushClose,
    TSTypeAliasDeclaration(node: VisitorNode<"TSTypeAliasDeclaration">) {
      push(`ts:type${node.declare === true ? ":declare" : ""}`, node.start);
    },
    "TSTypeAliasDeclaration:exit": pushClose,
    TSEnumDeclaration(node: VisitorNode<"TSEnumDeclaration">) {
      let token = "ts:enum";
      if (node.const) token += ":const";
      if (node.declare) token += ":declare";
      push(token, node.start);
    },
    "TSEnumDeclaration:exit": pushClose,
    TSEnumMember(node: VisitorNode<"TSEnumMember">) {
      push(`ts:enum-member${node.computed ? ":computed" : ""}`, node.start);
    },
    "TSEnumMember:exit": pushClose,
    TSModuleDeclaration(node: VisitorNode<"TSModuleDeclaration">) {
      let token = "ts:module";
      if (node.kind !== "module") token += `:${node.kind}`;
      if (node.declare) token += ":declare";
      push(token, node.start);
    },
    "TSModuleDeclaration:exit": pushClose,
    TSImportEqualsDeclaration(node: VisitorNode<"TSImportEqualsDeclaration">) {
      push(
        node.importKind === "type"
          ? "ts:import-equals:type"
          : "ts:import-equals",
        node.start,
      );
    },
    "TSImportEqualsDeclaration:exit": pushClose,
    TSPropertySignature(node: VisitorNode<"TSPropertySignature">) {
      let token = "ts:prop";
      if (node.computed) token += ":computed";
      if (node.optional) token += ":optional";
      if (node.readonly) token += ":readonly";
      push(token, node.start);
    },
    "TSPropertySignature:exit": pushClose,
    TSMethodSignature(node: VisitorNode<"TSMethodSignature">) {
      let token = "ts:method-sig";
      if (node.kind !== "method") token += `:${node.kind}`;
      if (node.computed) token += ":computed";
      if (node.optional) token += ":optional";
      push(token, node.start);
    },
    "TSMethodSignature:exit": pushClose,
    TSIndexSignature(node: VisitorNode<"TSIndexSignature">) {
      let token = "ts:index-sig";
      if (node.static) token += ":static";
      if (node.readonly) token += ":readonly";
      push(token, node.start);
    },
    "TSIndexSignature:exit": pushClose,
    TSMappedType(node: VisitorNode<"TSMappedType">) {
      let token = "ts:mapped";
      if (node.optional !== false) {
        token += `:optional${node.optional === true ? "" : String(node.optional)}`;
      }
      if (node.readonly !== null) {
        token += `:readonly${node.readonly === true ? "" : String(node.readonly)}`;
      }
      push(token, node.start);
    },
    "TSMappedType:exit": pushClose,
    TSTypeOperator(node: VisitorNode<"TSTypeOperator">) {
      push(`ts:${node.operator}`, node.start);
    },
    "TSTypeOperator:exit": pushClose,
    TSTypePredicate(node: VisitorNode<"TSTypePredicate">) {
      push(`ts:predicate${node.asserts ? ":asserts" : ""}`, node.start);
    },
    "TSTypePredicate:exit": pushClose,
    TSConstructorType(node: VisitorNode<"TSConstructorType">) {
      push(`ts:ctor${node.abstract ? ":abstract" : ""}`, node.start);
    },
    "TSConstructorType:exit": pushClose,
    TSTypeParameter(node: VisitorNode<"TSTypeParameter">) {
      let token = "ts:type-param";
      if (node.in) token += ":in";
      if (node.out) token += ":out";
      if (node.const) token += ":const";
      push(token, node.start);
    },
    "TSTypeParameter:exit": pushClose,
  });

  return visitor;
}
