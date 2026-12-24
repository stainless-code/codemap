import type { Node, VisitorObject } from "oxc-parser";

import { oxcParser } from "../lazy-packages";
import { offsetToLine } from "./offsets";

export interface CloneTokenStream {
  tokens: string[];
  lines: number[];
}

/** Bump when the token stream changes so an existing index rebuilds instead of mixing old and new streams. */
export const CLONE_TOKEN_VERSION = 3;

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

const KEYWORD_TOKENS: Readonly<Record<string, string>> = {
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
  StaticBlock: "class:static",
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
  ExportDefaultDeclaration: "export:default",
  ImportAttribute: "import:attribute",
  ImportDefaultSpecifier: "import:default",
  ImportNamespaceSpecifier: "import:ns",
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

/** JSX text as React would keep it (`cleanJSXElementLiteralChild` from `@babel/types`). */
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

export function cloneTokenVisitor(
  lineMap: number[],
  out: CloneTokenStream,
): VisitorObject {
  const { visitorKeys } = oxcParser();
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
  (visitor as unknown as Record<string, unknown>)["BlockStatement"] = noop;
  (visitor as unknown as Record<string, unknown>)["BlockStatement:exit"] = noop;
  return visitor;
}
