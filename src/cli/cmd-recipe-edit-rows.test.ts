import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseSync } from "oxc-parser";

import { createMcpServer } from "../application/mcp-server";
import { resolveCodemapConfig } from "../config";
import { initCodemap } from "../runtime";
import { fixtureGitEnv } from "../test-helpers/git-env";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
let bunBin: string;
const roots: string[] = [];

installCodemapTestTeardown();

beforeAll(() => {
  const found = Bun.which("bun");
  if (!found) throw new Error("cmd-recipe-edit-rows.test: needs bun.");
  bunBin = found;
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `codemap-${name}-`));
  roots.push(root);
  return root;
}

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

async function runCli(
  root: string,
  args: string[],
  stdin?: string,
): Promise<{ exitCode: number; out: string; err: string }> {
  const proc = Bun.spawn(
    [bunBin, indexTs, "--root", root, "--state-dir", ".codemap", ...args],
    {
      cwd: repoRoot,
      env: fixtureGitEnv(),
      stdin: stdin === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (stdin !== undefined) {
    proc.stdin?.write(stdin);
    proc.stdin?.end();
  }
  const exitCode = await proc.exited;
  return {
    exitCode,
    out: await new Response(proc.stdout).text(),
    err: await new Response(proc.stderr).text(),
  };
}

function parseJson<T = any>(result: {
  out: string;
  err: string;
  exitCode: number;
}): T {
  try {
    return JSON.parse(result.out) as T;
  } catch {
    throw new Error(
      `expected JSON (rc ${result.exitCode}): ${result.out}\n${result.err}`,
    );
  }
}

function assertParses(rel: string, source: string): void {
  const ext = rel.endsWith(".tsx") ? "tsx" : "ts";
  const parsed = parseSync(`/${rel}`, source, { lang: ext });
  expect(parsed.errors).toEqual([]);
}

async function recipeRows(
  root: string,
  recipe: string,
  params: string,
): Promise<Array<Record<string, any>>> {
  const result = await runCli(root, [
    "query",
    "--json",
    "--recipe",
    recipe,
    "--params",
    params,
  ]);
  expect(result.exitCode).toBe(0);
  return parseJson(result);
}

describe("recipe edit rows match source text", () => {
  it("add-jsdoc-deprecated emits exact declaration lines for all function forms", async () => {
    const root = project("jsdoc-rows");
    const source = [
      "export function exportedOk() { return 1; }",
      "function notExported() { return 2; }",
      "async function laterAsync() { return 3; }",
      "export { laterAsync };",
      "export async function exportedAsync() { return 4; }",
      "export default function defaultFn() { return 5; }",
      "const arrow = () => 6;",
      "export const exprFn = function innerExpr() { return 7; };",
      "",
    ].join("\n");
    write(root, "mod.ts", source);
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    const lines = source.split("\n");
    for (const [name, lineIndex] of [
      ["exportedOk", 1],
      ["notExported", 2],
      ["laterAsync", 3],
      ["exportedAsync", 5],
      ["defaultFn", 6],
    ] as const) {
      const rows = await recipeRows(
        root,
        "add-jsdoc-deprecated",
        `name=${name},replacement=${name}Next`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.line_start).toBe(lineIndex);
      expect(rows[0]?.before_pattern).toBe(lines[lineIndex - 1]);
      expect(rows[0]?.after_pattern).toContain("@deprecated Use");
      expect(rows[0]?.after_pattern).toContain(name);

      const dry = await runCli(root, [
        "apply",
        "add-jsdoc-deprecated",
        "--params",
        `name=${name},replacement=${name}Next`,
        "--dry-run",
        "--force",
        "--json",
      ]);
      expect(dry.exitCode).toBe(0);
      const payload = parseJson<{
        conflicts: unknown[];
        summary: { rows: number };
      }>(dry);
      expect(payload.conflicts).toEqual([]);
      expect(payload.summary.rows).toBe(1);
    }

    for (const name of ["arrow", "exprFn"]) {
      const rows = await recipeRows(
        root,
        "add-jsdoc-deprecated",
        `name=${name},replacement=x`,
      );
      expect(rows).toEqual([]);
    }

    const apply = await runCli(root, [
      "apply",
      "add-jsdoc-deprecated",
      "--params",
      "name=laterAsync,replacement=nextAsync",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(apply.exitCode).toBe(0);
    const applied = parseJson<{ applied: boolean; conflicts: unknown[] }>(
      apply,
    );
    expect(applied.conflicts).toEqual([]);
    expect(applied.applied).toBe(true);
    const updated = read(root, "mod.ts");
    expect(updated).toContain(
      "/** @deprecated Use nextAsync */\nasync function laterAsync()",
    );
    assertParses("mod.ts", updated);
  }, 120_000);

  it("stale-imports rows match quotes, spacing, import type, and default + named", async () => {
    const root = project("stale-rows");
    write(
      root,
      "src/lib.ts",
      [
        "export const used = 1;",
        "export const unused = 2;",
        "export const dropA = 3;",
        "export const dropB = 4;",
        "",
      ].join("\n"),
    );
    write(
      root,
      "src/types.ts",
      "export interface UsedType { a: string }\nexport interface UnusedType { b: string }\n",
    );
    write(
      root,
      "src/default-lib.ts",
      "export default function def() { return 1; }\nexport const keepNamed = 2;\nexport const dropNamed = 3;\n",
    );
    write(
      root,
      "src/quotes.ts",
      'import { used, unused } from "./lib";\nexport const q = used;\n',
    );
    write(
      root,
      "src/single-quote.ts",
      "import {used,unused} from './lib';\nexport const s = used;\n",
    );
    write(
      root,
      "src/type-import.ts",
      'import type { UsedType, UnusedType } from "./types";\nexport const t: UsedType = { a: "x" };\n',
    );
    write(
      root,
      "src/default-unused-named.ts",
      'import def, { keepNamed } from "./default-lib";\nexport const d = keepNamed;\n',
    );
    write(
      root,
      "src/default-used-named-unused.ts",
      'import def, { dropNamed } from "./default-lib";\nexport const u = def;\n',
    );
    write(
      root,
      "src/all-unused.ts",
      'import { dropA, dropB } from "./lib";\nexport const all = 1;\n',
    );
    write(
      root,
      "src/multi-line.ts",
      'import {\n  used,\n  unused\n} from "./lib";\nexport const ml = used;\n',
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    const rows = await recipeRows(
      root,
      "stale-imports",
      "in_file=src/,include_type_only=1",
    );
    const byFile = new Map<string, Array<Record<string, any>>>();
    for (const row of rows) {
      const list = byFile.get(row.file_path) ?? [];
      list.push(row);
      byFile.set(row.file_path, list);
      const line = read(root, row.file_path).split("\n")[row.line_start - 1];
      expect(line).toContain(row.before_pattern);
      expect(row.before_pattern).not.toBe("");
    }

    expect(byFile.get("src/quotes.ts")?.[0]?.after_pattern).toBe(
      'import { used } from "./lib";',
    );
    expect(byFile.get("src/single-quote.ts")?.[0]?.after_pattern).toBe(
      "import {used} from './lib';",
    );
    expect(byFile.get("src/type-import.ts")?.[0]?.after_pattern).toBe(
      'import type { UsedType } from "./types";',
    );
    expect(byFile.get("src/default-unused-named.ts")?.[0]?.after_pattern).toBe(
      'import { keepNamed } from "./default-lib";',
    );
    expect(
      byFile.get("src/default-used-named-unused.ts")?.[0]?.after_pattern,
    ).toBe('import def from "./default-lib";');
    expect(
      byFile.get("src/all-unused.ts")?.map((r) => r.after_pattern),
    ).toEqual([""]);
    expect(byFile.get("src/multi-line.ts")).toBeUndefined();

    const dry = await runCli(root, [
      "apply",
      "stale-imports",
      "--params",
      "include_type_only=1",
      "--dry-run",
      "--force",
      "--json",
    ]);
    expect(dry.exitCode).toBe(0);
    const payload = parseJson<{
      conflicts: unknown[];
      summary: { rows: number };
    }>(dry);
    expect(payload.conflicts).toEqual([]);
    expect(payload.summary.rows).toBe(rows.length);

    const applied = await runCli(root, [
      "apply",
      "stale-imports",
      "--params",
      "include_type_only=1",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(applied.exitCode).toBe(0);
    expect(
      parseJson<{ conflicts: unknown[]; applied: boolean }>(applied).conflicts,
    ).toEqual([]);
    expect(read(root, "src/quotes.ts")).toContain(
      'import { used } from "./lib";',
    );
    expect(read(root, "src/single-quote.ts")).toContain(
      "import {used} from './lib';",
    );
    expect(read(root, "src/type-import.ts")).toContain(
      'import type { UsedType } from "./types";',
    );
    expect(read(root, "src/default-unused-named.ts")).toContain(
      'import { keepNamed } from "./default-lib";',
    );
    expect(read(root, "src/default-used-named-unused.ts")).toContain(
      'import def from "./default-lib";',
    );
    expect(read(root, "src/all-unused.ts")).not.toContain("./lib");
    expect(read(root, "src/multi-line.ts")).toContain('} from "./lib";');
    for (const rel of [
      "src/quotes.ts",
      "src/single-quote.ts",
      "src/type-import.ts",
      "src/default-unused-named.ts",
      "src/default-used-named-unused.ts",
      "src/all-unused.ts",
      "src/multi-line.ts",
    ]) {
      assertParses(rel, read(root, rel));
    }
  }, 120_000);

  it("MCP query_recipe and apply_rows see the same exact source rows", async () => {
    const root = project("mcp-rows");
    write(
      root,
      "src/lib.ts",
      "export const used = 1;\nexport const unused = 2;\n",
    );
    write(
      root,
      "src/mod.ts",
      'import { used, unused } from "./lib";\nexport const x = used;\n',
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    initCodemap(resolveCodemapConfig(root, { autoIndex: false }));
    const server = createMcpServer({ version: "0.0.0-test", root });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const recipeResult = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "stale-imports" },
      });
      const content = (recipeResult as { content: Array<{ text: string }> })
        .content[0]!.text;
      const rows = JSON.parse(content) as Array<Record<string, any>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        file_path: "src/mod.ts",
        line_start: 1,
        before_pattern: 'import { used, unused } from "./lib";',
        after_pattern: 'import { used } from "./lib";',
      });

      const applyResult = await client.callTool({
        name: "apply_rows",
        arguments: { rows, dry_run: true },
      });
      const applied = JSON.parse(
        (applyResult as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(applied).toMatchObject({
        mode: "dry-run",
        conflicts: [],
        summary: { rows: 1 },
      });
    } finally {
      await server.close();
    }
  }, 120_000);

  it("drops rows when the source changed or vanished, and apply reports a changed file", async () => {
    const root = project("edit-rows-stale");
    write(
      root,
      "src/lib.ts",
      "export const used = 1;\nexport const unused = 2;\n",
    );
    write(
      root,
      "src/mod.ts",
      'import { used, unused } from "./lib";\nexport const x = used;\n',
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    const before = await recipeRows(
      root,
      "stale-imports",
      "in_file=src/mod.ts",
    );
    expect(before).toHaveLength(1);

    write(
      root,
      "src/mod.ts",
      'import { used, unused } from "./lib"; // edited\nexport const x = used;\n',
    );
    const changed = await runCli(root, [
      "query",
      "--no-auto-index",
      "--json",
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/mod.ts",
    ]);
    expect(changed.exitCode).toBe(0);
    expect(parseJson(changed)).toEqual([]);

    write(root, ".codemap/config.json", JSON.stringify({ autoIndex: false }));
    const apply = await runCli(root, [
      "apply",
      "stale-imports",
      "--params",
      "in_file=src/mod.ts",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(apply.exitCode).toBe(1);
    const payload = parseJson<{ conflicts: Array<{ reason: string }> }>(apply);
    expect(payload.conflicts).toEqual([
      expect.objectContaining({
        reason: "file content changed since rows were computed",
      }),
    ]);

    rmSync(join(root, "src", "mod.ts"));
    const missing = await runCli(root, [
      "query",
      "--no-auto-index",
      "--json",
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/mod.ts",
    ]);
    expect(missing.exitCode).toBe(0);
    expect(parseJson(missing)).toEqual([]);
  }, 120_000);
});
