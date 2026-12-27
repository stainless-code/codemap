import { describe, expect, it } from "bun:test";

import { extractVisibility } from "./extractors/jsdoc";
import { extractFileData } from "./parser";

describe("extractFileData", () => {
  describe("TS / JS extension variants (oxc lang + symbols)", () => {
    it("parses .mts as TypeScript", () => {
      const src = `export const answer = 42;\n`;
      const d = extractFileData("/proj/pkg.mts", src, "pkg.mts");
      expect(d.symbols.some((s) => s.name === "answer")).toBe(true);
    });

    it("parses .cts as TypeScript", () => {
      const src = `export const answer = 42;\n`;
      const d = extractFileData("/proj/pkg.cts", src, "pkg.cts");
      expect(d.symbols.some((s) => s.name === "answer")).toBe(true);
    });

    it("parses .mjs as JavaScript", () => {
      const src = `export const answer = 42;\n`;
      const d = extractFileData("/proj/pkg.mjs", src, "pkg.mjs");
      expect(d.symbols.some((s) => s.name === "answer")).toBe(true);
    });

    it("parses .cjs as JavaScript", () => {
      const src = `const answer = 42;\nmodule.exports = { answer };\n`;
      const d = extractFileData("/proj/pkg.cjs", src, "pkg.cjs");
      expect(d.symbols.some((s) => s.name === "answer")).toBe(true);
    });

    it("parses JSX in .js files (symbols, components, JSX rows)", () => {
      const src = `export function Button({ label }) {\n  return <button className="b" onClick={() => {}}>{label}</button>;\n}\n`;
      const d = extractFileData("/proj/x.js", src, "x.js");
      expect(d.parseErrors).toEqual([]);
      expect(d.symbols.some((s) => s.name === "Button")).toBe(true);
      expect(d.components.some((c) => c.name === "Button")).toBe(true);
      expect(d.jsxElements.length).toBeGreaterThan(0);
      expect(d.jsxAttributes.some((a) => a.name === "className")).toBe(true);
    });

    it("parses JSX in .mjs and .cjs files", () => {
      const src = `export const View = () => <div><span>hi</span></div>;\n`;
      for (const ext of [".mjs", ".cjs"]) {
        const d = extractFileData(`/proj/x${ext}`, src, `x${ext}`);
        expect(d.parseErrors).toEqual([]);
        expect(d.symbols.some((s) => s.name === "View")).toBe(true);
        expect(d.jsxElements.length).toBeGreaterThan(0);
      }
    });

    it("JSX in .js with a later syntax error reports the real error, like .jsx", () => {
      const src = `export function A() { return <div/>; }\nexport const broken = ;\n`;
      const asJs = extractFileData("/proj/x.js", src, "x.js");
      const asJsx = extractFileData("/proj/x.jsx", src, "x.jsx");
      expect(asJs.parseErrors.length).toBeGreaterThan(0);
      expect(asJs.parseErrors.map((e) => e.message)).toEqual(
        asJsx.parseErrors.map((e) => e.message),
      );
      expect(asJs.parseErrors[0]?.message).not.toContain("JSX");
      expect(asJs.symbols.map((s) => s.name)).toEqual(
        asJsx.symbols.map((s) => s.name),
      );
      expect(asJs.components.map((c) => c.name)).toEqual(
        asJsx.components.map((c) => c.name),
      );
      expect(asJs.jsxElements.length).toBe(asJsx.jsxElements.length);
    });

    it("still parses plain .js comparisons as JavaScript", () => {
      const src = `export const ok = (a, b) => a < b && a > -1;\nexport const label = ok(1, 2) ? "y" : "n";\n`;
      const d = extractFileData("/proj/plain.js", src, "plain.js");
      expect(d.parseErrors).toEqual([]);
      expect(d.symbols.some((s) => s.name === "ok")).toBe(true);
      expect(d.symbols.some((s) => s.name === "label")).toBe(true);
    });

    it("does not treat .mts as JSX for component detection", () => {
      const src = `export function NotAComponent() { return null; }\n`;
      const d = extractFileData("/proj/x.mts", src, "x.mts");
      expect(d.components.some((c) => c.name === "NotAComponent")).toBe(false);
    });

    it("treats .tsx as JSX for PascalCase function components", () => {
      const src = `export function Button() { return <button>click</button>; }\n`;
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      expect(d.components.some((c) => c.name === "Button")).toBe(true);
    });
  });

  describe("signatures — generics and return types", () => {
    it("includes return type annotation on functions", () => {
      const src = `export function greet(name: string): string { return name; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "greet")?.signature;
      expect(sig).toBe("greet(name): string");
    });

    it("includes generic type params on functions", () => {
      const src = `export function identity<T>(val: T): T { return val; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "identity")?.signature;
      expect(sig).toBe("identity<T>(val): T");
    });

    it("includes constrained generics", () => {
      const src = `export function first<T extends string>(items: T[]): T { return items[0]; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "first")?.signature;
      expect(sig).toBe("first<T extends string>(items): T");
    });

    it("includes return type on arrow functions", () => {
      const src = `export const add = (a: number, b: number): number => a + b;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sym = d.symbols.find((s) => s.name === "add");
      expect(sym?.signature).toBe("add(a, b): number");
      expect(sym?.return_type).toBe("number");
      expect(sym?.is_async).toBe(0);
    });

    it("records async and generator shape columns", () => {
      const src = [
        "async function load(): Promise<void> {}",
        "function* gen(): Generator<number> {}",
      ].join("\n");
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "load")).toMatchObject({
        return_type: "Promise<void>",
        is_async: 1,
        is_generator: 0,
      });
      expect(d.symbols.find((s) => s.name === "gen")).toMatchObject({
        return_type: "Generator<number>",
        is_async: 0,
        is_generator: 1,
      });
    });

    it("includes generics on arrow functions", () => {
      const src = `export const wrap = <T>(val: T): T[] => [val];\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "wrap")?.signature;
      expect(sig).toBe("wrap<T>(val): T[]");
    });

    it("includes generics on type aliases", () => {
      const src = `export type Result<T, E = Error> = { ok: T } | { err: E };\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "Result")?.signature;
      expect(sig).toBe("type Result<T, E = Error>");
    });

    it("includes generics and extends on interfaces", () => {
      const src = `export interface Repo<T> extends Iterable<T> { get(id: string): T; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "Repo")?.signature;
      expect(sig).toBe("interface Repo<T> extends Iterable<T>");
    });

    it("includes generics, extends, and implements on classes", () => {
      const src = `export class Store<T> extends Base<T> implements IStore<T> {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "Store")?.signature;
      expect(sig).toBe("class Store<T> extends Base<T> implements IStore<T>");
    });

    it("handles union return types", () => {
      const src = `export function parse(s: string): number | null { return null; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "parse")?.signature;
      expect(sig).toBe("parse(s): number | null");
    });

    it("handles Promise return type", () => {
      const src = `export async function load(): Promise<void> {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "load")?.signature;
      expect(sig).toBe("load(): Promise<void>");
    });

    it("omits return type when unannotated", () => {
      const src = `export function run() { return 1; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sig = d.symbols.find((s) => s.name === "run")?.signature;
      expect(sig).toBe("run()");
    });
  });

  describe("enum members extraction", () => {
    it("extracts string enum members with values", () => {
      const src = `export enum Status { Active = "active", Inactive = "inactive" }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sym = d.symbols.find((s) => s.name === "Status");
      expect(sym?.kind).toBe("enum");
      const members = JSON.parse(sym!.members!);
      expect(members).toEqual([
        { name: "Active", value: "active" },
        { name: "Inactive", value: "inactive" },
      ]);
    });

    it("extracts numeric enum members", () => {
      const src = `export enum Dir { Up = 0, Down = 1, Left = 2 }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const members = JSON.parse(
        d.symbols.find((s) => s.name === "Dir")!.members!,
      );
      expect(members).toEqual([
        { name: "Up", value: 0 },
        { name: "Down", value: 1 },
        { name: "Left", value: 2 },
      ]);
    });

    it("extracts implicit-value enum members (no initializer)", () => {
      const src = `export enum Color { Red, Green, Blue }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const members = JSON.parse(
        d.symbols.find((s) => s.name === "Color")!.members!,
      );
      expect(members).toEqual([
        { name: "Red" },
        { name: "Green" },
        { name: "Blue" },
      ]);
    });

    it("returns null members for non-enum symbols", () => {
      const src = `export function foo(): void {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "foo")?.members).toBeNull();
    });
  });

  describe("JSDoc extraction", () => {
    it("attaches single-line JSDoc to function", () => {
      const src = `/** Formats a value. */\nexport function fmt(v: string): string { return v; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "fmt")?.doc_comment).toBe(
        "Formats a value.",
      );
    });

    it("attaches multi-line JSDoc with @deprecated", () => {
      const src = `/**\n * Old helper.\n * @deprecated Use newHelper instead.\n */\nexport function oldHelper(): void {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const doc = d.symbols.find((s) => s.name === "oldHelper")?.doc_comment;
      expect(doc).toContain("Old helper.");
      expect(doc).toContain("@deprecated");
    });

    it("does not attach orphan comment across code boundary", () => {
      const src = `/** Orphan */\nconst x = 1;\nexport function foo(): void {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "foo")?.doc_comment).toBeNull();
    });

    it("attaches JSDoc to interface", () => {
      const src = `/** Session data. */\nexport interface Session { id: string; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "Session")?.doc_comment).toBe(
        "Session data.",
      );
    });

    it("returns null when no JSDoc present", () => {
      const src = `export const x = 42;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "x")?.doc_comment).toBeNull();
    });
  });

  describe("visibility extraction", () => {
    it("extractVisibility returns null for null/empty doc", () => {
      expect(extractVisibility(null)).toBeNull();
      expect(extractVisibility("")).toBeNull();
      expect(extractVisibility("Just prose, no tags.")).toBeNull();
    });

    it("extractVisibility recognises each canonical tag at line start", () => {
      expect(extractVisibility("@public")).toBe("public");
      expect(extractVisibility("@private foo")).toBe("private");
      expect(extractVisibility("Helper.\n@internal")).toBe("internal");
      expect(extractVisibility("\n  @alpha")).toBe("alpha");
      expect(extractVisibility("Body line.\n@beta release")).toBe("beta");
    });

    it("extractVisibility ignores in-prose mentions of tags", () => {
      expect(
        extractVisibility("Reads `@public` / `@private` from doc."),
      ).toBeNull();
      expect(extractVisibility("foo @beta bar")).toBeNull();
    });

    it("extractVisibility takes the first tag in document order", () => {
      expect(extractVisibility("@internal helper.\n@beta release")).toBe(
        "internal",
      );
    });

    it("extractVisibility ignores look-alike longer words", () => {
      expect(extractVisibility("@betaTwo")).toBeNull();
      expect(extractVisibility("@publicly")).toBeNull();
    });

    it("symbol rows expose visibility derived from doc_comment", () => {
      const src = `/**\n * Helper.\n * @internal\n */\nexport function helper(): void {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const sym = d.symbols.find((s) => s.name === "helper");
      expect(sym?.visibility).toBe("internal");
    });

    it("symbols without a visibility tag have null visibility", () => {
      const src = `/** Just prose. */\nexport function plain(): void {}\nexport const undocumented = 1;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "plain")?.visibility).toBeNull();
      expect(
        d.symbols.find((s) => s.name === "undocumented")?.visibility,
      ).toBeNull();
    });

    it("class methods inherit per-method visibility, not class-level", () => {
      const src = `/** @public */\nexport class Svc {\n  /** @internal */\n  helper(): void {}\n  exposed(): void {}\n}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "Svc")?.visibility).toBe(
        "public",
      );
      expect(d.symbols.find((s) => s.name === "helper")?.visibility).toBe(
        "internal",
      );
      expect(
        d.symbols.find((s) => s.name === "exposed")?.visibility,
      ).toBeNull();
    });
  });

  describe("type members extraction", () => {
    it("extracts interface property members", () => {
      const src = `export interface User { id: string; name: string; age?: number; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.typeMembers).toHaveLength(3);
      expect(d.typeMembers[0]).toMatchObject({
        symbol_name: "User",
        name: "id",
        type: "string",
        is_optional: 0,
      });
      expect(d.typeMembers[2]).toMatchObject({
        name: "age",
        type: "number",
        is_optional: 1,
      });
    });

    it("extracts interface method signatures", () => {
      const src = `export interface Store { get(key: string): number; set(key: string, val: number): void; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.typeMembers).toHaveLength(2);
      expect(d.typeMembers[0]).toMatchObject({
        symbol_name: "Store",
        name: "get",
        type: "(key) => number",
      });
      expect(d.typeMembers[1]).toMatchObject({
        name: "set",
        type: "(key, val) => void",
      });
    });

    it("extracts type alias object literal members", () => {
      const src = `export type Config = { host: string; port?: number; };\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.typeMembers).toHaveLength(2);
      expect(d.typeMembers[0]).toMatchObject({
        symbol_name: "Config",
        name: "host",
        type: "string",
      });
      expect(d.typeMembers[1]).toMatchObject({
        name: "port",
        is_optional: 1,
      });
    });

    it("takes numeric and quoted keys and marks a rest parameter", () => {
      const { typeMembers } = extractFileData(
        "/proj/x.ts",
        'type Shape = { 1: string; "two": number; call(a: boolean, ...rest: string[]): void };',
        "x.ts",
      );
      expect(typeMembers.map(({ name, type }) => [String(name), type])).toEqual(
        [
          ["1", "string"],
          ["two", "number"],
          ["call", "(a, ...) => void"],
        ],
      );
    });

    it("does not extract type members from union types", () => {
      const src = `export type Status = "ok" | "error";\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.typeMembers).toHaveLength(0);
    });

    it("does not extract type members from functions", () => {
      const src = `export function foo(): void {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.typeMembers).toHaveLength(0);
    });
  });

  describe("const literal value extraction", () => {
    it("extracts string literal", () => {
      const src = `export const URL = "https://api.example.com";\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "URL")?.value).toBe(
        "https://api.example.com",
      );
    });

    it("extracts number literal", () => {
      const src = `export const MAX = 42;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "MAX")?.value).toBe("42");
    });

    it("extracts boolean literal", () => {
      const src = `export const DEBUG = true;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "DEBUG")?.value).toBe("true");
    });

    it("extracts negative number", () => {
      const src = `export const OFFSET = -1;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "OFFSET")?.value).toBe("-1");
    });

    it("extracts null literal", () => {
      const src = `export const EMPTY = null;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "EMPTY")?.value).toBe("null");
    });

    it("extracts value through as const", () => {
      const src = `export const MODE = "production" as const;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "MODE")?.value).toBe(
        "production",
      );
    });

    it("extracts simple template literal without expressions", () => {
      const src = `export const GREETING = \`hello world\`;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "GREETING")?.value).toBe(
        "hello world",
      );
    });

    it("returns null for non-literal values", () => {
      const src = `export const arr = [1, 2];\nexport const fn = () => {};\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "arr")?.value).toBeNull();
      expect(d.symbols.find((s) => s.name === "fn")?.value).toBeNull();
    });
  });

  describe("variable declaration keyword (const / let / var)", () => {
    it("preserves `const` as kind", () => {
      const src = `const x = 1;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const x = d.symbols.find((s) => s.name === "x");
      expect(x?.kind).toBe("const");
      expect(x?.signature).toBe("const x");
    });

    it("preserves `let` as kind", () => {
      const src = `let y = 2;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const y = d.symbols.find((s) => s.name === "y");
      expect(y?.kind).toBe("let");
      expect(y?.signature).toBe("let y");
    });

    it("preserves `var` as kind", () => {
      const src = `var z = 3;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const z = d.symbols.find((s) => s.name === "z");
      expect(z?.kind).toBe("var");
      expect(z?.signature).toBe("var z");
    });

    it("arrow-function init still wins over the keyword (kind=function)", () => {
      const src = `let handler = () => 1;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "handler")?.kind).toBe(
        "function",
      );
    });

    it("destructuring inherits the declaration keyword", () => {
      const src = `let { a, b } = obj;\nvar [c] = arr;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "a")?.kind).toBe("let");
      expect(d.symbols.find((s) => s.name === "b")?.kind).toBe("let");
      expect(d.symbols.find((s) => s.name === "c")?.kind).toBe("var");
    });

    it("for-of identifier binding inherits the declaration keyword", () => {
      const src = `for (let x of xs) { void x; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "x")?.kind).toBe("let");
    });

    it("for-in identifier binding inherits the declaration keyword", () => {
      const src = `for (const k in obj) { void k; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "k")?.kind).toBe("const");
    });

    it("for-in gives its body a scope of its own", () => {
      const { scopes, references } = extractFileData(
        "/proj/x.ts",
        "for (const key in all) use(key);",
        "x.ts",
      );
      expect(scopes.map(({ kind }) => kind)).toEqual(["module", "for"]);
      expect(
        references.find(({ name }) => name === "use")?.scope_local_id,
      ).toBe(1);
    });

    it("for-of destructured binding inherits the declaration keyword", () => {
      const src = `for (var { id } of items) { void id; }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "id")?.kind).toBe("var");
    });

    it("file_metrics counts each keyword separately", () => {
      const src = [
        `const a = 1;`,
        `const b = 2;`,
        `let c = 3;`,
        `var d = 4;`,
        `var e = 5;`,
        `var f = 6;`,
      ].join("\n");
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.fileMetrics?.const_count).toBe(2);
      expect(d.fileMetrics?.let_count).toBe(1);
      expect(d.fileMetrics?.var_count).toBe(3);
    });
  });

  describe("symbol nesting and scope", () => {
    it("top-level symbols have null parent_name", () => {
      const src = `export function foo(): void {}\nexport const bar = 42;\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "foo")?.parent_name).toBeNull();
      expect(d.symbols.find((s) => s.name === "bar")?.parent_name).toBeNull();
    });

    it("nested function declarations get parent_name", () => {
      const src = `export function outer(): void {\n  function inner(): void {}\n}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "inner")?.parent_name).toBe(
        "outer",
      );
    });

    it("nested arrow functions get parent_name", () => {
      const src = `export function Component(): void {\n  const handler = (): void => {};\n}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.symbols.find((s) => s.name === "handler")?.parent_name).toBe(
        "Component",
      );
    });

    it("class methods get parent_name", () => {
      const src = `export class Svc {\n  async run(id: string): Promise<void> {}\n  static create(): Svc { return new Svc(); }\n}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const run = d.symbols.find((s) => s.name === "run");
      expect(run?.parent_name).toBe("Svc");
      expect(run?.kind).toBe("method");
      expect(run?.signature).toContain("async");
      const create = d.symbols.find((s) => s.name === "create");
      expect(create?.parent_name).toBe("Svc");
      expect(create?.signature).toContain("static");
    });

    it("class properties get parent_name", () => {
      const src = `export class Config {\n  private host: string;\n  readonly port = 3000;\n}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const host = d.symbols.find((s) => s.name === "host");
      expect(host?.parent_name).toBe("Config");
      expect(host?.kind).toBe("property");
      expect(host?.signature).toContain("private");
      const port = d.symbols.find((s) => s.name === "port");
      expect(port?.signature).toContain("readonly");
      expect(port?.value).toBe("3000");
    });

    it("class getters get kind getter", () => {
      const src = `export class Store {\n  get count(): number { return 0; }\n}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const count = d.symbols.find((s) => s.name === "count");
      expect(count?.kind).toBe("getter");
      expect(count?.parent_name).toBe("Store");
    });
  });

  describe("dynamic import extraction", () => {
    it("records literal, template, and expression specifiers with async context", () => {
      const src = [
        "async function load() {",
        "  await import('./foo');",
        "  import('./bar');",
        "}",
        "const x = import(`./${n}.js`);",
        "const y = import(getPath());",
      ].join("\n");
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.dynamicImports).toHaveLength(4);

      const foo = d.dynamicImports.find((r) => r.source_text === "./foo");
      expect(foo).toMatchObject({
        source_kind: "literal",
        in_async_fn: 1,
      });

      const bar = d.dynamicImports.find((r) => r.source_text === "./bar");
      expect(bar).toMatchObject({
        source_kind: "literal",
        in_async_fn: 1,
      });

      const tmpl = d.dynamicImports.find((r) => r.source_kind === "template");
      expect(tmpl?.source_text).toContain("${n}");
      expect(tmpl?.in_async_fn).toBe(0);

      const expr = d.dynamicImports.find((r) => r.source_kind === "expression");
      expect(expr?.source_text).toBe("getPath()");
      expect(expr?.in_async_fn).toBe(0);
    });

    it.each([
      ['lazy(() => import("./x"));', "lazy"],
      [
        'React.lazy(async () => { return await import("./x"); });',
        "React.lazy",
      ],
      [
        'dynamic<Props>(function () { return import("./x"); }, { ssr: false });',
        "dynamic",
      ],
      [
        'loadable(() => import("./x"), { fallback, resolveComponent: (m) => m.X });',
        null,
      ],
      ['loadable(() => import("./x"), { resolveComponent });', null],
      ['loadable(() => import("./x"), options);', null],
      ['loadable(() => import("./x"), { ...options });', null],
      ['lazy(() => import("./x").then(pick));', null],
      ['lazy(() => { track(); return import("./x"); });', null],
      ['lazy(() => retry(() => import("./x")));', "retry"],
      ['lazy(import("./x"));', null],
      ['import("./x");', null],
    ])(
      "records to which call a callback returns it: %s",
      (code, returned_to) => {
        expect(
          extractFileData("/proj/x.ts", code, "x.ts").dynamicImports,
        ).toMatchObject([{ source_text: "./x", returned_to }]);
      },
    );

    it.each([
      ["require(path);", ["expression", "path"]],
      ["require(`./${name}`);", ["template", "`./${name}`"]],
      ['require("./" + name);', ["template", "`./${name}`"]],
      [
        "const require = createRequire(import.meta.url); require(path);",
        ["expression", "path"],
      ],
      ["class Box { require() {} } require(path);", ["expression", "path"]],
      ['require("./x");', []],
      ["require(path, done);", []],
      ["require.resolve(path);", []],
      ["define((require) => { require(path); });", []],
      ['import { require } from "./own"; require(path);', []],
      ["function require() {} require(path);", []],
    ])("records a require of a path from elsewhere: %s", (code, expected) => {
      const { dynamicImports } = extractFileData("/proj/x.ts", code, "x.ts");
      expect(
        dynamicImports.flatMap((r) => [r.source_kind, r.source_text]),
      ).toEqual(expected);
    });

    it.each<
      [code: string, rows: [column: number, returned_to: string | null][]]
    >([
      ['vi.importActual("./x");', [[16, null]]],
      ['vi.mock("./x", () => vi.importActual("./x"));', [[37, "vi.mock"]]],
      ['jest.mock("./x", () => jest.requireActual("./x"));', [[42, "vi.mock"]]],
      ['vi.mock("./y", () => vi.importActual("./x"));', [[37, null]]],
      ['vi.mock("./x", (load) => load());', [[25, "vi.mock"]]],
      ['vi.mock("./x", (load) => wrap(load));', [[16, "vi.mock"]]],
      ['vi.mock("./x", wrap);', [[15, "vi.mock"]]],
      ['vi.mock("./x", async (load) => ({ ...(await load()) }));', []],
      ['vi.mock("./x", () => ({}));\nload();', []],
    ])("marks what a mock of the same path loads: %s", (code, rows) => {
      const { dynamicImports } = extractFileData("/proj/x.ts", code, "x.ts");
      expect(
        dynamicImports.map((r) => [r.column_start, r.returned_to]),
      ).toEqual(rows);
    });

    it("records a joined path like a template", () => {
      const sourceOf = (path: string) =>
        extractFileData("/proj/x.ts", `import(${path});`, "x.ts")
          .dynamicImports.map((r) => [r.source_kind, r.source_text])
          .flat();
      expect(sourceOf('"./pages/" + n')).toEqual([
        "template",
        "`./pages/${n}`",
      ]);
      expect(sourceOf('dir + "/" + (i + 1) + `-${n}.ts`')).toEqual([
        "template",
        "`${dir}/${i + 1}-${n}.ts`",
      ]);
      expect(sourceOf("a + b")).toEqual(["expression", "a + b"]);
      expect(sourceOf('n - "1"')).toEqual(["expression", 'n - "1"']);
    });

    it("flags module-level side effects", () => {
      const src = `import { x } from "./m";\nx();\nfunction f() { y(); }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.hasSideEffects).toBe(1);
    });

    it("flags calls in eager and in deferred-but-anonymous scopes", () => {
      const sideEffects = (src: string) =>
        extractFileData("/proj/x.ts", src, "x.ts").hasSideEffects;
      // Run at import time.
      expect(sideEffects(`(() => { init(); })();\n`)).toBe(1);
      expect(sideEffects(`(function () { init(); })();\n`)).toBe(1);
      expect(sideEffects(`namespace N { init(); }\n`)).toBe(1);
      // Anonymous: module level.
      expect(sideEffects(`export default () => save();\n`)).toBe(1);
      expect(sideEffects(`const obj = { run() { init(); } };\n`)).toBe(1);
      // Deferred behind a name: not a module side effect.
      expect(sideEffects(`const run = () => { init(); };\n`)).toBe(0);
    });
  });

  describe("call graph extraction", () => {
    it("extracts function-to-function calls", () => {
      const src = `function foo() { bar(); baz(); }\nfunction bar() {}\nfunction baz() {}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.calls).toHaveLength(2);
      expect(d.calls[0]).toMatchObject({
        caller_name: "foo",
        caller_scope: "foo",
        callee_name: "bar",
      });
      expect(d.calls[1]).toMatchObject({
        caller_name: "foo",
        caller_scope: "foo",
        callee_name: "baz",
      });
    });

    it("extracts member expression calls", () => {
      const src = `function init() { console.log("hi"); arr.push(1); }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const names = d.calls.map((c) => c.callee_name);
      expect(names).toContain("console.log");
      expect(names).toContain("arr.push");
    });

    it("gives every call its own row", () => {
      const src = `function process() { save(); save(); save(); }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.calls.map((c) => c.column_start)).toEqual([21, 29, 37]);
      expect(d.calls[0]).toMatchObject({
        caller_name: "process",
        callee_name: "save",
      });
    });

    it("tracks calls from arrow functions", () => {
      const src = `const handler = () => { validate(); submit(); };\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.calls).toHaveLength(2);
      expect(d.calls[0].caller_name).toBe("handler");
      expect(d.calls[0].caller_scope).toBe("handler");
    });

    it("attributes module-level calls to <module>", () => {
      const src = `configure();\nfunction foo() { bar(); }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.calls).toHaveLength(2);
      expect(d.calls[0]).toMatchObject({
        caller_name: "<module>",
        caller_scope: "<module>",
        callee_name: "configure",
      });
      expect(d.calls[1]).toMatchObject({
        caller_name: "foo",
        callee_name: "bar",
      });
    });

    it("attributes callback calls to the enclosing named function", () => {
      const src = `function helper(x: number) { return x; }
function outer(xs: number[]) { return xs.map((x) => helper(x)); }
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromOuter = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromOuter).toHaveLength(1);
      expect(fromOuter[0]).toMatchObject({ caller_name: "outer" });
      expect(fromOuter[0]?.caller_scope).toMatch(/^outer\.\$anon_\d+$/);
    });

    it("attributes nested callback calls to the nearest named owner", () => {
      const src = `function helper(x: number) { return x; }
function outer(xs: number[]) { return xs.map((x) => xs.map((y) => helper(y))); }
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromOuter = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromOuter).toHaveLength(1);
      expect(fromOuter[0]?.caller_name).toBe("outer");
    });

    it("keeps a named function inside a callback as the caller", () => {
      const src = `function helper(x: number) { return x; }
function outer(xs: number[]) {
  return xs.map((x) => { function inner() { return helper(x); } return inner(); });
}
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const byCallee = Object.fromEntries(
        d.calls.map((c) => [c.callee_name, c]),
      );
      expect(byCallee.helper?.caller_name).toBe("inner");
      expect(byCallee.inner?.caller_name).toBe("outer");
    });

    it("attributes callback calls inside a named arrow to the arrow", () => {
      const src = `function helper(x: number) { return x; }
const run = (xs: number[]) => xs.map((x) => helper(x));
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromRun = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromRun).toHaveLength(1);
      expect(fromRun[0]?.caller_name).toBe("run");
    });

    it("attributes callback calls in a method to the method", () => {
      const src = `function helper(x: number) { return x; }
class Svc {
  run(xs: number[]) { return xs.map((x) => helper(x)); }
}
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromRun = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromRun).toHaveLength(1);
      expect(fromRun[0]?.caller_name).toBe("run");
      expect(fromRun[0]?.caller_scope).toMatch(/^Svc\.run\.\$anon_\d+$/);
    });

    it("attributes module-level callback calls to <module>", () => {
      const src = `function helper(x: number) { return x; }
function describeLike(f: (x: number) => number) { return f(1); }
describeLike((x) => helper(x));
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromModule = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromModule).toHaveLength(1);
      expect(fromModule[0]?.caller_name).toBe("<module>");
    });

    it("attributes callback calls in an unnamed default export to <module>", () => {
      const src = `function helper(x: number) { return x; }
export default (xs: number[]) => xs.map((x) => helper(x));
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromModule = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromModule).toHaveLength(1);
      expect(fromModule[0]?.caller_name).toBe("<module>");
    });

    it("attributes calls in a function only a call receives at module scope to <module>", () => {
      const src = `declare function wrap(f: unknown): unknown;
function helper() { return 1; }
export const Card = wrap(function Card() { return helper(); });
`;
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      const fromModule = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromModule).toHaveLength(1);
      expect(fromModule[0]?.caller_name).toBe("<module>");
      expect(fromModule[0]?.caller_scope).toMatch(/^\$anon_\d+$/);
    });

    it("attributes a named callback with no symbol to the enclosing named owner", () => {
      const src = `declare function useEffect(f: unknown): void;
function helper() { return 1; }
export function Comp() { useEffect(function syncTitle() { helper(); }); }
`;
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      const fromComp = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromComp).toHaveLength(1);
      expect(fromComp[0]?.caller_name).toBe("Comp");
    });

    it("records calls in a named IIFE at module scope", () => {
      const src = `function helper() { return 1; }
(function runOnce() { helper(); })();
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromModule = d.calls.filter((c) => c.callee_name === "helper");
      expect(fromModule).toHaveLength(1);
      expect(fromModule[0]?.caller_name).toBe("<module>");
    });

    it("attributes class-body calls to the class", () => {
      const src = `declare function compute(): unknown;
declare function mixin(x: unknown): unknown;
declare function dec(...args: unknown[]): unknown;
class Base {}
@dec()
export class C extends mixin(Base) {
  field = compute();
  static { compute(); }
  @dec()
  method() { return compute(); }
}
`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const byCallee = Object.fromEntries(
        d.calls.map((c) => [c.callee_name, c.caller_name]),
      );
      expect(byCallee.mixin).toBe("C");
      const decs = d.calls
        .filter((c) => c.callee_name === "dec")
        .map((c) => c.caller_name)
        .sort();
      expect(decs).toEqual(["C", "method"]);
      const computes = d.calls.filter((c) => c.callee_name === "compute");
      expect(computes.map((c) => c.caller_name).sort()).toEqual([
        "C",
        "C",
        "method",
      ]);
    });

    it("tracks calls from class methods with qualified scope", () => {
      const src = `class Svc {\n  run() { this.validate(); fetch(); }\n}\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const fromRun = d.calls.filter((c) => c.caller_name === "run");
      expect(fromRun.length).toBe(2);
      expect(fromRun.map((c) => c.callee_name)).toContain("fetch");
      expect(fromRun.map((c) => c.callee_name)).toContain("this.validate");
      expect(fromRun[0].caller_scope).toBe("Svc.run");
    });

    it("distinguishes same-named methods across classes", () => {
      const src = `class A { run() { foo(); } }\nclass B { run() { bar(); } }\n`;
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(d.calls).toHaveLength(2);
      const scopes = d.calls.map((c) => c.caller_scope);
      expect(scopes).toContain("A.run");
      expect(scopes).toContain("B.run");
    });

    it("records call-shape metadata", () => {
      const src = [
        "function f() {",
        "  foo(1, 2);",
        "  obj.bar();",
        "  obj?.baz();",
        "  qux?.();",
        "  new Date();",
        "  new Map();",
        "  spread(...args);",
        "}",
      ].join("\n");
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const byCallee = Object.fromEntries(
        d.calls.map((c) => [c.callee_name, c]),
      );

      expect(byCallee.foo).toMatchObject({
        args_count: 2,
        is_method_call: 0,
        is_constructor_call: 0,
        is_optional_chain: 0,
      });
      expect(byCallee["obj.bar"]).toMatchObject({
        args_count: 0,
        is_method_call: 1,
        is_constructor_call: 0,
        is_optional_chain: 0,
      });
      expect(byCallee["obj.baz"]).toMatchObject({
        is_method_call: 1,
        is_optional_chain: 1,
      });
      expect(byCallee.qux).toMatchObject({
        is_optional_chain: 1,
      });
      expect(byCallee.Date).toMatchObject({
        is_constructor_call: 1,
        is_method_call: 0,
      });
      expect(byCallee.Map).toMatchObject({ is_constructor_call: 1 });
      expect(byCallee.spread).toMatchObject({ args_count: null });
      expect(d.calls.filter((c) => c.callee_name === "Date")).toHaveLength(1);
      expect(d.calls.filter((c) => c.callee_name === "Map")).toHaveLength(1);
    });

    it("separates an optional member access from an optional call", () => {
      const src = [
        "function f() {",
        "  obj.member?.();",
        "  obj?.call();",
        "  obj?.both?.();",
        "  obj.plain();",
        "}",
      ].join("\n");
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const byCallee = Object.fromEntries(
        d.calls.map((c) => [c.callee_name, c]),
      );

      expect(byCallee["obj.member"]).toMatchObject({
        is_optional_chain: 1,
        is_optional_member: 0,
      });
      expect(byCallee["obj.call"]).toMatchObject({
        is_optional_chain: 1,
        is_optional_member: 1,
      });
      expect(byCallee["obj.both"]).toMatchObject({
        is_optional_chain: 1,
        is_optional_member: 1,
      });
      expect(byCallee["obj.plain"]).toMatchObject({
        is_optional_chain: 0,
        is_optional_member: 0,
      });
    });

    it("marks every optional member reference occurrence, not just calls", () => {
      const src = [
        "function f() {",
        "  L.fn?.();",
        "  L?.fn();",
        "  return L?.fn();",
        "}",
        "const g = L?.fn;",
      ].join("\n");
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const members = d.references.filter(
        (r) => r.kind === "member" && r.name === "fn",
      );

      expect(members.map((r) => r.line_start)).toEqual([2, 3, 4, 6]);
      expect(members.map((r) => r.is_optional_member)).toEqual([0, 1, 1, 1]);
    });
  });

  describe("component detection heuristic", () => {
    it("detects components that return JSX", () => {
      const src = `export function Card() { return <div>card</div>; }\n`;
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      expect(d.components.some((c) => c.name === "Card")).toBe(true);
    });

    it("detects arrow components that return JSX", () => {
      const src = `export const Card = () => <div>card</div>;\n`;
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      expect(d.components.some((c) => c.name === "Card")).toBe(true);
    });

    it("detects components that use hooks", () => {
      const src = `export function Timer() { useEffect(() => {}); return null; }\n`;
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      expect(d.components.some((c) => c.name === "Timer")).toBe(true);
    });

    it("rejects PascalCase functions without JSX or hooks", () => {
      const src = [
        `export function FormatCurrency(n: number): string { return "$"+n; }`,
        `export function ValidateEmail(e: string): boolean { return e.includes("@"); }`,
      ].join("\n");
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      expect(d.components).toHaveLength(0);
    });

    it("rejects PascalCase functions that return null without hooks", () => {
      const src = `export function EmptyPlaceholder() { return null; }\n`;
      const d = extractFileData("/proj/x.tsx", src, "x.tsx");
      expect(d.components.some((c) => c.name === "EmptyPlaceholder")).toBe(
        false,
      );
    });
  });

  describe("#276 export flags", () => {
    function flags(src: string) {
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      return d.symbols
        .filter((symbol) => symbol.name !== "x")
        .map((symbol) => [
          symbol.name,
          symbol.kind,
          symbol.is_exported,
          symbol.is_default_export,
        ]);
    }

    it("marks each destructured export binding at module scope", () => {
      expect(flags("export const { a, b } = obj;\n")).toEqual([
        ["a", "const", 1, 0],
        ["b", "const", 1, 0],
      ]);
    });

    it("leaves a private destructured binding private", () => {
      expect(flags("const { a, b } = obj;\n")).toEqual([
        ["a", "const", 0, 0],
        ["b", "const", 0, 0],
      ]);
    });

    it("marks a destructured export inside an ambient module", () => {
      expect(
        flags('declare module "m" {\n  export const { a } = obj;\n}\n'),
      ).toEqual([
        ["m", "namespace", 0, 0],
        ["a", "const", 1, 0],
      ]);
    });

    it("drops implicit exports when an ambient body has a named default", () => {
      expect(
        flags(
          'declare module "m" {\n  export default class Foo {}\n  const other: number;\n}\n',
        ),
      ).toEqual([
        ["m", "namespace", 0, 0],
        ["Foo", "class", 1, 1],
        ["other", "const", 0, 0],
      ]);
    });

    it("keeps implicit exports when the ambient body has none", () => {
      expect(
        flags('declare module "m" {\n  const other: number;\n}\n'),
      ).toEqual([
        ["m", "namespace", 0, 0],
        ["other", "const", 1, 0],
      ]);
    });
  });

  describe("re-export statement_line_start", () => {
    it("records the statement line for every name in a wrapped re-export", () => {
      const src = ["export {", "  a,", "  b,", '} from "banned";', ""].join(
        "\n",
      );
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      expect(
        d.exports.map((e) => ({
          name: e.name,
          line_start: e.line_start,
          statement_line_start: e.statement_line_start,
        })),
      ).toEqual([
        { name: "a", line_start: 2, statement_line_start: 1 },
        { name: "b", line_start: 3, statement_line_start: 1 },
      ]);
    });

    it("keeps the statement line equal to the name line for a one-line re-export", () => {
      const d = extractFileData(
        "/proj/x.ts",
        'export { default } from "banned";\n',
        "x.ts",
      );
      expect(
        d.exports.map((e) => [e.line_start, e.statement_line_start]),
      ).toEqual([[1, 1]]);
    });

    it("leaves statement_line_start null for local exports", () => {
      const d = extractFileData("/proj/x.ts", "export const a = 1;\n", "x.ts");
      const row = d.exports.find((e) => e.name === "a");
      expect(row?.statement_line_start).toBeNull();
    });
  });

  describe("function_params.owner_kind", () => {
    it("records distinct owner kinds for functions, methods, arrows, and constructors", () => {
      const src = [
        "export function greet(name: string): string { return name; }",
        "export class Svc {",
        "  constructor(host: string) { this.host = host; }",
        "  run(id: string): void {}",
        "  set label(value: string) { this._label = value; }",
        "}",
        "export const add = (a: number, b: number): number => a + b;",
        "export const bind = function (x: number): number { return x; }",
      ].join("\n");
      const d = extractFileData("/proj/x.ts", src, "x.ts");
      const byOwner = (owner: string, kind: string) =>
        d.functionParams.find(
          (p) =>
            p.owner_name === owner &&
            p.name !== undefined &&
            p.owner_kind === kind,
        );

      expect(byOwner("greet", "function")?.name).toBe("name");
      expect(byOwner("Svc", "constructor")?.name).toBe("host");
      expect(byOwner("run", "method")?.name).toBe("id");
      expect(byOwner("label", "setter")?.name).toBe("value");
      expect(byOwner("add", "arrow")?.name).toBe("a");
      expect(byOwner("bind", "function")?.name).toBe("x");
    });
  });

  describe("positions of names", () => {
    it("point into a quoted key", () => {
      const src = "class A { 'quoted'() {} }";
      const { symbols } = extractFileData("/proj/x.ts", src, "x.ts");
      const { name_column_start, name_column_end } = symbols.find(
        ({ name }) => name === "quoted",
      )!;
      expect(src.slice(name_column_start, name_column_end)).toBe("quoted");
    });

    it("end each declarator with itself, not with the statement", () => {
      const { symbols } = extractFileData(
        "/proj/x.ts",
        "const a = 1,\n  b = {\n  };",
        "x.ts",
      );
      expect(symbols.map((s) => [s.name, s.line_start, s.line_end])).toEqual([
        ["a", 1, 1],
        ["b", 2, 3],
      ]);
    });
  });

  describe("default exports in other forms", () => {
    it("marks a symbol that is exported by its name", () => {
      const { symbols } = extractFileData(
        "/proj/x.ts",
        "function run() {}\nexport default run;",
        "x.ts",
      );
      expect(symbols[0]).toMatchObject({
        is_exported: 1,
        is_default_export: 1,
      });
    });

    it("treats `export = name` as a default export", () => {
      const { symbols } = extractFileData(
        "/proj/x.ts",
        "function run() {}\nexport = run;",
        "x.ts",
      );
      expect(symbols[0]?.is_default_export).toBe(1);
    });

    it("knows that a name passed on is the default of the other file", () => {
      const { exports } = extractFileData(
        "/proj/x.ts",
        'import run from "./run";\nexport { run };',
        "x.ts",
      );
      expect(exports[0]?.re_export_imported_name).toBe("default");
    });
  });

  it("gives `this` in a plain function inside a method no class", () => {
    const { calls } = extractFileData(
      "/proj/x.ts",
      "class A { m() { this.a(); (function () { this.b(); })(); } }",
      "x.ts",
    );
    expect(
      calls
        .filter(({ callee_name }) => callee_name.startsWith("this."))
        .map(({ callee_name, this_class }) => [
          callee_name,
          this_class !== undefined,
        ]),
    ).toEqual([
      ["this.a", true],
      ["this.b", false],
    ]);
  });

  it("keeps a parameter of a method signature apart from a type of its name", () => {
    const { references } = extractFileData(
      "/proj/x.ts",
      "interface A { m(Out: number): Out }",
      "x.ts",
    );
    const type = references.find((r) => r.name === "Out" && r.kind === "type");
    expect(type?.unindexed_scope_local_id).toBeNull();
  });

  it("takes a shadowed `require` for the CommonJS loader, a known limit", () => {
    const { imports } = extractFileData(
      "/proj/x.js",
      'function load(require) { return require("./a"); }',
      "x.js",
    );
    expect(imports.map(({ source }) => source)).toEqual(["./a"]);
  });
});
