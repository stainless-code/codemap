import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { extractCssData } from "../css-parser";
import { extractFileData } from "../parser";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const fixtureRoot = join(repoRoot, "fixtures/minimal");
const sourceExtensions = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".css",
]);
const baseline = JSON.parse(
  readFileSync(
    new URL("./fixtures/type-visitor-boundary-baseline.json", import.meta.url),
    "utf8",
  ),
) as Record<string, unknown>;

const edgeSources: Record<string, string> = {
  "__edge__/literal-unions.ts": `export function mixedString(): "ok" | false { return "ok"; }
export function mixedNumber(): 0 | -1 { return 0; }
export function escaped(): "a\\\"b" { return "a\\\"b"; }
`,
  "__edge__/jsx-namespaced.tsx": `export const Svg = () => <svg xml:lang="en" />;
`,
  "__edge__/nested-scopes.ts": `interface Shape { draw(): void; }
export class Canvas implements Shape {
  @logged
  draw() {
    [1].map((value) => {
      try { if (value) throw new Error(); } catch (error) { console.log(error); }
      for (const item of [value]) console.log(item);
    });
  }
}
function logged(_target: unknown, _key: string, _descriptor: PropertyDescriptor) {}
`,
  "__edge__/decorators.ts": `function mark(_value: unknown, _context: ClassMethodDecoratorContext) {}
@mark
export class Decorated {
  @mark
  method() { return 1; }
}
`,
  "__edge__/class-arrow-complexity.ts": `export class ArrowHolder { handler = (n: number) => { if (n > 0) return n; return 0; }; }
`,
  "__edge__/numeric-type-key.ts": `export type NumericKeys = { 1: string; "named": number; };\n`,
  "__edge__/rest-parameters.ts": `export interface RestParamShapes {
  call(...args: string[]): void;
  after(value: boolean, ...rest: number[]): void;
  (...args: string[]): void;
  new (...values: number[]): object;
  f: (...xs: number[]) => void;
}
`,
  "__edge__/percentage.css": `:root { --width: 50%; }
`,
};

function fixtureSources(dir: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [path, source] of fixtureSources(fullPath))
        result.set(path, source);
    } else if (
      entry.isFile() &&
      sourceExtensions.has(extname(entry.name).toLowerCase())
    ) {
      result.set(
        relative(fixtureRoot, fullPath).replaceAll("\\", "/"),
        readFileSync(fullPath, "utf8"),
      );
    }
  }
  return result;
}

function extractCorpus(): Record<string, unknown> {
  const sources = fixtureSources(fixtureRoot);
  for (const [path, source] of Object.entries(edgeSources))
    sources.set(path, source);
  const result: Record<string, unknown> = {};
  for (const [path, source] of [...sources].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const absolutePath = `/proj/${path}`;
    result[path] =
      extname(path).toLowerCase() === ".css"
        ? extractCssData(absolutePath, source, path)
        : extractFileData(absolutePath, source, path);
  }
  return result;
}

describe("typed visitor boundary extraction compatibility", () => {
  it("matches every base extractor table for fixtures and edge cases", () => {
    // For intentional extraction changes, temporarily write actual as JSON (two-space indent)
    // to the baseline above, then rerun this test and review every changed field.
    const actual = extractCorpus();
    expect(Object.keys(actual).sort()).toEqual(Object.keys(baseline).sort());
    expect(actual).toEqual(baseline);
  });
});
