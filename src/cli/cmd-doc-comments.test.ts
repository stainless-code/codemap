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

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-doc-comments-")));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "a.ts"), SOURCE);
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
          "SELECT name, visibility, doc_comment LIKE '%@deprecated%' AS deprecated FROM symbols WHERE doc_comment IS NOT NULL ORDER BY line_start",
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
});
