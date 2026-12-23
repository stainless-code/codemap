import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

const SOURCE = [
  "/** @deprecated use B */",
  "export const A = 1",
  "export const B = 2",
  "",
  "/** @internal */",
  "export function f(value: string) { return value }",
  "export function g(value: string) { return value }",
  "",
  "/** @beta */",
  "// why it is here",
  "export default function h(",
  "  /** @alpha */ own: string,",
  "  other: string",
  ") {}",
  "",
  "class Store {",
  "  constructor(",
  "    /** @private */",
  "    public readonly key: string,",
  "    size: number",
  "  ) {}",
  "}",
  "",
  "/** @public */",
  "@register({ name: 'x' })",
  "export class Widget {}",
  "export class Plain {}",
  "",
  "/** @public */",
  "export function pick(value: string): string",
  "export function pick(value: number): number",
  "export function pick(value: any) { return value }",
].join("\n");

const BLOCKS = [
  "{",
  "  /** @internal */",
  "  function dup(value: string): void",
  "  function dup(value: any) {}",
  "}",
  "{",
  "  function dup() {}",
  "}",
  "function part(value: string): void",
  "/** @internal */",
  "function part(value: number): void",
  "function part(value: any) {}",
].join("\n");

const METHODS = [
  "export class Runner {",
  "  /** @beta */",
  "  run(value: string): void;",
  "  run(value: number): void;",
  "  run(value: any) {}",
  "  stop() {}",
  "  part(value: string): void;",
  "  /** @beta */",
  "  part(value: number): void;",
  "  part(value: any) {}",
  "}",
].join("\n");

const DECORATED = [
  "export class Service {",
  "  constructor(",
  "    /** @internal */ @Inject(forwardRef(() => Service)) private a: Service,",
  "    @Inject() b: Service",
  "  ) {}",
  "  run(/** @internal */ @Inject(forwardRef(() => Service)) c = make()) {}",
  "}",
].join("\n");

const tagged = (file: string) =>
  JSON.parse(
    codemap(
      "query",
      "--json",
      `SELECT name, line_start, visibility FROM symbols WHERE file_path = '${file}' AND visibility IS NOT NULL ORDER BY line_start`,
    ),
  );

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-doc-comments-")));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "a.ts"), SOURCE);
  writeFileSync(join(root, "blocks.ts"), BLOCKS);
  writeFileSync(join(root, "methods.ts"), METHODS);
  writeFileSync(join(root, "decorated.ts"), DECORATED);
  codemap("--full");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a doc comment belongs to the declaration right after it", () => {
  it("without semicolons, and not to what follows or to parameters", () => {
    expect(
      JSON.parse(
        codemap(
          "query",
          "--json",
          "SELECT name, visibility, doc_comment LIKE '%@deprecated%' AS deprecated FROM symbols WHERE doc_comment IS NOT NULL AND file_path = 'a.ts' ORDER BY line_start",
        ),
      ),
    ).toEqual([
      { name: "A", visibility: null, deprecated: 1 },
      { name: "f", visibility: "internal", deprecated: 0 },
      { name: "h", visibility: "beta", deprecated: 0 },
      { name: "own", visibility: "alpha", deprecated: 0 },
      { name: "key", visibility: "private", deprecated: 0 },
      { name: "Widget", visibility: "public", deprecated: 0 },
      { name: "pick", visibility: "public", deprecated: 0 },
    ]);
  });

  it("gives an overload comment to its own function only", () => {
    expect(tagged("blocks.ts")).toEqual([
      { name: "dup", line_start: 4, visibility: "internal" },
    ]);
  });

  it("gives the implementation of an overloaded method the first comment", () => {
    expect(tagged("methods.ts")).toEqual([
      { name: "run", line_start: 3, visibility: "beta" },
      { name: "run", line_start: 5, visibility: "beta" },
      { name: "part", line_start: 9, visibility: "beta" },
    ]);
  });

  it("keeps a parameter comment above a decorator with nested brackets", () => {
    expect(tagged("decorated.ts")).toEqual([
      { name: "a", line_start: 3, visibility: "internal" },
      { name: "c", line_start: 6, visibility: "internal" },
    ]);
  });
});
