/**
 * Normalised token stream for clone detection (opt-in, `clones.enabled`).
 *
 * Emitted from the **same** `parseSync` AST the tier extractors walk — a
 * second traversal, never a second parse — so enabling clones adds a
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
 * Field identity (issue #420, round 1): the previous stream held a node and
 * its children but not which field each child filled. Silent wrappers
 * (e.g. `BlockStatement`) then hid the boundary between fields, so
 * `if(a){b();}else{c();}` and `if(a){b();c();}` collided, and similarly for
 * optional slots (`ForStatement` init/test/update, `VariableDeclarator` init),
 * list slots (`ArrowFunctionExpression` params vs body, `ArrayExpression`
 * holes) and neighbouring same-kind slots. The fix is one general rule
 * driven by `visitorKeys`: during a `visitorKeys`-ordered recursive walk,
 * every node with two or more visitor keys emits a separator `f:<field>`
 * immediately before each field that contributes tokens. Array fields
 * also emit `hole` for each null element so sparse holes keep their
 * position. Nodes with zero or one visitor key have no competing slot to
 * confuse values with, so they need no separator; their array elements still
 * emit `hole` when sparse (e.g. `ArrayExpression`). Silent wrappers with
 * two or more keys (e.g. `VariableDeclarator` with `id`/`init`) emit
 * separators for their slots even though they emit no node token, which is
 * what separates `let a, b;` from `let a = b;`. Silent wrappers with a
 * single key (e.g. `BlockStatement` with only `body`) emit no separator, so
 * `if (a) b();` and `if (a) { b(); }` produce the same stream — braces around
 * a single statement are treated as formatting, not structure. Cost is one
 * extra token per field of multi-slot parents that contributes tokens; the
 * alternative "one marker per field including empty" doubles
 * the stream with no extra information, and "one token per node type"
 * would add wrapper tokens that never distinguish code.
 *
 * Block scope (issue #420, round 2): a standalone `BlockStatement` (an array
 * element such as `Program.body`, `BlockStatement.body` or
 * `SwitchCase.consequent`) emits a `block` token so `{ let a; }` differs
 * from `let a;`, and an arrow body block emits `block` so `a => a` differs
 * from `a => { a; }` (expression body returns a value, block body does
 * not). Blocks that are the single body of `if` / `for` / `while` / `else`
 * (and other single-statement bodies, function bodies, `try` / `catch` /
 * `finally` blocks) stay silent, so braces there still count as formatting
 * and an empty `else {}` or `finally {}` still matches having none.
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

import { visitorKeys } from "oxc-parser";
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
 * JSX text and TypeScript type tokens, 3 adds the `block` token for
 * standalone blocks and arrow block bodies (#420 round 2).
 */
export const CLONE_TOKEN_VERSION = 3;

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
  return str === "" ? null : `lit:jsx:${str}`;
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

/** Node types that emit no token; their children carry all meaning. */
export const CLONE_SILENT_NODE_TYPES: ReadonlySet<string> = new Set([
  "Program",
  "ExpressionStatement",
  "ClassBody",
  "TSInterfaceBody",
  "TSEnumBody",
  "TSModuleBlock",
  "TSTypeAnnotation",
  "ParenthesizedExpression",
  "TSParenthesizedType",
  "TemplateLiteral",
  "TSJSDocNonNullableType",
  "TSJSDocNullableType",
  "TSJSDocUnknownType",
]);

/** Specialised (non-keyword) node types that emit a token. */
const SPECIALISED_TOKEN_TYPES = [
  "Identifier",
  "PrivateIdentifier",
  "Literal",
  "TemplateElement",
  "JSXIdentifier",
  "JSXText",
  "JSXOpeningElement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "Property",
  "VariableDeclaration",
  "VariableDeclarator",
  "MemberExpression",
  "CallExpression",
  "MethodDefinition",
  "TSAbstractMethodDefinition",
  "PropertyDefinition",
  "TSAbstractPropertyDefinition",
  "AccessorProperty",
  "TSAbstractAccessorProperty",
  "TSParameterProperty",
  "BinaryExpression",
  "LogicalExpression",
  "UnaryExpression",
  "UpdateExpression",
  "AssignmentExpression",
  "ForOfStatement",
  "YieldExpression",
  "ImportDeclaration",
  "ImportSpecifier",
  "ExportNamedDeclaration",
  "ExportAllDeclaration",
  "ExportSpecifier",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
  "TSEnumMember",
  "TSModuleDeclaration",
  "TSImportEqualsDeclaration",
  "TSPropertySignature",
  "TSMethodSignature",
  "TSIndexSignature",
  "TSMappedType",
  "TSTypeOperator",
  "TSTypePredicate",
  "TSConstructorType",
  "TSTypeParameter",
  "TSNamedTupleMember",
  "JSXExpressionContainer",
  "JSXEmptyExpression",
] as const;

function tokenForNode(node: Node): string | null {
  const keyword = (KEYWORD_TOKENS as Record<string, string>)[node.type];
  if (keyword !== undefined) return keyword;
  switch (node.type) {
    case "Identifier": {
      const n = node as unknown as {
        name: string;
        optional?: boolean | undefined;
      };
      return `id:${n.name}${n.optional === true ? ":optional" : ""}`;
    }
    case "PrivateIdentifier": {
      const n = node as unknown as { name: string };
      return `id:#${n.name}`;
    }
    case "Literal": {
      return literalToken(node as unknown as VisitorNode<"Literal">);
    }
    case "TemplateElement": {
      const n = node as unknown as { value: { raw: string } };
      return `tpl:${n.value.raw}`;
    }
    case "JSXIdentifier": {
      const n = node as unknown as { name: string };
      return `jsx:${n.name}`;
    }
    case "JSXText": {
      const n = node as unknown as { value: string };
      return jsxTextToken(n.value);
    }
    case "JSXOpeningElement": {
      const n = node as unknown as { selfClosing: boolean };
      return n.selfClosing ? "jsx:open:self" : "jsx:open";
    }
    case "FunctionDeclaration": {
      const n = node as unknown as {
        async: boolean;
        generator: boolean;
        declare?: boolean | undefined;
      };
      let t = fnToken("fn", n.async, n.generator);
      if (n.declare === true) t += ":declare";
      return t;
    }
    case "FunctionExpression": {
      const n = node as unknown as { async: boolean; generator: boolean };
      return fnToken("fn:expr", n.async, n.generator);
    }
    case "ArrowFunctionExpression": {
      const n = node as unknown as { async: boolean; generator: boolean };
      return fnToken("fn:arrow", n.async, n.generator);
    }
    case "TSDeclareFunction": {
      const n = node as unknown as { async: boolean; generator: boolean };
      return `${fnToken("fn", n.async, n.generator)}:declare`;
    }
    case "TSEmptyBodyFunctionExpression": {
      const n = node as unknown as { async: boolean; generator: boolean };
      return fnToken("fn:empty", n.async, n.generator);
    }
    case "ClassDeclaration": {
      const n = node as unknown as {
        abstract?: boolean | undefined;
        declare?: boolean | undefined;
      };
      return classToken("class", n);
    }
    case "ClassExpression": {
      const n = node as unknown as {
        abstract?: boolean | undefined;
        declare?: boolean | undefined;
      };
      return classToken("class:expr", n);
    }
    case "Property": {
      const n = node as unknown as {
        kind: string;
        computed: boolean;
        method: boolean;
        shorthand: boolean;
      };
      let t = `prop:${n.kind}`;
      if (n.computed) t += ":computed";
      if (n.method) t += ":method";
      if (n.shorthand) t += ":shorthand";
      return t;
    }
    case "VariableDeclaration": {
      const n = node as unknown as {
        kind: string;
        declare?: boolean | undefined;
      };
      return `var:${n.kind}${n.declare === true ? ":declare" : ""}`;
    }
    case "VariableDeclarator": {
      const n = node as unknown as { definite?: boolean | undefined };
      return n.definite === true ? "var:decl:definite" : null;
    }
    case "MemberExpression": {
      const n = node as unknown as {
        computed: boolean;
        optional?: boolean | undefined;
      };
      const base = n.computed ? "member[]" : "member";
      return n.optional === true ? `${base}:optional` : base;
    }
    case "CallExpression": {
      const n = node as unknown as { optional?: boolean | undefined };
      return n.optional === true ? "call:optional" : "call";
    }
    case "MethodDefinition": {
      const n = node as unknown as {
        kind: string;
        computed: boolean;
        static?: boolean | undefined;
        accessibility?: string | null | undefined;
        override?: boolean | undefined;
        optional?: boolean | undefined;
      };
      return methodToken(
        n.kind as VisitorNode<"MethodDefinition">["kind"],
        false,
        n as VisitorNode<"MethodDefinition">,
      );
    }
    case "TSAbstractMethodDefinition": {
      const n = node as unknown as {
        kind: string;
        computed: boolean;
        static?: boolean | undefined;
        accessibility?: string | null | undefined;
        override?: boolean | undefined;
        optional?: boolean | undefined;
      };
      return methodToken(
        n.kind as VisitorNode<"MethodDefinition">["kind"],
        true,
        n as VisitorNode<"MethodDefinition">,
      );
    }
    case "PropertyDefinition": {
      const n = node as unknown as {
        static?: boolean | undefined;
        accessibility?: string | null | undefined;
        override?: boolean | undefined;
        optional?: boolean | undefined;
        definite?: boolean | undefined;
        readonly?: boolean | undefined;
        declare?: boolean | undefined;
        computed?: boolean | undefined;
      };
      return fieldToken("field", false, n);
    }
    case "TSAbstractPropertyDefinition": {
      const n = node as unknown as {
        static?: boolean | undefined;
        accessibility?: string | null | undefined;
        override?: boolean | undefined;
        optional?: boolean | undefined;
        definite?: boolean | undefined;
        readonly?: boolean | undefined;
        declare?: boolean | undefined;
        computed?: boolean | undefined;
      };
      return fieldToken("field", true, n);
    }
    case "AccessorProperty": {
      const n = node as unknown as {
        static?: boolean | undefined;
        accessibility?: string | null | undefined;
        override?: boolean | undefined;
        optional?: boolean | undefined;
        definite?: boolean | undefined;
        readonly?: boolean | undefined;
        declare?: boolean | undefined;
        computed?: boolean | undefined;
      };
      return fieldToken("field:accessor", false, n);
    }
    case "TSAbstractAccessorProperty": {
      const n = node as unknown as {
        static?: boolean | undefined;
        accessibility?: string | null | undefined;
        override?: boolean | undefined;
        optional?: boolean | undefined;
        definite?: boolean | undefined;
        readonly?: boolean | undefined;
        declare?: boolean | undefined;
        computed?: boolean | undefined;
      };
      return fieldToken("field:accessor", true, n);
    }
    case "TSParameterProperty": {
      const n = node as unknown as {
        static?: boolean | undefined;
        accessibility?: string | null | undefined;
        override?: boolean | undefined;
        optional?: boolean | undefined;
        readonly?: boolean | undefined;
      };
      let t = "ts:param-prop";
      t += classModifierSuffixes(n);
      if (n.readonly) t += ":readonly";
      return t;
    }
    case "BinaryExpression": {
      const n = node as unknown as { operator: string };
      return `bin:${n.operator}`;
    }
    case "LogicalExpression": {
      const n = node as unknown as { operator: string };
      return `logic:${n.operator}`;
    }
    case "UnaryExpression": {
      const n = node as unknown as { operator: string };
      return `un:${n.operator}`;
    }
    case "UpdateExpression": {
      const n = node as unknown as { operator: string; prefix: boolean };
      return `upd:${n.operator}:${n.prefix ? "pre" : "post"}`;
    }
    case "AssignmentExpression": {
      const n = node as unknown as { operator: string };
      return `assign:${n.operator}`;
    }
    case "ForOfStatement": {
      const n = node as unknown as { await: boolean };
      return n.await ? "for-of:await" : "for-of";
    }
    case "YieldExpression": {
      const n = node as unknown as { delegate: boolean };
      return n.delegate ? "yield:delegate" : "yield";
    }
    case "ImportDeclaration": {
      const n = node as unknown as { importKind: string };
      return n.importKind === "type" ? "import:type" : "import";
    }
    case "ImportSpecifier": {
      const n = node as unknown as { importKind: string };
      return n.importKind === "type" ? "import:spec:type" : "import:spec";
    }
    case "ExportNamedDeclaration": {
      const n = node as unknown as { exportKind: string };
      return n.exportKind === "type" ? "export:type" : "export";
    }
    case "ExportAllDeclaration": {
      const n = node as unknown as { exportKind: string };
      return n.exportKind === "type" ? "export:*:type" : "export:*";
    }
    case "ExportSpecifier": {
      const n = node as unknown as { exportKind: string };
      return n.exportKind === "type" ? "export:spec:type" : "export:spec";
    }
    case "TSInterfaceDeclaration": {
      const n = node as unknown as { declare?: boolean | undefined };
      return `ts:interface${n.declare === true ? ":declare" : ""}`;
    }
    case "TSTypeAliasDeclaration": {
      const n = node as unknown as { declare?: boolean | undefined };
      return `ts:type${n.declare === true ? ":declare" : ""}`;
    }
    case "TSEnumDeclaration": {
      const n = node as unknown as {
        const: boolean;
        declare: boolean;
      };
      let t = "ts:enum";
      if (n.const) t += ":const";
      if (n.declare) t += ":declare";
      return t;
    }
    case "TSEnumMember": {
      const n = node as unknown as { computed: boolean };
      return `ts:enum-member${n.computed ? ":computed" : ""}`;
    }
    case "TSModuleDeclaration": {
      const n = node as unknown as {
        kind: string;
        declare?: boolean | undefined;
      };
      let t = "ts:module";
      if (n.kind !== "module") t += `:${n.kind}`;
      if (n.declare) t += ":declare";
      return t;
    }
    case "TSImportEqualsDeclaration": {
      const n = node as unknown as { importKind: string };
      return n.importKind === "type"
        ? "ts:import-equals:type"
        : "ts:import-equals";
    }
    case "TSPropertySignature": {
      const n = node as unknown as {
        computed: boolean;
        optional: boolean;
        readonly: boolean;
      };
      let t = "ts:prop";
      if (n.computed) t += ":computed";
      if (n.optional) t += ":optional";
      if (n.readonly) t += ":readonly";
      return t;
    }
    case "TSMethodSignature": {
      const n = node as unknown as {
        kind: string;
        computed: boolean;
        optional: boolean;
      };
      let t = "ts:method-sig";
      if (n.kind !== "method") t += `:${n.kind}`;
      if (n.computed) t += ":computed";
      if (n.optional) t += ":optional";
      return t;
    }
    case "TSIndexSignature": {
      const n = node as unknown as {
        static: boolean;
        readonly: boolean;
      };
      let t = "ts:index-sig";
      if (n.static) t += ":static";
      if (n.readonly) t += ":readonly";
      return t;
    }
    case "TSMappedType": {
      const n = node as unknown as {
        optional: boolean | "=" | "-" | "+" | false;
        readonly: boolean | "=" | "-" | "+" | null;
      };
      let t = "ts:mapped";
      if (n.optional !== false) {
        t += `:optional${n.optional === true ? "" : String(n.optional)}`;
      }
      if (n.readonly !== null) {
        t += `:readonly${n.readonly === true ? "" : String(n.readonly)}`;
      }
      return t;
    }
    case "TSTypeOperator": {
      const n = node as unknown as { operator: string };
      return `ts:${n.operator}`;
    }
    case "TSTypePredicate": {
      const n = node as unknown as { asserts: boolean };
      return `ts:predicate${n.asserts ? ":asserts" : ""}`;
    }
    case "TSConstructorType": {
      const n = node as unknown as { abstract: boolean };
      return `ts:ctor${n.abstract ? ":abstract" : ""}`;
    }
    case "TSNamedTupleMember": {
      const n = node as unknown as { optional?: boolean | undefined };
      return n.optional === true
        ? "ts:named-tuple-member:optional"
        : "ts:named-tuple-member";
    }
    // A comment-only container (`{/* … */}`) parses as a container whose
    // expression is `JSXEmptyExpression` and carries no meaning, so it emits
    // no token: `<div>{/* c */}</div>` and `<div></div>` share a stream.
    case "JSXExpressionContainer": {
      const n = node as unknown as { expression?: { type?: string } };
      return n.expression?.type === "JSXEmptyExpression" ? null : "jsx:expr";
    }
    case "JSXEmptyExpression": {
      return null;
    }
    case "TSTypeParameter": {
      const n = node as unknown as {
        in: boolean;
        out: boolean;
        const: boolean;
      };
      let t = "ts:type-param";
      if (n.in) t += ":in";
      if (n.out) t += ":out";
      if (n.const) t += ":const";
      return t;
    }
    default: {
      return null;
    }
  }
}

/**
 * Build the clone-token visitor for one file. `lineMap` is the same
 * `buildLineMap(source)` the tier extractors use, so token lines match every
 * other row's line numbers. The walk is driven by `visitorKeys` rather than
 * the generated `Visitor` child order: `cloneTokenVisitor` returns a visitor
 * whose `Program` entry drives a recursive `visitorKeys` walk that interleaves
 * `f:<field>` separators. Other entries are no-ops kept only so the coverage
 * test can see that a node type is handled. Every emitted token gets a
 * matching `"/"` close so the stream encodes tree shape.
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

  function walk(
    node: Node,
    parentType = "",
    field = "",
    isArrayElement = false,
  ): void {
    let token: string | null;
    if (node.type === "BlockStatement") {
      const emitBlock =
        isArrayElement ||
        (parentType === "ArrowFunctionExpression" && field === "body");
      token = emitBlock ? "block" : null;
    } else {
      token = tokenForNode(node);
    }
    if (token !== null) {
      push(token, node.start);
    }
    const keys: readonly string[] =
      (visitorKeys as Record<string, readonly string[]>)[node.type] ?? [];
    const isMultiSlot = keys.length >= 2;
    for (const key of keys) {
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        if (value.length === 0) continue;
        const markerIndex = isMultiSlot ? out.tokens.length : -1;
        if (isMultiSlot) push(`f:${key}`, node.start);
        for (const el of value) {
          if (el === null || el === undefined) {
            push("hole", node.start);
          } else if (
            el !== null &&
            typeof el === "object" &&
            "type" in (el as Record<string, unknown>)
          ) {
            // Single-slot array parents (e.g. ArrayExpression.elements) still
            // need hole positions; multi-slot parents already emitted f:<key>.
            walk(el as Node, node.type, key, true);
          }
        }
        // Suppress the separator when the whole array emitted nothing
        // (e.g. a lone JSXText that trims to empty) so formatting-only
        // children do not create a difference.
        if (markerIndex !== -1 && out.tokens.length === markerIndex + 1) {
          out.tokens.pop();
          out.lines.pop();
        }
      } else if (
        value !== null &&
        value !== undefined &&
        typeof value === "object" &&
        "type" in (value as Record<string, unknown>)
      ) {
        const markerIndex = isMultiSlot ? out.tokens.length : -1;
        if (isMultiSlot) push(`f:${key}`, node.start);
        walk(value as Node, node.type, key, false);
        if (markerIndex !== -1 && out.tokens.length === markerIndex + 1) {
          out.tokens.pop();
          out.lines.pop();
        }
      }
    }
    if (token !== null) {
      pushClose(node);
    }
  }

  const noop = () => {};
  const visitor: VisitorObject = {
    Program(node: Node) {
      walk(node);
    },
  } as unknown as VisitorObject;
  // No-op entries for every tokenised type so the coverage test can see them;
  // they never emit (the Program walk does).
  for (const t of Object.keys(KEYWORD_TOKENS)) {
    (visitor as unknown as Record<string, unknown>)[t] = noop;
    (visitor as unknown as Record<string, unknown>)[`${t}:exit`] = noop;
  }
  for (const t of SPECIALISED_TOKEN_TYPES) {
    (visitor as unknown as Record<string, unknown>)[t] = noop;
    (visitor as unknown as Record<string, unknown>)[`${t}:exit`] = noop;
  }
  // BlockStatement emits conditionally (see walk), so it needs coverage
  // entries even though most positions stay silent.
  (visitor as unknown as Record<string, unknown>)["BlockStatement"] = noop;
  (visitor as unknown as Record<string, unknown>)["BlockStatement:exit"] = noop;
  // Deterministic close for JSXText/VariableDeclarator null tokens is already
  // handled (token null means no open/close); no extra bookkeeping.
  return visitor;
}
