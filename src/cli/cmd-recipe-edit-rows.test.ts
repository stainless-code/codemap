import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseSync } from "oxc-parser";

import { handleRequest } from "../application/http-server";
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

function git(root: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: fixtureGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout.toString().trim();
}

function initRepo(root: string): void {
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "T"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "init.defaultBranch", "main"]);
}

function commitAll(root: string, message: string): string {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function writeStateConfig(root: string, config: Record<string, unknown>): void {
  const stateDir = join(root, ".codemap");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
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
    expect(
      byFile
        .get("src/multi-line.ts")
        ?.map((r) => [r.line_start, r.before_pattern, r.after_pattern]),
    ).toEqual([[3, "  unused", ""]]);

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
    expect(read(root, "src/multi-line.ts")).toBe(
      'import {\n  used,\n\n} from "./lib";\nexport const ml = used;\n',
    );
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

  it("stale-imports removes every unused name in one row and keeps unsafe lines", async () => {
    const root = project("stale-edges");
    write(
      root,
      "src/lib.ts",
      [
        "export default function def() { return 0; }",
        "export const used = 1;",
        "export const keep = 2;",
        "export const unused = 3;",
        "export const a = 4;",
        "export const b = 5;",
        "export const café = 6;",
        "export interface UsedType { value: string }",
        "export interface UnusedType { value: string }",
        "",
      ].join("\n"),
    );
    write(
      root,
      "src/multi.ts",
      'import { used, a, b } from "./lib";\nexport const multi = used;\n',
    );
    write(
      root,
      "src/type-braces.ts",
      'import { type UnusedType, used } from "./lib";\nexport const typed = String(used);\n',
    );
    write(
      root,
      "src/default-multi.ts",
      'import def, { keep, a, b } from "./lib";\nexport const dm = def() + keep;\n',
    );
    write(
      root,
      "src/alias.ts",
      'import { used as localUsed, a as localA, b as localB } from "./lib";\nexport const aliased = localUsed;\n',
    );
    write(
      root,
      "src/type-multi.ts",
      'import type { UsedType, UnusedType } from "./lib";\nexport const typedMulti: UsedType = { value: "x" };\n',
    );
    write(
      root,
      "src/crlf.ts",
      'import { used, unused } from "./lib";\r\nexport const crlf = used;\r\n',
    );
    write(
      root,
      "src/unicode.ts",
      'import { café, unused } from "./lib";\nexport const unicodeValue = café;\n',
    );
    const sameLine =
      'import { used, unused } from "./lib"; init();\nfunction init() {}\n';
    const twoImports =
      'import { used, unused } from "./lib"; import { keep, unused as unused2 } from "./lib";\nexport const two = used + keep;\n';
    const commentLine = 'import { unused } from "./lib"; // keep comment\n';
    const sideImport =
      'import { unused } from "./lib"; init();\nfunction init() {}\n';
    write(root, "src/same-line.ts", sameLine);
    write(root, "src/two-imports.ts", twoImports);
    write(root, "src/comment.ts", commentLine);
    write(root, "src/side-import.ts", sideImport);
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
    }
    expect(byFile.get("src/multi.ts")?.[0]?.after_pattern).toBe(
      'import { used } from "./lib";',
    );
    expect(byFile.get("src/type-braces.ts")?.[0]?.after_pattern).toBe(
      'import { used } from "./lib";',
    );
    expect(byFile.get("src/default-multi.ts")?.[0]?.after_pattern).toBe(
      'import def, { keep } from "./lib";',
    );
    expect(byFile.get("src/alias.ts")?.[0]?.after_pattern).toBe(
      'import { used as localUsed } from "./lib";',
    );
    expect(byFile.get("src/type-multi.ts")?.[0]?.after_pattern).toBe(
      'import type { UsedType } from "./lib";',
    );
    expect(byFile.get("src/crlf.ts")?.[0]?.after_pattern).toBe(
      'import { used } from "./lib";',
    );
    expect(byFile.get("src/unicode.ts")?.[0]?.after_pattern).toBe(
      'import { café } from "./lib";',
    );
    expect(byFile.get("src/same-line.ts")).toBeUndefined();
    expect(byFile.get("src/two-imports.ts")).toBeUndefined();
    expect(byFile.get("src/comment.ts")).toBeUndefined();
    expect(byFile.get("src/side-import.ts")).toBeUndefined();
    expect(byFile.get("src/two-imports.ts")?.length ?? 0).toBe(0);

    const applied = await runCli(root, [
      "apply",
      "stale-imports",
      "--params",
      "in_file=src/,include_type_only=1",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(applied.exitCode).toBe(0);
    expect(
      parseJson<{ conflicts: unknown[]; applied: boolean }>(applied).conflicts,
    ).toEqual([]);
    expect(read(root, "src/multi.ts")).toContain(
      'import { used } from "./lib";',
    );
    expect(read(root, "src/type-braces.ts")).toContain(
      'import { used } from "./lib";',
    );
    expect(read(root, "src/alias.ts")).toContain(
      'import { used as localUsed } from "./lib";',
    );
    expect(read(root, "src/type-multi.ts")).toContain(
      'import type { UsedType } from "./lib";',
    );
    expect(read(root, "src/default-multi.ts")).toContain(
      'import def, { keep } from "./lib";',
    );
    const crlf = read(root, "src/crlf.ts");
    expect(crlf).toContain('import { used } from "./lib";\r\n');
    expect(crlf.replaceAll("\r\n", "")).not.toContain("\n");
    expect(read(root, "src/unicode.ts")).toContain(
      'import { café } from "./lib";',
    );
    expect(read(root, "src/same-line.ts")).toBe(sameLine);
    expect(read(root, "src/two-imports.ts")).toBe(twoImports);
    expect(read(root, "src/comment.ts")).toBe(commentLine);
    expect(read(root, "src/side-import.ts")).toBe(sideImport);
    for (const rel of [
      "src/multi.ts",
      "src/type-braces.ts",
      "src/alias.ts",
      "src/type-multi.ts",
      "src/default-multi.ts",
      "src/crlf.ts",
      "src/unicode.ts",
      "src/same-line.ts",
      "src/two-imports.ts",
      "src/comment.ts",
      "src/side-import.ts",
    ]) {
      assertParses(rel, read(root, rel));
    }
  }, 120_000);

  it("add-jsdoc-deprecated handles generators, BOM, CRLF, tabs, and combined lines", async () => {
    const root = project("jsdoc-edges");
    const generators = [
      "function *genA() { return 1; }",
      "export async function * genB() { return 2; }",
      "export const x = 1; function hidden() {}",
      "",
    ].join("\n");
    write(root, "src/generators.ts", generators);
    write(root, "src/bom.ts", "\uFEFFexport function first() { return 1; }\n");
    const crlfSource =
      "export function crlfFn() { return 1; }\r\nexport const y = crlfFn;\r\n";
    write(root, "src/crlf.ts", crlfSource);
    write(
      root,
      "src/tabs.ts",
      "\texport function tabbed() { return 1; }\n\texport const tabbedValue = tabbed;\n",
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    for (const name of ["genA", "genB"]) {
      const rows = await recipeRows(
        root,
        "add-jsdoc-deprecated",
        `name=${name},replacement=next`,
      );
      expect(rows).toHaveLength(1);
      const applied = await runCli(root, [
        "apply",
        "add-jsdoc-deprecated",
        "--params",
        `name=${name},replacement=next`,
        "--force",
        "--yes",
        "--json",
      ]);
      expect(applied.exitCode).toBe(0);
    }
    expect(
      parseJson<{ conflicts: unknown[] }>(
        await runCli(root, [
          "apply",
          "add-jsdoc-deprecated",
          "--params",
          "name=hidden,replacement=next",
          "--force",
          "--yes",
          "--json",
        ]),
      ).conflicts,
    ).toEqual([]);
    expect(read(root, "src/generators.ts")).toContain(
      "/** @deprecated Use next */\nfunction *genA()",
    );
    expect(read(root, "src/generators.ts")).toContain(
      "/** @deprecated Use next */\nexport async function * genB()",
    );
    expect(read(root, "src/generators.ts")).toContain(
      "export const x = 1; function hidden() {}",
    );

    expect(
      (
        await runCli(root, [
          "apply",
          "add-jsdoc-deprecated",
          "--params",
          "name=first,replacement=next",
          "--force",
          "--yes",
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    const bom = read(root, "src/bom.ts");
    expect(bom.startsWith("\uFEFF/** @deprecated Use next */\n")).toBe(true);
    expect(bom).toContain("\nexport function first()");
    expect(bom.match(/\uFEFF/g)?.length).toBe(1);

    expect(
      (
        await runCli(root, [
          "apply",
          "add-jsdoc-deprecated",
          "--params",
          "name=crlfFn,replacement=next",
          "--force",
          "--yes",
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    const crlf = read(root, "src/crlf.ts");
    expect(crlf).toContain(
      "/** @deprecated Use next */\r\nexport function crlfFn()",
    );
    expect(crlf.replaceAll("\r\n", "")).not.toContain("\n");

    expect(
      (
        await runCli(root, [
          "apply",
          "add-jsdoc-deprecated",
          "--params",
          "name=tabbed,replacement=next",
          "--force",
          "--yes",
          "--json",
        ])
      ).exitCode,
    ).toBe(0);
    expect(read(root, "src/tabs.ts")).toContain(
      "\t/** @deprecated Use next */\n\texport function tabbed()",
    );

    for (const rel of [
      "src/generators.ts",
      "src/bom.ts",
      "src/crlf.ts",
      "src/tabs.ts",
    ]) {
      assertParses(rel, read(root, rel));
    }
  }, 120_000);

  it("query omits stale rows while apply reports missing and changed files", async () => {
    const root = project("edit-stale-apply");
    write(
      root,
      "src/lib.ts",
      "export const used = 1;\nexport const gone = 2;\nexport const changed = 3;\n",
    );
    write(
      root,
      "src/clean.ts",
      'import { used, unused } from "./lib";\nexport const clean = used;\n',
    );
    write(
      root,
      "src/gone.ts",
      'import { gone, unused } from "./lib";\nexport const goneValue = gone;\n',
    );
    write(
      root,
      "src/changed.ts",
      'import { changed, unused } from "./lib";\nexport const changedValue = changed;\n',
    );
    write(
      root,
      "src/jsdoc-target.ts",
      "export function targetFn() { return 1; }\n",
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    write(root, ".codemap/config.json", JSON.stringify({ autoIndex: false }));

    rmSync(join(root, "src", "gone.ts"));
    write(root, "src/changed.ts", `// moved\n${read(root, "src/changed.ts")}`);
    write(
      root,
      "src/jsdoc-target.ts",
      `// moved\n${read(root, "src/jsdoc-target.ts")}`,
    );

    const query = await runCli(root, [
      "query",
      "--no-auto-index",
      "--json",
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/",
    ]);
    expect(query.exitCode).toBe(0);
    expect(
      parseJson<Array<{ file_path: string }>>(query).map((r) => r.file_path),
    ).toEqual(["src/clean.ts"]);

    const apply = await runCli(root, [
      "apply",
      "stale-imports",
      "--params",
      "in_file=src/",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(apply.exitCode).toBe(1);
    const applyPayload = parseJson<{
      conflicts: Array<{ file_path: string; reason: string }>;
    }>(apply);
    expect(applyPayload.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file_path: "src/gone.ts",
          reason: "file missing",
        }),
        expect.objectContaining({
          file_path: "src/changed.ts",
          reason: "file content changed since rows were computed",
        }),
      ]),
    );
    expect(read(root, "src/clean.ts")).toContain("unused");

    const jsdocApply = await runCli(root, [
      "apply",
      "add-jsdoc-deprecated",
      "--params",
      "name=targetFn,replacement=next",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(jsdocApply.exitCode).toBe(1);
    expect(
      parseJson<{ conflicts: Array<{ reason: string }> }>(jsdocApply).conflicts,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: "file content changed since rows were computed",
        }),
      ]),
    );
    expect(read(root, "src/jsdoc-target.ts")).toContain(
      "// moved\nexport function targetFn",
    );
  }, 120_000);

  it("ad-hoc and overridden recipes never hydrate or read outside the project", async () => {
    const root = project("edit-security");
    const outside = project("edit-security-out");
    const secret = join(outside, "secret.ts");
    writeFileSync(
      secret,
      "export const TOP_SECRET_VALUE = 'DO_NOT_READ_ME';\n",
      "utf8",
    );
    write(root, ".env", "ENV_SECRET=DO_NOT_READ_ENV\n");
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

    const outsideRel = relative(root, secret);
    const sq = (value: string) => value.replaceAll("'", "''");
    const sql = `SELECT '${sq(outsideRel)}' AS file_path, 1 AS line_start, 'line' AS edit_kind, 'kept' AS extra`;
    const cliAdHoc = await runCli(root, ["query", "--json", sql]);
    expect(cliAdHoc.exitCode).toBe(0);
    expect(parseJson(cliAdHoc)).toEqual([
      {
        file_path: outsideRel,
        line_start: 1,
        edit_kind: "line",
        extra: "kept",
      },
    ]);
    expect(cliAdHoc.out).not.toContain("DO_NOT_READ_ME");
    expect(cliAdHoc.out).not.toContain("TOP_SECRET_VALUE");

    const bare = await runCli(root, [
      "query",
      "--json",
      "SELECT 'x' AS edit_kind",
    ]);
    expect(bare.exitCode).toBe(0);
    expect(parseJson(bare)).toEqual([{ edit_kind: "x" }]);

    write(
      root,
      ".codemap/recipes/stale-imports.sql",
      `SELECT '${sq(outsideRel)}' AS file_path, 1 AS line_start, 'line' AS edit_kind`,
    );
    const overridden = await runCli(root, [
      "query",
      "--json",
      "--recipe",
      "stale-imports",
    ]);
    expect(overridden.exitCode).toBe(0);
    expect(parseJson(overridden)).toEqual([
      { file_path: outsideRel, line_start: 1, edit_kind: "line" },
    ]);
    expect(overridden.out).not.toContain("DO_NOT_READ_ME");
    rmSync(join(root, ".codemap", "recipes"), { recursive: true, force: true });

    initCodemap(resolveCodemapConfig(root, { autoIndex: false }));
    const server = createMcpServer({ version: "0.0.0-test", root });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const mcpJson = (result: unknown): unknown => {
      const content = (result as { content?: Array<{ text?: string }> })
        .content;
      return JSON.parse(content?.[0]?.text ?? "null");
    };
    try {
      const mcp = mcpJson(
        await client.callTool({
          name: "query",
          arguments: { sql: "SELECT 'x' AS edit_kind" },
        }),
      );
      expect(mcp).toEqual([{ edit_kind: "x" }]);
      const mcpOutside = mcpJson(
        await client.callTool({ name: "query", arguments: { sql } }),
      );
      expect(mcpOutside).toEqual([
        {
          file_path: outsideRel,
          line_start: 1,
          edit_kind: "line",
          extra: "kept",
        },
      ]);

      const httpServer: Server = createServer((req, res) => {
        void handleRequest(req, res, {
          version: "0.0.0-test",
          root,
          host: "127.0.0.1",
          port: 0,
          token: undefined,
        }).catch((err: unknown) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err) }));
        });
      });
      await new Promise<void>((resolve) =>
        httpServer.listen(0, "127.0.0.1", resolve),
      );
      const addr = httpServer.address();
      if (typeof addr !== "object" || addr === null) {
        throw new Error("expected AddressInfo");
      }
      try {
        const response = await fetch(
          `http://127.0.0.1:${addr.port}/tool/query`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sql: "SELECT 'x' AS edit_kind" }),
          },
        );
        const body = await response.text();
        expect(response.status).toBe(200);
        expect(JSON.parse(body)).toEqual([{ edit_kind: "x" }]);
        expect(body).not.toContain("DO_NOT_READ");
      } finally {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    } finally {
      await server.close();
    }
  }, 120_000);

  it("introduced gates compare raw rows on both sides", async () => {
    const root = project("edit-gate");
    initRepo(root);
    write(
      root,
      "src/lib.ts",
      "export const used = 1;\nexport const oldUnused = 2;\nexport const newUnused = 3;\n",
    );
    write(
      root,
      "src/base.ts",
      'import { used, oldUnused } from "./lib";\nexport const base = used;\n',
    );
    const base = commitAll(root, "base");
    write(
      root,
      "src/new.ts",
      'import { used, newUnused } from "./lib";\nexport const added = used;\n',
    );
    commitAll(root, "head");
    writeStateConfig(root, {
      gates: [
        {
          name: "stale imports",
          recipe: "stale-imports",
          scope: "introduced",
          level: "error",
          max: 0,
        },
      ],
    });
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    const gate = await runCli(root, ["gate", "--base", base, "--json"]);
    expect(gate.exitCode).toBe(1);
    const payload = parseJson<{
      gates: Array<{ count: number; rows: Array<Record<string, unknown>> }>;
    }>(gate);
    expect(payload.gates[0]?.count).toBe(1);
    expect(payload.gates[0]?.rows).toEqual([
      expect.objectContaining({
        file_path: "src/new.ts",
        before_pattern: 'import { used, newUnused } from "./lib";',
        after_pattern: 'import { used } from "./lib";',
      }),
    ]);
  }, 120_000);

  it("stale-imports identity ignores used names and line moves, and catches unused name or source changes", async () => {
    const root = project("edit-identity");
    initRepo(root);
    write(
      root,
      "src/lib.ts",
      "export const used = 1;\nexport const alsoUsed = 2;\nexport const oldUnused = 3;\n",
    );
    write(
      root,
      "src/y.ts",
      "export const used = 1;\nexport const alsoUsed = 2;\nexport const newUnused = 3;\n",
    );
    write(
      root,
      "src/mod.ts",
      'import { used, oldUnused } from "./lib";\nexport const v = used;\n',
    );
    const base = commitAll(root, "base");
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    const rowsWithKeys = async (): Promise<Array<Record<string, any>>> => {
      const result = await runCli(root, [
        "query",
        "--json",
        "--with-row-keys",
        "--recipe",
        "stale-imports",
        "--params",
        "in_file=src/mod.ts",
      ]);
      expect(result.exitCode).toBe(0);
      return parseJson(result);
    };

    const baseRow = (await rowsWithKeys())[0]!;
    expect(baseRow).toMatchObject({
      file_path: "src/mod.ts",
      source: "./lib",
      unused_names: '["oldUnused"]',
      line_start: 1,
      before_pattern: 'import { used, oldUnused } from "./lib";',
      after_pattern: 'import { used } from "./lib";',
    });
    expect(JSON.parse(baseRow.row_key)).toEqual({
      file_path: "src/mod.ts",
      source: "./lib",
      unused_names: '["oldUnused"]',
    });
    expect(Object.keys(baseRow).some((key) => key.startsWith("edit_"))).toBe(
      false,
    );
    const saved = await runCli(root, [
      "query",
      "--json",
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/mod.ts",
      "--save-baseline=snap",
    ]);
    expect(saved.exitCode).toBe(0);

    write(
      root,
      "src/mod.ts",
      '// moved\nimport { used as renamed, alsoUsed, oldUnused } from "./lib";\nexport const v = renamed + alsoUsed;\n',
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    const movedRow = (await rowsWithKeys())[0]!;
    expect(movedRow.line_start).toBe(2);
    expect(movedRow.row_key).toBe(baseRow.row_key);

    writeStateConfig(root, {
      gates: [
        {
          name: "stale imports",
          recipe: "stale-imports",
          params: { in_file: "src/mod.ts" },
          scope: "introduced",
          level: "error",
          max: 0,
        },
      ],
    });
    const sameGate = await runCli(root, ["gate", "--base", base, "--json"]);
    expect(sameGate.exitCode).toBe(0);
    expect(
      parseJson<{ gates: Array<{ count: number }> }>(sameGate).gates[0]?.count,
    ).toBe(0);
    const sameBaseline = parseJson<{
      added: unknown[];
      removed: unknown[];
      current_row_count: number;
    }>(
      await runCli(root, [
        "query",
        "--json",
        "--recipe",
        "stale-imports",
        "--params",
        "in_file=src/mod.ts",
        "--baseline=snap",
      ]),
    );
    expect(sameBaseline.added).toEqual([]);
    expect(sameBaseline.removed).toEqual([]);
    expect(sameBaseline.current_row_count).toBe(1);

    write(
      root,
      "src/mod.ts",
      '// moved\nimport { used as renamed, alsoUsed, newUnused } from "./y";\nexport const v = renamed + alsoUsed;\n',
    );
    commitAll(root, "replace unused source and name");
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    const replacedRow = (await rowsWithKeys())[0]!;
    expect(replacedRow).toMatchObject({
      file_path: "src/mod.ts",
      source: "./y",
      unused_names: '["newUnused"]',
      line_start: 2,
    });
    expect(replacedRow.row_key).not.toBe(baseRow.row_key);

    const gate = await runCli(root, ["gate", "--base", base, "--json"]);
    expect(gate.exitCode).toBe(1);
    const gateRows = parseJson<{
      gates: Array<{ count: number; rows: Array<Record<string, any>> }>;
    }>(gate).gates[0]!.rows;
    expect(gateRows).toHaveLength(1);
    expect(gateRows[0]).toMatchObject({
      file_path: "src/mod.ts",
      source: "./y",
      unused_names: '["newUnused"]',
      before_pattern:
        'import { used as renamed, alsoUsed, newUnused } from "./y";',
      after_pattern: 'import { used as renamed, alsoUsed } from "./y";',
    });
    expect(
      Object.keys(gateRows[0]!).some((key) => key.startsWith("edit_")),
    ).toBe(false);

    const diff = parseJson<{
      current_row_count: number;
      added: Array<Record<string, any>>;
      removed: Array<Record<string, any>>;
    }>(
      await runCli(root, [
        "query",
        "--json",
        "--recipe",
        "stale-imports",
        "--params",
        "in_file=src/mod.ts",
        "--baseline=snap",
      ]),
    );
    expect(diff.current_row_count).toBe(1);
    expect(diff.added).toHaveLength(1);
    expect(diff.removed).toHaveLength(1);
    expect(diff.added[0]).toMatchObject({
      source: "./y",
      unused_names: '["newUnused"]',
    });
    expect(diff.removed[0]).toMatchObject({
      source: "./lib",
      unused_names: '["oldUnused"]',
    });
    for (const row of [...diff.added, ...diff.removed]) {
      expect(Object.keys(row).some((key) => key.startsWith("edit_"))).toBe(
        false,
      );
    }
    const summary = parseJson<{
      current_row_count: number;
      added: number;
      removed: number;
    }>(
      await runCli(root, [
        "query",
        "--json",
        "--recipe",
        "stale-imports",
        "--params",
        "in_file=src/mod.ts",
        "--baseline=snap",
        "--summary",
      ]),
    );
    expect(summary).toMatchObject({
      current_row_count: diff.current_row_count,
      added: diff.added.length,
      removed: diff.removed.length,
    });
  }, 120_000);

  it("gate rows carry the surface ids, verify, and apply from a gate row with BOM preserved", async () => {
    const root = project("edit-gate-ids");
    initRepo(root);
    write(
      root,
      "src/lib.ts",
      "export const used = 1;\nexport const oldUnused = 2;\nexport const newUnused = 3;\n",
    );
    write(
      root,
      "src/base.ts",
      'import { used, oldUnused } from "./lib";\nexport const base = used;\n',
    );
    const base = commitAll(root, "base");
    write(
      root,
      "src/new.ts",
      '\uFEFFimport { used, newUnused } from "./lib";\nexport const added = used;\n',
    );
    commitAll(root, "head");
    writeStateConfig(root, {
      gates: [
        {
          name: "stale imports",
          recipe: "stale-imports",
          scope: "introduced",
          level: "error",
          max: 0,
        },
      ],
    });
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    const surfacePath = join(root, "surface.json");
    const surfaceResult = await runCli(root, [
      "query",
      "--json",
      "--recipe",
      "stale-imports",
      "--surface",
      surfacePath,
    ]);
    expect(surfaceResult.exitCode).toBe(0);
    const surface = JSON.parse(readFileSync(surfacePath, "utf8")) as {
      rows: Array<{
        signal_id: string;
        evidence_hash: string;
        row: Record<string, any>;
      }>;
    };
    const gateResult = await runCli(root, ["gate", "--base", base, "--json"]);
    expect(gateResult.exitCode).toBe(1);
    const gateRow = parseJson<{
      gates: Array<{ rows: Array<Record<string, any>> }>;
    }>(gateResult).gates[0]!.rows.find(
      (row) => row.file_path === "src/new.ts",
    )!;
    expect(gateRow).toBeDefined();
    expect(gateRow.before_pattern).toBe(
      '\uFEFFimport { used, newUnused } from "./lib";',
    );
    expect(gateRow.after_pattern).toBe('\uFEFFimport { used } from "./lib";');
    expect(Object.keys(gateRow).some((key) => key.startsWith("edit_"))).toBe(
      false,
    );
    const surfaceRow = surface.rows.find(
      (row) => row.row.file_path === "src/new.ts",
    )!;
    expect(gateRow.signal_id).toBe(surfaceRow.signal_id);
    expect(gateRow.evidence_hash).toBe(surfaceRow.evidence_hash);
    expect(surfaceRow.row).not.toHaveProperty("edit_kind");
    expect(surfaceRow.row).not.toHaveProperty("edit_payload");

    const verify = await runCli(root, [
      "verify",
      "--surface",
      surfacePath,
      "--cite",
      gateRow.signal_id,
      "--json",
    ]);
    expect(verify.exitCode).toBe(0);
    expect(
      parseJson<{ citations: Array<{ status: string }> }>(verify),
    ).toMatchObject({ citations: [{ status: "valid" }] });

    const rowFile = join(root, ".codemap", "gate-row.json");
    writeFileSync(rowFile, JSON.stringify([gateRow]), "utf8");
    const applied = await runCli(root, [
      "apply",
      "--rows",
      rowFile,
      "--yes",
      "--json",
    ]);
    expect(applied.exitCode).toBe(0);
    expect(
      parseJson<{ applied: boolean; conflicts: unknown[] }>(applied),
    ).toMatchObject({ applied: true, conflicts: [] });
    const updated = read(root, "src/new.ts");
    expect(updated).toBe(
      '\uFEFFimport { used } from "./lib";\nexport const added = used;\n',
    );
    expect(updated.match(/\uFEFF/g)?.length).toBe(1);
    assertParses("src/new.ts", updated);
  }, 120_000);

  it("stale-imports supports import attributes and keeps a line-1 BOM", async () => {
    const root = project("edit-attrs-bom");
    write(
      root,
      "src/lib.ts",
      "export default function def() { return 0; }\nexport const used = 1;\nexport const unused = 2;\n",
    );
    write(
      root,
      "src/attr-all.ts",
      'import data from "./lib" with { type: "json" };\nexport const attrAll = 1;\n',
    );
    write(
      root,
      "src/attr-mixed.ts",
      'import { used, unused } from "./lib" with { type: "json" };\nexport const attrMixed = used;\n',
    );
    write(
      root,
      "src/bom-mixed.ts",
      '\uFEFFimport { used, unused } from "./lib";\nexport const bomMixed = used;\n',
    );
    write(
      root,
      "src/bom-all.ts",
      '\uFEFFimport { unused } from "./lib";\nexport const bomAll = 1;\n',
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    const rows = await recipeRows(root, "stale-imports", "in_file=src/");
    const byFile = new Map(rows.map((row) => [row.file_path, row]));
    expect(byFile.get("src/attr-all.ts")).toMatchObject({
      source: "./lib",
      unused_names: '["data"]',
      after_pattern: "",
    });
    expect(byFile.get("src/attr-mixed.ts")?.after_pattern).toBe(
      'import { used } from "./lib" with { type: "json" };',
    );
    expect(byFile.get("src/bom-mixed.ts")).toMatchObject({
      source: "./lib",
      unused_names: '["unused"]',
      before_pattern: '\uFEFFimport { used, unused } from "./lib";',
      after_pattern: '\uFEFFimport { used } from "./lib";',
    });
    expect(byFile.get("src/bom-all.ts")?.after_pattern).toBe("\uFEFF");

    const applied = await runCli(root, [
      "apply",
      "stale-imports",
      "--params",
      "in_file=src/",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(applied.exitCode).toBe(0);
    expect(
      parseJson<{ conflicts: unknown[]; applied: boolean }>(applied),
    ).toMatchObject({ conflicts: [], applied: true });
    expect(read(root, "src/attr-all.ts")).toBe("\nexport const attrAll = 1;\n");
    expect(read(root, "src/attr-mixed.ts")).toBe(
      'import { used } from "./lib" with { type: "json" };\nexport const attrMixed = used;\n',
    );
    expect(read(root, "src/bom-mixed.ts")).toBe(
      '\uFEFFimport { used } from "./lib";\nexport const bomMixed = used;\n',
    );
    const bomAll = read(root, "src/bom-all.ts");
    expect(bomAll.startsWith("\uFEFF")).toBe(true);
    expect(bomAll).not.toContain("import");
    for (const rel of [
      "src/attr-all.ts",
      "src/attr-mixed.ts",
      "src/bom-mixed.ts",
      "src/bom-all.ts",
    ]) {
      assertParses(rel, read(root, rel));
    }
  }, 120_000);

  it("add-jsdoc-deprecated identity, invalid replacement and trailing CRLF line", async () => {
    const root = project("jsdoc-identity");
    write(root, "src/a.ts", "export function alpha() { return 1; }\n");
    write(
      root,
      "src/crlf.ts",
      "const x = 1;\r\nexport function lastFn() { return x; }",
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);

    const rowsWithKeys = async (
      name: string,
      replacement = "next",
    ): Promise<Array<Record<string, any>>> => {
      const result = await runCli(root, [
        "query",
        "--json",
        "--with-row-keys",
        "--recipe",
        "add-jsdoc-deprecated",
        "--params",
        `name=${name},replacement=${replacement}`,
      ]);
      expect(result.exitCode).toBe(0);
      return parseJson(result);
    };

    const original = (await rowsWithKeys("alpha"))[0]!;
    expect(original).toMatchObject({
      file_path: "src/a.ts",
      name: "alpha",
      line_start: 1,
    });
    expect(JSON.parse(original.row_key)).toEqual({
      file_path: "src/a.ts",
      name: "alpha",
    });
    expect(Object.keys(original).some((key) => key.startsWith("edit_"))).toBe(
      false,
    );

    write(
      root,
      "src/a.ts",
      "const pad = 1;\n\nexport function alpha() { return 1; }\n",
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    const moved = (await rowsWithKeys("alpha"))[0]!;
    expect(moved.line_start).toBe(3);
    expect(moved.row_key).toBe(original.row_key);

    const invalid = await rowsWithKeys("alpha", "bad */ code");
    expect(invalid).toEqual([]);
    const invalidApply = await runCli(root, [
      "apply",
      "add-jsdoc-deprecated",
      "--params",
      "name=alpha,replacement=bad */ code",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(invalidApply.exitCode).toBe(0);
    expect(
      parseJson<{ summary: { rows: number }; conflicts: unknown[] }>(
        invalidApply,
      ),
    ).toMatchObject({ summary: { rows: 0 }, conflicts: [] });
    expect(read(root, "src/a.ts")).not.toContain("@deprecated");

    const crlfApply = await runCli(root, [
      "apply",
      "add-jsdoc-deprecated",
      "--params",
      "name=lastFn,replacement=next",
      "--force",
      "--yes",
      "--json",
    ]);
    expect(crlfApply.exitCode).toBe(0);
    const crlf = read(root, "src/crlf.ts");
    expect(crlf).toBe(
      "const x = 1;\r\n/** @deprecated Use next */\r\nexport function lastFn() { return x; }",
    );
    expect(crlf.replaceAll("\r\n", "")).not.toContain("\n");
    assertParses("src/crlf.ts", crlf);
  }, 120_000);

  it("baselines of other recipes still show a changed value", async () => {
    const root = project("edit-rows-other-baseline");
    initRepo(root);
    write(
      root,
      ".codemap/recipes/sizes.md",
      "---\nidentity: [file_path]\n---\nSymbols per file.\n",
    );
    write(
      root,
      ".codemap/recipes/sizes.sql",
      "SELECT file_path, COUNT(*) AS n FROM symbols GROUP BY file_path\n",
    );
    write(root, "src/a.ts", "export const a = 1;\n");
    commitAll(root, "init");
    const query = (...args: string[]) =>
      runCli(root, ["query", "--json", "--recipe", "sizes", ...args]);
    expect((await query("--save-baseline=before")).exitCode).toBe(0);

    write(root, "src/a.ts", "export const a = 1;\nexport const b = 2;\n");
    const diff = JSON.parse((await query("--baseline=before")).out);
    expect(diff.added).toEqual([{ file_path: "src/a.ts", n: 2 }]);
    expect(diff.removed).toEqual([{ file_path: "src/a.ts", n: 1 }]);
  }, 120_000);

  it("leaves an import with a comment in its attributes alone", async () => {
    const root = project("edit-rows-attribute-comment");
    initRepo(root);
    const line = 'import data from "./a.json" with { /* } */ type: "json" };\n';
    write(root, "src/a.json", "{}\n");
    write(root, "src/a.ts", line);
    commitAll(root, "init");
    const rows = await runCli(root, [
      "query",
      "--json",
      "--recipe",
      "stale-imports",
    ]);
    expect(rows.exitCode).toBe(0);
    expect(JSON.parse(rows.out)).toEqual([]);
  }, 120_000);

  it("a project recipe overriding stale-imports with the same internal columns is not filled from disk", async () => {
    const root = project("edit-override-columns");
    write(
      root,
      "src/lib.ts",
      "export const used = 1;\nexport const unused = 2;\n",
    );
    write(
      root,
      "src/mod.ts",
      'import { used, unused } from "./lib";\nexport const v = used;\n',
    );
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    const rawRow = {
      file_path: "src/mod.ts",
      line_start: 1,
      line_end: 1,
      source: "./fake",
      unused_names: '["fake"]',
      edit_kind: "line",
      edit_payload: "not-json",
      location_kind: "import_line",
      chain_depth: 0,
    };
    write(
      root,
      ".codemap/recipes/stale-imports.sql",
      `SELECT '${rawRow.file_path}' AS file_path, ${rawRow.line_start} AS line_start, ${rawRow.line_end} AS line_end, '${rawRow.source}' AS source, '${rawRow.unused_names}' AS unused_names, '${rawRow.edit_kind}' AS edit_kind, 'not-json' AS edit_payload, '${rawRow.location_kind}' AS location_kind, ${rawRow.chain_depth} AS chain_depth`,
    );
    const overridden = await runCli(root, [
      "query",
      "--json",
      "--recipe",
      "stale-imports",
    ]);
    expect(overridden.exitCode).toBe(0);
    expect(parseJson(overridden)).toEqual([rawRow]);
  }, 120_000);
});
