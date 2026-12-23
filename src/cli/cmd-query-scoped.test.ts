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
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { snapshotTree } from "../test-helpers/tree-snapshot";
import { installCleanGitEnv } from "../test/clean-git-env";

installCleanGitEnv();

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

/** Without `env`, Bun passes the `GIT_*` variables of a commit hook on. */
function spawn(...command: string[]) {
  return Bun.spawnSync(command, { env: process.env });
}

function run(recipe: string, params: string, ...flags: string[]) {
  const proc = spawn(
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
  );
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

function writeFileRecipe(id: string, sql: string): void {
  write(`.codemap/recipes/${id}.sql`, `${sql}\n`);
  write(
    `.codemap/recipes/${id}.md`,
    "---\nanchor: file\nparams:\n  - name: file_path\n    type: string\n    required: true\n---\n\nTeam recipe.\n",
  );
}

function commitAll(): void {
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "-qm", "a"],
  ]) {
    expect(spawn("git", "-C", root, ...args).exitCode).toBe(0);
  }
}

function cli(...args: string[]) {
  const proc = spawn(
    process.execPath,
    join(REPO_ROOT, "src/index.ts"),
    "--root",
    root,
    ...args,
  );
  return {
    exitCode: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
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
    ["find-export-sites", "name=ProductCard"],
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
    const result = run("find-references", "name=target");
    expect(new Set(paths(result.out))).toEqual(
      new Set(["src/a.ts", "src/b.ts"]),
    );
    expect(result.coverage).toEqual({ indexed: 2, total: 4 });
  });

  it("indexes fully for find-import-sites with a module", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/barrel.ts", 'export * from "./a";\n');
    write("src/b.ts", 'import { target } from "./barrel";\ntarget;\n');
    const result = run(
      "find-import-sites",
      "imported_name=target,module=src/a.ts",
    );
    expect(paths(result.out)).toEqual(["src/b.ts"]);
    expect(result.coverage).toBeUndefined();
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
    spawn("git", "init", "-q", root);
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

describe("--ephemeral on a project without an index", () => {
  it.each([
    ["find-symbol-definitions", "name=ProductCard", "find-symbol-definitions"],
    ["find-references", "name=ProductCard", "find-references"],
    [
      "affected-tests",
      "changed_files=src/lib/complexity-fixture.ts",
      "affected-tests-complexity",
    ],
    [
      "stale-imports",
      "in_file=src/components/shop/ProductCard",
      "stale-imports",
    ],
  ])(
    "%s indexes some files in memory and writes nothing",
    (recipe, params, golden) => {
      useFixture();
      const before = snapshotTree(root);
      const result = run(recipe, params, "--ephemeral");
      expect(result.exitCode).toBe(0);
      expect(withoutActions(result.out)).toEqual(
        goldenRows(golden) as unknown[],
      );
      expect(result.coverage?.indexed).toBeLessThan(result.coverage!.total);
      expect(result.err).toContain(
        `Ephemeral: indexed ${result.coverage?.indexed} file(s) in `,
      );
      expect(result.err).not.toContain("needs the full index");
      expect(snapshotTree(root)).toEqual(before);
    },
  );

  it.each([
    ["fan-out", ""],
    ["find-symbol-references", "name=createClient,file_path=src/api/client.ts"],
  ])(
    "%s says that it needs the full index, and builds it",
    (recipe, params) => {
      useFixture();
      const before = snapshotTree(root);
      const result = run(recipe, params, "--ephemeral");
      expect(result.exitCode).toBe(0);
      expect(withoutActions(result.out)).toEqual(
        goldenRows(recipe) as unknown[],
      );
      expect(result.err).toContain("this query needs the full index");
      expect(result.coverage).toBeUndefined();
      expect(snapshotTree(root)).toEqual(before);
    },
  );

  it("creates no state folder", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    const result = run("find-symbol-definitions", "name=target", "--ephemeral");
    expect(paths(result.out)).toEqual(["src/a.ts"]);
    expect(readdirSync(root)).toEqual(["src"]);
  });

  it("ignores an index on disk that is out of date", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    run("find-symbol-definitions", "name=target");
    write("src/b.ts", "export const target = 2;\n");
    const before = snapshotTree(root);
    expect(Object.keys(before)).toContain(".codemap/index.db");
    const result = run("find-symbol-definitions", "name=target", "--ephemeral");
    expect(paths(result.out)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(snapshotTree(root)).toEqual(before);
  });

  it("answers from no files when `in_file` matches nothing", () => {
    useFixture();
    const result = run("stale-imports", "in_file=no/such/dir/", "--ephemeral");
    expect(result.exitCode).toBe(0);
    expect(result.out).toEqual([]);
    expect(result.coverage?.indexed).toBe(0);
    expect(result.err).not.toContain("needs the full index");
  });

  it("writes nothing when the query fails after indexing", () => {
    write("src/a.ts", "export const target = 1;\n");
    writeFileRecipe("team-broken", "SELECT nope FROM files WHERE path = ?");
    const before = snapshotTree(root);
    const result = run("team-broken", "file_path=src/a.ts", "--ephemeral");
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain("Ephemeral: indexed 1 file(s)");
    expect(JSON.stringify(result.out)).toContain("no such column: nope");
    expect(snapshotTree(root)).toEqual(before);
  });

  it("indexes fully for a project recipe that reads churn", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    writeFileRecipe("team-churn", CHURN_SQL);
    commitAll();
    const result = run("team-churn", "file_path=src/a.ts", "--ephemeral");
    expect(withoutActions(result.out)).toEqual([
      { file_path: "src/a.ts", commit_count: 1 },
    ]);
    expect(result.err).toContain("this query needs the full index");
  });
});

const CHURN_SQL =
  "SELECT file_path, commit_count FROM file_churn WHERE file_path = ?";
const FN = (name: string) =>
  `export function ${name}(x: number) {\n  return x ? 1 : 2;\n}\n`;
const AD_HOC =
  "SELECT file_path, commit_count FROM file_churn WHERE file_path LIKE 'src/%' ORDER BY file_path";

describe("churn after a scoped lookup", () => {
  beforeEach(() => {
    write("src/a.ts", FN("target"));
    write("src/b.ts", FN("other"));
    write("src/c.ts", FN("third"));
    writeFileRecipe("team-churn", CHURN_SQL);
  });

  it.each([
    ["the bundled recipe", ["--recipe", "churn-complexity-hotspots"], 3],
    [
      "a project recipe for the one covered file",
      ["--recipe", "team-churn", "--params", "file_path=src/a.ts"],
      1,
    ],
    ["ad-hoc SQL", [AD_HOC], 3],
  ] as const)("%s builds the full index with churn", (_name, args, rows) => {
    commitAll();
    expect(run("find-symbol-definitions", "name=target").coverage).toEqual({
      indexed: 1,
      total: expect.any(Number),
    });
    const result = cli("query", "--json", ...args);
    expect(result.exitCode).toBe(0);
    expect(result.err).toContain("Auto-indexed (full)");
    const counts = (JSON.parse(result.out) as { commit_count: number }[]).map(
      (row) => row.commit_count,
    );
    expect(counts).toEqual(Array(rows).fill(1));

    const again = cli("query", "--json", ...args);
    expect(again.out).toBe(result.out);
    expect(again.err).toBe("");
  });

  it.each([
    ["the bundled recipe", ["--recipe", "churn-complexity-hotspots"]],
    [
      "a project recipe for the one covered file",
      ["--recipe", "team-churn", "--params", "file_path=src/a.ts"],
    ],
    ["ad-hoc SQL", [AD_HOC]],
  ] as const)("%s is refused when nothing may be indexed", (_name, args) => {
    commitAll();
    run("find-symbol-definitions", "name=target");
    const flag = cli("query", "--json", "--no-auto-index", ...args);
    expect(flag.exitCode).toBe(1);
    expect(flag.out).toContain("codemap --full");

    write(".codemap/config.json", JSON.stringify({ autoIndex: false }));
    const config = cli("query", "--json", ...args);
    expect(config.exitCode).toBe(1);
    expect(config.out).toContain("codemap --full");
  });

  it("a gate on churn builds the full index, or is refused", () => {
    const gates = [{ name: "churn", sql: AD_HOC, level: "error", max: 0 }];
    write(".codemap/config.json", JSON.stringify({ gates }));
    commitAll();
    run("find-symbol-definitions", "name=target");
    write(".codemap/config.json", JSON.stringify({ gates, autoIndex: false }));
    const refused = cli("gate", "--json");
    expect(refused.exitCode).not.toBe(0);
    expect(refused.out + refused.err).toContain("codemap --full");

    write(".codemap/config.json", JSON.stringify({ gates }));
    const failed = cli("gate", "--json");
    expect(JSON.parse(failed.out)).toMatchObject({
      status: "fail",
      gates: [{ count: 3 }],
    });
  });

  it("keeps imported churn, also for files that are not indexed yet", () => {
    run("find-symbol-definitions", "name=target");
    write(
      "churn.json",
      JSON.stringify([
        { file_path: "src/b.ts", commit_count: 7, weighted_commits: 7 },
      ]),
    );
    const imported = cli("ingest-churn", "churn.json", "--json");
    expect(imported.exitCode).toBe(0);
    expect(JSON.parse(imported.out)).toMatchObject({ ingested: 1 });

    expect(run("find-symbol-definitions", "name=other").coverage?.indexed).toBe(
      2,
    );
    expect(JSON.parse(cli("query", "--json", AD_HOC).out)).toEqual([
      { file_path: "src/b.ts", commit_count: 7 },
    ]);
  });

  it("still refuses imported churn that names no file of the project", () => {
    run("find-symbol-definitions", "name=target");
    write("dist/bundle.js", "export const built = 1;\n");
    write(
      "churn.json",
      JSON.stringify([
        { file_path: "lib/x.ts", commit_count: 7, weighted_commits: 7 },
        { file_path: "dist/bundle.js", commit_count: 7, weighted_commits: 7 },
        { file_path: "src", commit_count: 7, weighted_commits: 7 },
      ]),
    );
    const imported = cli("ingest-churn", "churn.json", "--json");
    expect(imported.exitCode).toBe(1);
    expect(imported.out + imported.err).toContain("Nothing was replaced");
  });
});
