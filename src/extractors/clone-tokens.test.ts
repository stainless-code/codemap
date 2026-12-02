import { describe, expect, it } from "bun:test";

import { parseSync, visitorKeys } from "oxc-parser";

import { extractFileData } from "../parser";
import { cloneTokenVisitor } from "./clone-tokens";

function streamOf(source: string, relPath = "a.ts") {
  const data = extractFileData(relPath, source, relPath, {
    collectCloneTokens: true,
  });
  return data.cloneTokens!;
}

describe("clone token stream", () => {
  it("is absent unless the caller opts in", () => {
    const data = extractFileData("a.ts", "export const a = 1;\n", "a.ts");
    expect(data.cloneTokens).toBeUndefined();
  });

  it("keeps identifier names and literal values in strict mode", () => {
    const stream = streamOf("const width = 0x10;\nconst label = 'hello';\n");
    expect(stream.tokens).toEqual([
      "var:const",
      "f:id",
      "id:width",
      "/",
      "f:init",
      "lit:n:0x10",
      "/",
      "/",
      "var:const",
      "f:id",
      "id:label",
      "/",
      "f:init",
      "lit:s:hello",
      "/",
      "/",
    ]);
  });

  it("drops comments and whitespace but keeps operator and statement kinds", () => {
    const stream = streamOf(
      [
        "// a comment that must not become tokens",
        "export function pick(rows) {",
        "  if (rows.length > 0) {",
        "    return rows.filter((row) => row.total);",
        "  }",
        "  return [];",
        "}",
        "",
      ].join("\n"),
    );
    expect(stream.tokens).toEqual([
      "export",
      "f:declaration",
      "fn",
      "f:id",
      "id:pick",
      "/",
      "f:params",
      "id:rows",
      "/",
      "f:body",
      "if",
      "f:test",
      "bin:>",
      "f:left",
      "member",
      "f:object",
      "id:rows",
      "/",
      "f:property",
      "id:length",
      "/",
      "/",
      "f:right",
      "lit:n:0",
      "/",
      "/",
      "f:consequent",
      "return",
      "call",
      "f:callee",
      "member",
      "f:object",
      "id:rows",
      "/",
      "f:property",
      "id:filter",
      "/",
      "/",
      "f:arguments",
      "fn:arrow",
      "f:params",
      "id:row",
      "/",
      "f:body",
      "member",
      "f:object",
      "id:row",
      "/",
      "f:property",
      "id:total",
      "/",
      "/",
      "/",
      "/",
      "/",
      "/",
      "return",
      "array",
      "/",
      "/",
      "/",
      "/",
    ]);
    expect(stream.tokens.some((token) => token.includes("comment"))).toBe(
      false,
    );
  });

  it("records the 1-based line of every token", () => {
    const stream = streamOf("const a = 1;\n\nconst b = 2;\n");
    expect(stream.lines).toEqual([
      1, 1, 1, 1, 1, 1, 1, 1, 3, 3, 3, 3, 3, 3, 3, 3,
    ]);
  });

  it("normalises template literals and regex literals", () => {
    const stream = streamOf(
      "const re = /ab+c/gi;\nconst tpl = `x ${re.source} y`;\n",
    );
    expect(stream.tokens).toEqual([
      "var:const",
      "f:id",
      "id:re",
      "/",
      "f:init",
      "lit:re:ab+c/gi",
      "/",
      "/",
      "var:const",
      "f:id",
      "id:tpl",
      "/",
      "f:init",
      "f:quasis",
      "tpl:x ",
      "/",
      "tpl: y",
      "/",
      "f:expressions",
      "member",
      "f:object",
      "id:re",
      "/",
      "f:property",
      "id:source",
      "/",
      "/",
      "/",
    ]);
  });

  it("gives different tree shapes different streams (item 5)", () => {
    const nested = streamOf("f(g(x), y);\n").tokens;
    const wide = streamOf("f(g(x, y));\n").tokens;
    expect(nested).not.toEqual(wide);
  });

  it("keeps identical code identical after structure markers (item 5 guard)", () => {
    const withNoise = streamOf("const a = 1; // trailing comment\n").tokens;
    const plain = streamOf("const a=1;\n").tokens;
    expect(withNoise).toEqual(plain);
  });

  it("distinguishes async, generator and sync functions (item 6)", () => {
    const sync = streamOf("function h() { return 1; }\n").tokens;
    const async_ = streamOf("async function h() { return 1; }\n").tokens;
    const gen = streamOf("function* h() { yield 1; }\n").tokens;
    const asyncGen = streamOf("async function* h() { yield 1; }\n").tokens;
    expect(async_).not.toEqual(sync);
    expect(gen).not.toEqual(sync);
    expect(asyncGen).not.toEqual(async_);
    expect(asyncGen).not.toEqual(gen);
  });

  it("distinguishes prefix from postfix updates (item 7)", () => {
    expect(streamOf("++value;\n").tokens).not.toEqual(
      streamOf("value++;\n").tokens,
    );
    expect(streamOf("--value;\n").tokens).not.toEqual(
      streamOf("value--;\n").tokens,
    );
  });

  // Issue #420: JSX text and TypeScript types must change the stream.

  it("distinguishes JSX text content (#420)", () => {
    const hello = streamOf("<p>Hello</p>", "a.tsx");
    const bye = streamOf("<p>Bye</p>", "a.tsx");
    expect(hello.tokens).not.toEqual(bye.tokens);
  });

  it("emits JSX text as a lit:jsx literal token (#420)", () => {
    const stream = streamOf("<p>Hello</p>", "a.tsx");
    expect(stream.tokens).toContain("lit:jsx:Hello");
  });

  it("drops JSX whitespace that contains a line break (#420)", () => {
    const withWs = streamOf("<p>\n</p>", "a.tsx");
    const empty = streamOf("<p></p>", "a.tsx");
    expect(withWs.tokens).toEqual(empty.tokens);
  });

  it("trims JSX indentation per line (#420)", () => {
    const indented = streamOf("<p>\n  Hello\n  World\n</p>", "a.tsx");
    const flat = streamOf("<p>Hello World</p>", "a.tsx");
    expect(indented.tokens).toEqual(flat.tokens);
  });

  it("keeps single-line JSX spaces as literal text (#420)", () => {
    const spaced = streamOf("<p> Hello </p>", "a.tsx");
    const tight = streamOf("<p>Hello</p>", "a.tsx");
    expect(spaced.tokens).not.toEqual(tight.tokens);
  });

  it("distinguishes parameter and return types (#420)", () => {
    const num = streamOf("const f = (a: number): number => a;\n");
    const str = streamOf("const f = (a: string): string => a;\n");
    expect(num.tokens).not.toEqual(str.tokens);
  });

  it("distinguishes interface member types (#420)", () => {
    const num = streamOf("interface A { x: number }\n");
    const str = streamOf("interface A { x: string }\n");
    expect(num.tokens).not.toEqual(str.tokens);
  });

  it("distinguishes unions from intersections (#420)", () => {
    const union = streamOf("type T = 'a' | 'b';\n");
    const inter = streamOf("type T = 'a' & 'b';\n");
    expect(union.tokens).not.toEqual(inter.tokens);
  });

  it("distinguishes type imports from value imports (#420)", () => {
    const typeImp = streamOf("import type { A } from 'm';\n");
    const valueImp = streamOf("import { A } from 'm';\n");
    expect(typeImp.tokens).not.toEqual(valueImp.tokens);
  });

  it("distinguishes type exports from value exports (#420)", () => {
    const typeExp = streamOf("export type { A } from 'm';\n");
    const valueExp = streamOf("export { A } from 'm';\n");
    expect(typeExp.tokens).not.toEqual(valueExp.tokens);
  });

  it("distinguishes keyword type variants (#420)", () => {
    const pairs: [string, string][] = [
      ["type T = any;\n", "type T = unknown;\n"],
      ["type T = null;\n", "type T = undefined;\n"],
      ["type T = void;\n", "type T = never;\n"],
      ["type T = symbol;\n", "type T = object;\n"],
      ["type T = object;\n", "type T = bigint;\n"],
    ];
    for (const [a, b] of pairs) {
      expect(streamOf(a).tokens).not.toEqual(streamOf(b).tokens);
    }
  });

  it("distinguishes arrays from tuples and tuple element order (#420)", () => {
    expect(streamOf("type T = number[];\n").tokens).not.toEqual(
      streamOf("type T = string[];\n").tokens,
    );
    expect(streamOf("type T = [number, string];\n").tokens).not.toEqual(
      streamOf("type T = [string, number];\n").tokens,
    );
    expect(streamOf("type T = [number, string];\n").tokens).not.toEqual(
      streamOf("type T = number[];\n").tokens,
    );
  });

  it("distinguishes generic type arguments (#420)", () => {
    expect(streamOf("type T = Array<number>;\n").tokens).not.toEqual(
      streamOf("type T = Array<string>;\n").tokens,
    );
    expect(streamOf("type T = Array<number>;\n").tokens).not.toEqual(
      streamOf("type T = Array;\n").tokens,
    );
  });

  it("distinguishes generic constraints, defaults and variance (#420)", () => {
    expect(streamOf("type T<U extends string> = U;\n").tokens).not.toEqual(
      streamOf("type T<U extends number> = U;\n").tokens,
    );
    expect(streamOf("type T<U = string> = U;\n").tokens).not.toEqual(
      streamOf("type T<U> = U;\n").tokens,
    );
    expect(streamOf("type T<in U> = U;\n").tokens).not.toEqual(
      streamOf("type T<U> = U;\n").tokens,
    );
  });

  it("distinguishes function types, constructor types and type parameters (#420)", () => {
    expect(streamOf("type F = (a: number) => void;\n").tokens).not.toEqual(
      streamOf("type F = (a: string) => void;\n").tokens,
    );
    expect(
      streamOf("type F = new (a: number) => object;\n").tokens,
    ).not.toEqual(streamOf("type F = (a: number) => void;\n").tokens);
    expect(
      streamOf("function h<T>(a: T): T { return a; }\n").tokens,
    ).not.toEqual(
      streamOf("function h(a: unknown): unknown { return a; }\n").tokens,
    );
  });

  it("distinguishes literal types (#420)", () => {
    expect(streamOf("type T = 'a';\n").tokens).not.toEqual(
      streamOf("type T = 'b';\n").tokens,
    );
    expect(streamOf("type T = true;\n").tokens).not.toEqual(
      streamOf("type T = false;\n").tokens,
    );
    expect(streamOf("type T = 1;\n").tokens).not.toEqual(
      streamOf("type T = 2;\n").tokens,
    );
  });

  it("distinguishes keyof, typeof, readonly and unique (#420)", () => {
    expect(streamOf("type T = keyof U;\n").tokens).not.toEqual(
      streamOf("type T = typeof x;\n").tokens,
    );
    expect(streamOf("type T = readonly string[];\n").tokens).not.toEqual(
      streamOf("type T = string[];\n").tokens,
    );
    expect(streamOf("type T = unique symbol;\n").tokens).not.toEqual(
      streamOf("type T = symbol;\n").tokens,
    );
    expect(streamOf("type T = typeof x;\n").tokens).not.toEqual(
      streamOf("type T = x;\n").tokens,
    );
  });

  it("distinguishes indexed access and conditional types from unions (#420)", () => {
    expect(streamOf("type T = U[K];\n").tokens).not.toEqual(
      streamOf("type T = U & K;\n").tokens,
    );
    expect(streamOf("type T = U extends V ? W : Z;\n").tokens).not.toEqual(
      streamOf("type T = U | V | W | Z;\n").tokens,
    );
  });

  it("distinguishes mapped type modifiers (#420)", () => {
    expect(
      streamOf("type T = { [K in keyof U]?: string };\n").tokens,
    ).not.toEqual(streamOf("type T = { [K in keyof U]: string };\n").tokens);
  });

  it("distinguishes type predicates (#420)", () => {
    expect(streamOf("type F = (x: any) => x is string;\n").tokens).not.toEqual(
      streamOf("type F = (x: any) => boolean;\n").tokens,
    );
  });

  it("distinguishes optional and readonly members (#420)", () => {
    expect(streamOf("type T = { x?: number };\n").tokens).not.toEqual(
      streamOf("type T = { x: number };\n").tokens,
    );
    expect(streamOf("type T = { readonly x: number };\n").tokens).not.toEqual(
      streamOf("type T = { x: number };\n").tokens,
    );
    expect(streamOf("function h(a?: number) {}\n").tokens).not.toEqual(
      streamOf("function h(a: number) {}\n").tokens,
    );
  });

  it("distinguishes accessibility, abstract, override and declare (#420)", () => {
    expect(streamOf("class A { private x = 1; }\n").tokens).not.toEqual(
      streamOf("class A { x = 1; }\n").tokens,
    );
    expect(streamOf("abstract class A {}\n").tokens).not.toEqual(
      streamOf("class A {}\n").tokens,
    );
    expect(
      streamOf("class A extends B { override m() {} }\n").tokens,
    ).not.toEqual(streamOf("class A extends B { m() {} }\n").tokens);
    expect(streamOf("declare const x: number;\n").tokens).not.toEqual(
      streamOf("const x: number;\n").tokens,
    );
    expect(streamOf("class A { static m() {} }\n").tokens).not.toEqual(
      streamOf("class A { m() {} }\n").tokens,
    );
    expect(
      streamOf("class A { constructor(private x: number) {} }\n").tokens,
    ).not.toEqual(streamOf("class A { constructor(x: number) {} }\n").tokens);
  });

  it("distinguishes declare function overloads and abstract methods (#420)", () => {
    expect(streamOf("declare function h(): void;\n").tokens).not.toEqual(
      streamOf("function h(): void {}\n").tokens,
    );
    expect(
      streamOf("abstract class A { abstract m(): void; }\n").tokens,
    ).not.toEqual(streamOf("abstract class A { m(): void {} }\n").tokens);
  });

  it("distinguishes enum member computed keys (#420)", () => {
    expect(streamOf("enum E { [K] = 1 }\n").tokens).not.toEqual(
      streamOf("enum E { K = 1 }\n").tokens,
    );
  });

  it("distinguishes JSX open, self-closing and fragment forms (#420)", () => {
    expect(streamOf("<img src='a' />", "a.tsx").tokens).not.toEqual(
      streamOf("<img src='a'></img>", "a.tsx").tokens,
    );
    expect(streamOf("<p>x</p>", "a.tsx").tokens).not.toEqual(
      streamOf("<>x</>", "a.tsx").tokens,
    );
    expect(streamOf("<svg:rect />", "a.tsx").tokens).not.toEqual(
      streamOf("<rect />", "a.tsx").tokens,
    );
  });

  it("distinguishes optional member and call access (#420 r3)", () => {
    const pairs: [string, string][] = [
      ["a?.b.c;", "a.b?.c;"],
      ["a?.b[c];", "a.b?.[c];"],
      ["a?.b();", "a.b?.();"],
      ["a?.f?.();", "a?.f();"],
    ];
    for (const [a, b] of pairs) {
      expect(streamOf(a).tokens).not.toEqual(streamOf(b).tokens);
    }
  });

  it("distinguishes optional named tuple members (#420 r3)", () => {
    expect(streamOf("type T = [a?: string];\n").tokens).not.toEqual(
      streamOf("type T = [a: string];\n").tokens,
    );
  });

  it("ignores comment-only JSX containers (#420 r3)", () => {
    expect(streamOf("<div></div>", "a.tsx").tokens).toEqual(
      streamOf("<div>{/* n */}</div>", "a.tsx").tokens,
    );
    expect(streamOf("<p>x{/* c */}</p>", "a.tsx").tokens).toEqual(
      streamOf("<p>x</p>", "a.tsx").tokens,
    );
    expect(streamOf("<div>{value}</div>", "a.tsx").tokens).not.toEqual(
      streamOf("<div></div>", "a.tsx").tokens,
    );
  });

  it("distinguishes the seven round-1 field gaps (#420 r1)", () => {
    const pairs: [string, string][] = [
      ["if(a){b();}else{c();}", "if(a){b();c();}"],
      ["let a, b;", "let a = b;"],
      ["for(a();;){c();}", "for(;a();){c();}"],
      ["for(;a();){c();}", "for(;;a()){c();}"],
      ["const f=(a,b)=>c;", "const f=(a)=>{b;c;};"],
      ["const x=[,a];", "const x=[a];"],
      ["switch(a){default: b();}", "switch(a){case b(): }"],
    ];
    for (const [a, b] of pairs) {
      expect(streamOf(a).tokens).not.toEqual(streamOf(b).tokens);
    }
  });

  it("covers optional and list fields per node type (#420 r1)", () => {
    // One general rule: `f:<field>` before each present child of a
    // multi-slot parent (`visitorKeys.length >= 2`), plus `hole` for sparse
    // array entries. A full generator that mutates the AST per type and
    // reprints would need hand-built constructors for ~165 types (many need
    // ambient context like JSX or decorators) and is out of proportion, so
    // this table hand-covers every multi-slot node type whose fields can be
    // optional or a list. Skipped: leaf types with no visitor keys
    // (Literal, Identifier, ThisExpression, …) and single-slot silent
    // wrappers (Program, ExpressionStatement, ClassBody,
    // TemplateLiteral, …) — with a single child there is no competing slot,
    // so the child token stream already identifies the tree. BlockStatement
    // is covered separately (#420 r2): standalone and arrow block bodies
    // emit `block`, single-statement bodies stay silent.
    const pairs: [string, string][] = [
      // IfStatement: alternate optional vs consequent list
      ["if(a){b();}else{c();}", "if(a){b();c();}"],
      ["if(a) b(); else c();", "if(a) b();"],
      // ForStatement: init / test / update optional slots
      ["for(a();;){c();}", "for(;a();){c();}"],
      ["for(;a();){c();}", "for(;;a()){c();}"],
      ["for(let i=0;i<3;i++){}", "for(let i=0;;i++){}"],
      // VariableDeclaration + VariableDeclarator: init optional, declarations list
      ["let a, b;", "let a = b;"],
      ["let a = 1;", "let a;"],
      ["let a, b = 2;", "let a, b;"],
      // ArrowFunctionExpression + FunctionDeclaration: params list vs body
      ["const f=(a,b)=>c;", "const f=(a)=>{b;c;};"],
      ["function h(a,b){}", "function h(a){}"],
      ["function h(a){return a;}", "function h(a){}"],
      // ArrayExpression: elements list incl. hole
      ["const x=[,a];", "const x=[a];"],
      ["const x=[a,b];", "const x=[a];"],
      // ArrayPattern: elements list
      ["let [a,b]=c;", "let [a]=c;"],
      // ObjectExpression: properties list
      ["const o={a:1,b:2};", "const o={a:1};"],
      // ObjectPattern: properties list
      ["let {a,b}=c;", "let {a}=c;"],
      // Call / New: callee vs arguments list
      ["f(a,b);", "f(a);"],
      ["new Foo(a,b);", "new Foo(a);"],
      ["f(a,b);", "f(b,a);"],
      // MemberExpression: object vs property neighbouring fields
      ["a.b;", "b.a;"],
      // Binary / Logical: left vs right neighbouring expressions
      ["a+b;", "b+a;"],
      ["a&&b;", "b&&a;"],
      // ConditionalExpression: consequent vs alternate
      ["a?b:c;", "a?c:b;"],
      ["a?b:c;", "a?b:1;"],
      // AssignmentExpression: left vs right
      ["a=b;", "b=a;"],
      // Update / Unary: argument field (single but operator prefix still matters)
      ["++a;", "a++;"],
      // SequenceExpression: expressions list
      ["a,b;", "a;"],
      // ForIn/Of: left vs right/body
      ["for(const k in o){}", "for(const k in o);"],
      ["for(const v of arr){}", "for(const v of (arr,c)){}"],
      // SwitchCase: test optional + consequent list
      ["switch(a){default: b();}", "switch(a){case b(): }"],
      ["switch(a){case b: c(); break;}", "switch(a){case b: break;}"],
      ["switch(a){case b: c();}", "switch(a){case b:;}"],
      // Try / Catch: handler/finalizer optional
      ["try{a();}catch(e){b();}", "try{a();}finally{c();}"],
      ["try{a();}catch{b();}", "try{a();}catch(e){b();}"],
      ["try{}catch(e){}finally{a();}", "try{}catch(e){}"],
      // Class: superClass optional
      ["class A extends B {}", "class A {}"],
      ["class A extends B { m(){} }", "class A { m(){} }"],
      // JSX: openingElement vs children vs closingElement
      ["<p>{a}{b}</p>", "<p>{a}</p>"],
      // Export/Import: specifiers list (notEqual via tokens)
      ["export {a,b};", "export {a};"],
      ["import {a,b} from 'm';", "import {a} from 'm';"],
      // ReturnStatement: argument optional
      ["function h(){return a;}", "function h(){return;}"],
      // Yield / Await argument optional (Yield has optional argument)
      ["function* g(){yield a;}", "function* g(){yield;}"],
      // Class fields: PropertyDefinition value optional
      ["class A{x=1;}", "class A{x;}"],
      ["class A{x=1;y=2;}", "class A{x=1;}"],
    ];
    for (const [a, b] of pairs) {
      const pathA = a.includes("<p>") ? "a.tsx" : "a.ts";
      const pathB = b.includes("<p>") ? "a.tsx" : "a.ts";
      const toksA = streamOf(a, pathA).tokens;
      const toksB = streamOf(b, pathB).tokens;
      expect(toksA).not.toEqual(toksB);
    }
  });

  it("treats braces around a single statement as formatting (#420 r1)", () => {
    // BlockStatement is a single-slot silent wrapper, so the field rule
    // emits no separator for its lone `body` field. `if (a) b();` and
    // `if (a) { b(); }` therefore produce the same stream — choosing the
    // "braces are formatting" reading keeps clones that differ only by
    // optional block braces as clones. The opposite choice (block token)
    // would also be defensible but costs an extra token per block.
    expect(streamOf("if (a) b();\n").tokens).toEqual(
      streamOf("if (a) { b(); }\n").tokens,
    );
    expect(streamOf("for(;;) b();\n").tokens).toEqual(
      streamOf("for(;;) { b(); }\n").tokens,
    );
  });

  it("distinguishes arrow expression body from block body (#420 r2)", () => {
    const expr = streamOf("const f = a => a;\n").tokens;
    const block = streamOf("const f = a => { a; };\n").tokens;
    expect(block).not.toEqual(expr);
    expect(streamOf("const f = a => { b; };\n").tokens).not.toEqual(
      streamOf("const f = a => b;\n").tokens,
    );
  });

  it("distinguishes standalone blocks from the same code without them (#420 r2)", () => {
    const pairs: [string, string][] = [
      ["let a;\n", "{ let a; }\n"],
      ["b(); b();\n", "{ b(); } b();\n"],
      ["switch(a){default: a;}\n", "switch(a){default: { a; }}\n"],
      ["function f(){ { a; } }\n", "function f(){ a; }\n"],
    ];
    for (const [a, b] of pairs) {
      expect(streamOf(a).tokens).not.toEqual(streamOf(b).tokens);
    }
  });

  it("still treats braces around loop and branch bodies as formatting (#420 r2)", () => {
    expect(streamOf("while(a) b();\n").tokens).toEqual(
      streamOf("while(a) { b(); }\n").tokens,
    );
    expect(streamOf("if(a) b(); else c();\n").tokens).toEqual(
      streamOf("if(a) { b(); } else { c(); }\n").tokens,
    );
  });

  it("treats a missing empty else or finally as the same stream (#420 r2)", () => {
    expect(streamOf("if(a){b();}else{}\n").tokens).toEqual(
      streamOf("if(a){b();}\n").tokens,
    );
    expect(streamOf("try{a();}catch(e){}finally{}\n").tokens).toEqual(
      streamOf("try{a();}catch(e){}\n").tokens,
    );
  });

  it("ignores formatting, comments and parens in types and JSX (#420)", () => {
    expect(streamOf("type T = [\n  number,\n  string,\n];\n").tokens).toEqual(
      streamOf("type T = [number, string];\n").tokens,
    );
    expect(streamOf("type T = /* comment */ number;\n").tokens).toEqual(
      streamOf("type T = number;\n").tokens,
    );
    expect(streamOf("const a = (1);\n").tokens).toEqual(
      streamOf("const a = 1;\n").tokens,
    );
    expect(streamOf("type T = (number);\n").tokens).toEqual(
      streamOf("type T = number;\n").tokens,
    );
    expect(streamOf("<p>\n  Hello World\n</p>", "a.tsx").tokens).toEqual(
      streamOf("<p>Hello World</p>", "a.tsx").tokens,
    );
    // Formatting, comments, optional semicolons and trailing commas do not
    // change the stream (round 1).
    expect(streamOf("const a=1").tokens).toEqual(streamOf("const a=1;").tokens);
    expect(streamOf("const a=[1,2].map(x=>x)").tokens).toEqual(
      streamOf("const a=[1,2,].map(x => x)").tokens,
    );
    expect(streamOf("const a=1; // comment\n").tokens).toEqual(
      streamOf("const a=1;").tokens,
    );
  });

  it("covers every visited node type instead of dropping it silently (#420)", () => {
    // Wrappers whose children carry every meaning are documented silent; anything
    // else must be emitted by the clone visitor.
    const silent = new Set([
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
    const visitor = cloneTokenVisitor([], { tokens: [], lines: [] });
    const covered = new Set(
      Object.keys(visitor).map((key) => key.replace(/:exit$/, "")),
    );
    const missing = Object.keys(visitorKeys).filter(
      (type) => !covered.has(type) && !silent.has(type),
    );
    expect(missing).toEqual([]);
  });

  it("seeded fuzz: different trees never share a stream except empty else/finally (#420 r2)", () => {
    // Seeded generator (same shape as the orchestrator clone-fuzz: 60k
    // programs, 23k trees). N is small here (2000, well under two seconds)
    // so the suite stays fast; the seed makes it deterministic.
    // Allowed to share a stream: braces around a single body statement of
    // if / for / while / else (and other single-statement bodies), and an
    // empty `else {}` or `finally {}` matching having none. Anything else
    // must differ. Arrow block bodies and standalone blocks must now differ
    // (covered above), so they are not allowed here.
    let st = 12345;
    const rf = () => {
      st |= 0;
      st = (st + 0x6d2b79f5) | 0;
      let t = Math.imul(st ^ (st >>> 15), 1 | st);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const rnd = (n: number) => Math.floor(rf() * n);
    const pick = <T>(a: T[]) => a[rnd(a.length)]!;
    const V = ["a", "b"];
    const D = "$";
    const E = (d: number): string => {
      if (d <= 0) return pick([...V, "1", "'s'", "null", "this"]);
      const e = () => E(d - 1);
      return pick<() => string>([
        () => pick(V),
        () => `${e()}+${e()}`,
        () => `(${e()}?${e()}:${e()})`,
        () => `f(${[...Array(rnd(3))].map(e).join(",")})`,
        () => `[${[...Array(rnd(3))].map(() => pick([e(), ""])).join(",")}]`,
        () =>
          `({${pick(["a", "a:b", "[a]:b", "...a", "a(){}", "get a(){return b}", "async a(){}"])}${pick(["", ",b"])}})`,
        () => `a.${pick(V)}`,
        () => `a?.${pick(["b", "b.a", "[b]", "(b)"])}`,
        () => `(a?.b).a`,
        () => `a[${e()}]`,
        () =>
          `((${pick(["a", "a,b", "a=b", "...a", "{a}", "[a]", "{a:b}", "{a=b}"])})=>${pick([e(), `{${Q(d - 1)}}`, `({a})`])})`,
        () =>
          `(function ${pick(["", "a"])}(${pick(["", "a", "a,b"])}){${Q(d - 1)}})`,
        () => `(${e()},${e()})`,
        () => `(a=${e()})`,
        () => `new a(${pick(["", e()])})`,
        () => "`x" + D + "{" + pick(V) + "}" + pick(["", "y"]) + "`",
        () => `(class ${pick(["", "a"])} ${pick(["", "extends b"])}{${C()}})`,
        () => `-${pick(V)}`,
        () => `typeof ${pick(V)}`,
        () => `(a as ${T(d - 1)})`,
        () =>
          `<p ${pick(["", "a", "a={b}", "a='b'", "{...a}"])}>${pick(["", "x", "{a}", "<b/>", "x{a}", "{a}x"])}</p>`,
      ])();
    };
    const C = () =>
      pick([
        "",
        "a",
        "a=b",
        "static a",
        "a(){}",
        "static a(){}",
        "get a(){return b}",
        "#a=b",
        "[a]=b",
        "static{a}",
        "a;b",
        "a=b;b",
        "declare a",
        "readonly a",
        "private a",
        "a?:b",
        "a!:b",
        "constructor(private a){}",
      ]);
    const T = (d: number): string =>
      d <= 0
        ? pick(["a", "string", "number", "'x'", "1"])
        : pick<() => string>([
            () => pick(["a", "string"]),
            () => `${T(d - 1)}[]`,
            () => `(${T(d - 1)}|${T(d - 1)})`,
            () => `(${T(d - 1)}&${T(d - 1)})`,
            () => `a<${T(d - 1)}>`,
            () => `[${T(d - 1)},${T(d - 1)}?]`,
            () => `{a${pick(["", "?"])}:${T(d - 1)}}`,
            () => `((a:${T(d - 1)})=>${T(d - 1)})`,
            () => `keyof ${T(d - 1)}`,
            () => `a[${T(d - 1)}]`,
            () => `(a extends ${T(d - 1)}?${T(d - 1)}:b)`,
            () => `{[k in a]${pick(["", "?"])}:${T(d - 1)}}`,
            () => `typeof a`,
          ])();
    const Q = (d: number): string => {
      if (d <= 0) return pick(["a;", "b();", ""]);
      const s = () => Q(d - 1);
      const e = () => E(d - 1);
      return pick<() => string>([
        () => `0,${e()};`,
        () =>
          `if(${e()}){${s()}}${pick(["", `else{${s()}}`, `else if(a){${s()}}`])}`,
        () =>
          `for(${pick(["", e(), "let a=b", "let a,b"])};${pick(["", e()])};${pick(["", e()])}){${s()}}`,
        () => `for(const a of ${e()}){${s()}}`,
        () => `for(const a in ${e()}){${s()}}`,
        () => `while(${e()}){${s()}}`,
        () => `do{${s()}}while(${e()});`,
        () =>
          `${pick(["let", "const", "var"])} ${pick(["a=b", "a=b,c=1", "{a}=b", "{a:c}=b", "[a]=b", "[,a]=b", "{a,...c}=b"])};`,
        () => `let ${pick(["a", "a,c", "a:string", "a:string=b"])};`,
        () => `${s()}${s()}`,
        () =>
          `try{${s()}}${pick([`catch{${s()}}`, `catch(a){${s()}}`, `finally{${s()}}`, `catch{${s()}}finally{${s()}}`])}`,
        () =>
          `switch(a){${pick([`case b:${s()}`, `default:${s()}`, `case a:case b:${s()}`, `case a:${s()}case b:${s()}`, `case a:${s()}default:`])}}`,
        () =>
          `${pick(["", "async "])}function ${pick(["", "*"])}f(${pick(["", "a", "a,b", "a=b", "a?:string", "this:a"])})${pick(["", ":string", ":a is b"])}{${s()}}`,
        () => `throw ${pick(V)};`,
        () => `x:{${s()}break x;}`,
        () =>
          `interface a ${pick(["", "extends b"])}{${pick(["a:b", "a?:b", "a():b", "[k:string]:b", "readonly a:b", "(a):b", "new():b"])}}`,
        () => `type a=${T(d - 1)};`,
        () => `enum a{${pick(["b", "b=1", "b,c", "b='x'"])}}`,
        () =>
          `class a ${pick(["", "extends b", "implements b", "extends b implements c"])}{${C()}}`,
      ])();
    };
    const norm = (n: unknown): unknown => {
      if (Array.isArray(n)) return n.map(norm);
      if (n && typeof n === "object") {
        if (n instanceof RegExp) return String(n);
        const rec = n as Record<string, unknown>;
        const type = rec.type;
        if (
          type === "ParenthesizedExpression" ||
          type === "TSParenthesizedType"
        ) {
          return norm(rec.expression ?? rec.typeAnnotation);
        }
        const o: Record<string, unknown> = {};
        for (const k of Object.keys(rec).sort()) {
          if (
            ["start", "end", "range", "loc", "raw", "parent", "span"].includes(
              k,
            )
          )
            continue;
          const v = rec[k];
          o[k] = typeof v === "bigint" ? String(v) : norm(v);
        }
        return o;
      }
      return n;
    };
    const unwrap = (node: unknown): unknown => {
      if (node && typeof node === "object" && !Array.isArray(node)) {
        const rec = node as Record<string, unknown>;
        if (rec.type === "BlockStatement") {
          const body = rec.body as unknown[];
          if (Array.isArray(body) && body.length === 1) return body[0];
        }
      }
      return node;
    };
    const allowNorm = (n: unknown): unknown => {
      if (Array.isArray(n)) return n.map(allowNorm);
      if (n && typeof n === "object") {
        const rec = n as Record<string, unknown>;
        const o: Record<string, unknown> = {};
        for (const k of Object.keys(rec).sort()) o[k] = allowNorm(rec[k]);
        if (o.type === "IfStatement") {
          const alt = o.alternate as Record<string, unknown> | null | undefined;
          if (
            alt &&
            alt.type === "BlockStatement" &&
            Array.isArray(alt.body) &&
            alt.body.length === 0
          ) {
            o.alternate = null;
          } else {
            o.alternate = unwrap(o.alternate);
          }
          o.consequent = unwrap(o.consequent);
        } else if (
          o.type === "ForStatement" ||
          o.type === "ForInStatement" ||
          o.type === "ForOfStatement" ||
          o.type === "WhileStatement" ||
          o.type === "DoWhileStatement" ||
          o.type === "WithStatement" ||
          o.type === "LabeledStatement"
        ) {
          o.body = unwrap(o.body);
        } else if (o.type === "TryStatement") {
          const fin = o.finalizer as Record<string, unknown> | null | undefined;
          if (
            fin &&
            fin.type === "BlockStatement" &&
            Array.isArray(fin.body) &&
            fin.body.length === 0
          ) {
            o.finalizer = null;
          }
        }
        return o;
      }
      return n;
    };

    const N = 2000;
    const byStream = new Map<
      string,
      { asts: Map<string, string>; allowed: Map<string, string> }
    >();
    for (let i = 0; i < N; i++) {
      const src = Q(1 + rnd(3));
      let ast: string;
      let allowed: string;
      try {
        const r = parseSync("a.tsx", src, {
          lang: "tsx",
        } as never) as unknown as {
          errors?: unknown[];
          program: unknown;
        };
        if (r.errors?.length) continue;
        const body = (r.program as { body: unknown }).body;
        const normed = norm(body) as unknown;
        ast = JSON.stringify(normed);
        allowed = JSON.stringify(allowNorm(normed));
      } catch (err) {
        throw new Error(`clone fuzz could not compare source: ${src}`, {
          cause: err,
        });
      }
      let cloneTokens: { tokens: string[] } | undefined;
      try {
        cloneTokens = extractFileData("/p/a.tsx", src, "a.tsx", {
          collectCloneTokens: true,
        }).cloneTokens;
      } catch (err) {
        throw new Error(
          `clone extraction failed for source: ${src} (${err instanceof Error ? err.message : String(err)})`,
          { cause: err },
        );
      }
      if (
        cloneTokens === undefined ||
        (cloneTokens.tokens.length === 0 && src.trim() !== "")
      ) {
        throw new Error(
          `clone extraction returned no tokens for source: ${src}`,
        );
      }
      const t = cloneTokens.tokens.join("\u0001");
      let g = byStream.get(t);
      if (!g) {
        g = { asts: new Map(), allowed: new Map() };
        byStream.set(t, g);
      }
      if (!g.asts.has(ast)) g.asts.set(ast, src);
      if (!g.allowed.has(allowed)) g.allowed.set(allowed, src);
    }
    const bad: string[] = [];
    for (const g of byStream.values()) {
      if (g.asts.size > 1 && g.allowed.size > 1) {
        const srcs = [...g.allowed.values()];
        bad.push(`${srcs[0]}   ===   ${srcs[1]}`);
      }
    }
    // Guards against a vacuous pass: the loop must have compared many programs.
    expect(byStream.size).toBeGreaterThan(500);
    expect(bad).toEqual([]);
  });
});
