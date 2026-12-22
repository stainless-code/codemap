import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../..");
const FIXTURE = join(REPO_ROOT, "fixtures/minimal");
const GOLDEN = join(REPO_ROOT, "fixtures/golden/minimal");
const PARTIAL = /Index coverage: partial — (\d+) of (\d+) files indexed/;

setDefaultTimeout(120_000);

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-query-scoped-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function useFixture(): void {
  cpSync(FIXTURE, root, {
    recursive: true,
    filter: (path) => !/[/\\]\.codemap[/\\](index\.db.*|.*\.lock)$/.test(path),
  });
}

function write(relPath: string, text: string): void {
  const path = join(root, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function run(recipe: string, params: string, ...flags: string[]) {
  const proc = Bun.spawnSync([
    process.execPath,
    join(REPO_ROOT, "src/index.ts"),
    "--root",
    root,
    "query",
    "--json",
    ...flags,
    "--recipe",
    recipe,
    ...(params === "" ? [] : ["--params", params]),
  ]);
  const err = proc.stderr.toString();
  const counts = PARTIAL.exec(err);
  return {
    exitCode: proc.exitCode,
    out: JSON.parse(proc.stdout.toString()) as Record<string, unknown>[],
    err,
    coverage:
      counts === null
        ? undefined
        : { indexed: Number(counts[1]), total: Number(counts[2]) },
  };
}

function paths(rows: Record<string, unknown>[]): unknown[] {
  return rows.map((row) => row["file_path"]);
}

function goldenRows(id: string): unknown {
  return JSON.parse(readFileSync(join(GOLDEN, `${id}.json`), "utf8"));
}

function withoutActions(rows: Record<string, unknown>[]): unknown[] {
  return rows.map(({ actions: _actions, ...row }) => row);
}

describe("symbol recipes on a project without an index", () => {
  it.each([
    ["find-symbol-definitions", "name=ProductCard"],
    ["find-references", "name=ProductCard"],
    ["find-write-sites", "name=perms"],
    ["find-call-sites", "callee=createClient"],
    ["find-export-sites", "name=ProductCard"],
    ["find-import-sites", "imported_name=ProductCard"],
    ["find-jsx-usages", "component_name=article"],
    [
      "deprecated-usages",
      "symbol=now,replacement_message=Use Date.now() only.",
    ],
    [
      "add-jsdoc-deprecated",
      "name=createClient,replacement=createClientV2,in_file=src/api/",
    ],
  ])("%s returns the golden rows from a partial index", (recipe, params) => {
    useFixture();
    const result = run(recipe, params);
    expect(result.exitCode).toBe(0);
    expect(withoutActions(result.out)).toEqual(goldenRows(recipe) as unknown[]);
    expect(result.coverage?.indexed).toBeGreaterThan(0);
    expect(result.coverage?.indexed).toBeLessThan(
      (result.coverage?.total ?? 0) / 2,
    );
  });

  it.each([
    ["find-symbol-references", "name=createClient,file_path=src/api/client.ts"],
    ["migrate-deprecated", "symbol=now,replacement=Date.now"],
  ])("%s reads other files too, so it indexes fully", (recipe, params) => {
    useFixture();
    const result = run(recipe, params);
    expect(withoutActions(result.out)).toEqual(goldenRows(recipe) as unknown[]);
    expect(result.err).toContain("Auto-indexed (full)");
    expect(result.coverage).toBeUndefined();
  });

  it("indexes only the files that contain the whole word", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", 'import { target } from "./a";\nexport { target };\n');
    write("src/c.ts", "export const targetExtra = 1;\n");
    write("src/d.ts", "export const other = 1;\n");
    const result = run("find-export-sites", "name=target");
    expect(paths(result.out)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(result.coverage).toEqual({ indexed: 2, total: 4 });
  });

  it("answers an unknown name without indexing a file", () => {
    write("src/a.ts", "export const a = 1;\n");
    const result = run("find-symbol-definitions", "name=missing");
    expect(result.exitCode).toBe(0);
    expect(result.out).toEqual([]);
    expect(result.coverage).toEqual({ indexed: 0, total: 1 });
  });

  it("finds a name that the source spells with an escape", () => {
    write("src/a.ts", "export const t\\u0061rget = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    const result = run("find-symbol-definitions", "name=target");
    expect(paths(result.out)).toEqual(["src/a.ts"]);
    expect(result.coverage).toEqual({ indexed: 1, total: 2 });
  });

  it("indexes fully for default imports, which never spell `default`", () => {
    write("src/a.ts", "export default 1;\n");
    write("src/b.ts", 'import a from "./a";\nexport const b = a;\n');
    const result = run("find-import-sites", "imported_name=default");
    expect(paths(result.out)).toEqual(["src/b.ts"]);
    expect(result.coverage).toBeUndefined();
  });

  it("indexes fully for a project recipe that reuses a bundled id", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    write(
      ".codemap/recipes/find-symbol-definitions.sql",
      "SELECT count(*) AS n FROM symbols WHERE ? IS NOT NULL\n",
    );
    write(
      ".codemap/recipes/find-symbol-definitions.md",
      "---\nparams:\n  - name: name\n    type: string\n    required: true\n---\n\nCount.\n",
    );
    const result = run("find-symbol-definitions", "name=target");
    expect(result.out).toEqual([{ n: 2 }]);
    expect(result.coverage).toBeUndefined();
  });
});

describe("symbol recipes on a partial index", () => {
  beforeEach(() => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", "export const target = 2;\n");
    write("src/c.ts", "export const other = 1;\n");
    write("src/d.ts", "export const more = 1;\n");
    expect(paths(run("find-symbol-definitions", "name=target").out)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  it("adds the files of a second name", () => {
    const result = run("find-symbol-definitions", "name=other");
    expect(paths(result.out)).toEqual(["src/c.ts"]);
    expect(result.coverage).toEqual({ indexed: 3, total: 4 });
  });

  it("drops rows of a file that no longer has the name, or is gone", () => {
    write("src/a.ts", "export const renamed = 1;\n");
    rmSync(join(root, "src/b.ts"));
    write("src/d.ts", "export const target = 3;\n");
    const result = run("find-symbol-definitions", "name=target");
    expect(paths(result.out)).toEqual(["src/d.ts"]);
  });

  it("drops rows of a file that git ignores now", () => {
    Bun.spawnSync(["git", "init", "-q", root]);
    write(".gitignore", "src/b.ts\n");
    const result = run("find-symbol-definitions", "name=target");
    expect(paths(result.out)).toEqual(["src/a.ts"]);
  });

  it("indexes fully before a whole-repo recipe", () => {
    const result = run("index-summary", "");
    expect(result.err).toContain("Auto-indexed (full)");
    expect(result.out[0]?.["files"]).toBe(4);
    expect(result.coverage).toBeUndefined();
  });

  it("with --no-auto-index answers only a name it covers", () => {
    const covered = run(
      "find-symbol-definitions",
      "name=target",
      "--no-auto-index",
    );
    expect(paths(covered.out)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(covered.coverage).toEqual({ indexed: 2, total: 4 });

    const uncovered = run(
      "find-symbol-definitions",
      "name=other",
      "--no-auto-index",
    );
    expect(uncovered.exitCode).toBe(1);
    expect(JSON.stringify(uncovered.out)).toContain("src/c.ts");
  });

  it("with --no-auto-index refuses a recipe that also reads other files", () => {
    const result = run(
      "find-symbol-references",
      "name=target,file_path=src/a.ts",
      "--no-auto-index",
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.stringify(result.out)).toContain("The index is partial");
  });
});
