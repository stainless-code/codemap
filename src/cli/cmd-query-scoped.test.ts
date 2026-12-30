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

/** External: Without `env`, Bun passes the `GIT_*` variables of a commit hook on. */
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

function goldenRows(id: string): Record<string, unknown>[] {
  return JSON.parse(readFileSync(join(GOLDEN, `${id}.json`), "utf8"));
}

describe("symbol recipes on a project without an index", () => {
  it.each([
    ["find-references", "name=ProductCard"],
    ["find-references", "name=ProductCard"],
    ["find-call-sites", "callee=createClient"],
    ["find-import-sites", "imported_name=ProductCard"],
    ["find-jsx-usages", "component_name=article"],
  ])("%s returns the golden rows from a partial index", (recipe, params) => {
    useFixture();
    const result = run(recipe, params);
    expect(result.exitCode).toBe(0);
    expect(result.out).toEqual(goldenRows(recipe));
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
    expect(result.out).toEqual(goldenRows(recipe));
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
    const result = run("find-references", "name=missing");
    expect(result.exitCode).toBe(0);
    expect(result.out).toEqual([]);
    expect(result.coverage).toEqual({ indexed: 0, total: 1 });
  });

  it("finds a name that the source spells with an escape", () => {
    write("src/a.ts", "export const t\\u0061rget = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    const result = run("find-references", "name=target");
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
      ".codemap/recipes/find-references.sql",
      "SELECT count(*) AS n FROM symbols WHERE ? IS NOT NULL\n",
    );
    write(
      ".codemap/recipes/find-references.md",
      "---\nparams:\n  - name: name\n    type: string\n    required: true\n---\n\nCount.\n",
    );
    const result = run("find-references", "name=target");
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
    expect(paths(run("find-references", "name=target").out)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  it("adds the files of a second name", () => {
    const result = run("find-references", "name=other");
    expect(paths(result.out)).toEqual(["src/c.ts"]);
    expect(result.coverage).toEqual({ indexed: 3, total: 4 });
  });

  it("drops rows of a file that no longer has the name, or is gone", () => {
    write("src/a.ts", "export const renamed = 1;\n");
    rmSync(join(root, "src/b.ts"));
    write("src/d.ts", "export const target = 3;\n");
    const result = run("find-references", "name=target");
    expect(paths(result.out)).toEqual(["src/d.ts"]);
  });

  it("drops rows of a file that git ignores now", () => {
    spawn("git", "init", "-q", root);
    write(".gitignore", "src/b.ts\n");
    const result = run("find-references", "name=target");
    expect(paths(result.out)).toEqual(["src/a.ts"]);
  });

  it("indexes fully before a whole-repo recipe", () => {
    const result = run("index-summary", "");
    expect(result.err).toContain("Auto-indexed (full)");
    expect(result.out[0]?.["files"]).toBe(4);
    expect(result.coverage).toBeUndefined();
  });

  it("with --no-auto-index answers only a name it covers", () => {
    const covered = run("find-references", "name=target", "--no-auto-index");
    expect(paths(covered.out)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(covered.coverage).toEqual({ indexed: 2, total: 4 });

    const uncovered = run("find-references", "name=other", "--no-auto-index");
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

describe("importers-of-file on a project without an index", () => {
  const importers = (target = "src/x.ts", ...flags: string[]) =>
    run("importers-of-file", `target=${target}`, ...flags);
  const kinds = (rows: Record<string, unknown>[]) =>
    rows.map((row) => [row["file_path"], row["kind"], row["names"]]);

  beforeEach(() => {
    write(
      "src/x.ts",
      'import "./y";\nexport const x = 1;\nexport class X {}\n',
    );
    write("src/y.ts", "export const y = 1;\n");
    write("src/other.ts", 'import { y } from "./y";\ny;\n');
  });

  it("lists every kind of import and reads only the files around the target", () => {
    write("src/barrel.ts", 'export { x } from "./x";\n');
    write("src/common.cjs", 'const { x } = require("./x");\nx;\n');
    write("src/escaped.ts", 'import { x } from "./\\x78";\nx;\n');
    write("src/lazy.ts", 'export const lazy = () => import("./x");\n');
    write("src/type.ts", 'export type T = import("./x").X;\n');
    write("src/use.ts", 'import { x, X } from "./x";\nx;\nnew X();\n');
    write("src/behind.ts", 'import { x } from "./barrel";\nx;\n');
    write(
      "test/actual.test.ts",
      'const { x } = await vi.importActual <{ x: number; mode: "dev" }>("../src/x");\nx;\n',
    );
    write(
      "test/jest.test.ts",
      'const { x } = jest.requireActual("../src/x");\nx;\n',
    );
    write(
      "test/original.test.ts",
      'vi.mock("../src/x", async (load) => {\n  const { x } = await load();\n  return { x };\n});\n',
    );

    const result = importers();

    expect(kinds(result.out)).toEqual([
      ["src/barrel.ts", "re-export", "x"],
      ["src/common.cjs", "require", null],
      ["src/escaped.ts", "import", "x"],
      ["src/lazy.ts", "dynamic", null],
      ["src/type.ts", "type", "X"],
      ["src/use.ts", "import", "x,X"],
      ["test/actual.test.ts", "dynamic", null],
      ["test/jest.test.ts", "dynamic", null],
      ["test/original.test.ts", "dynamic", null],
    ]);
    expect(result.coverage).toEqual({ indexed: 10, total: 13 });
  });

  it("answers from memory with --ephemeral", () => {
    write("src/use.ts", 'import { x } from "./x";\nx;\n');

    const { out, err } = importers("src/x.ts", "--ephemeral");

    expect(kinds(out)).toEqual([["src/use.ts", "import", "x"]]);
    expect(err).toContain("Ephemeral: indexed 2 file(s)");
    expect(readdirSync(root)).toEqual(["src"]);
  });

  it("drops a file that no longer imports the target", () => {
    write("src/type.ts", 'export type T = import("./x").X;\n');
    write("src/use.ts", 'import { x } from "./x";\nx;\n');
    expect(paths(importers().out)).toEqual(["src/type.ts", "src/use.ts"]);

    write("src/type.ts", "export type T = 1;\n");
    write("src/use.ts", "export const use = 1;\n");

    const result = importers();
    expect(result.out).toEqual([]);
    expect(result.coverage).toBeDefined();
  });

  it("finds the importer of a file that isn't indexed itself", () => {
    write("src/x.scss", "a { color: red; }\n");
    write("src/use.ts", 'import "./x.scss";\n');

    for (const flags of [["--ephemeral"], []]) {
      expect(kinds(importers("src/x.scss", ...flags).out)).toEqual([
        ["src/use.ts", "import", null],
      ]);
    }
  });

  it("finds stylesheets that import one, also without quotes", () => {
    write("src/x.css", "a { color: red; }\n");
    write("src/bare.css", "@import url(./x.css);\n");
    write("src/quoted.css", '@import "./x.css";\n');
    write("src/upper.css", '@IMPORT URL("./x.css");\n');

    expect(paths(importers("src/x.css").out)).toEqual([
      "src/bare.css",
      "src/quoted.css",
      "src/upper.css",
    ]);
  });

  it("doesn't index a target that Git ignores", () => {
    spawn("git", "init", "-q", root);
    write(".gitignore", "src/made.ts\n");
    write("src/made.ts", 'import { x } from "./x";\nexport const made = x;\n');
    write("src/use.ts", 'import { made } from "./made";\nmade;\n');

    const result = importers("src/made.ts");
    expect(paths(result.out)).toEqual(["src/use.ts"]);
    expect(result.coverage).toEqual({ indexed: 1, total: 4 });
  });

  it("drops a file that another question indexed and that no longer imports it", () => {
    write("src/use.ts", 'import { x } from "./x";\nexport const needle = x;\n');
    expect(paths(run("find-references", "name=needle").out)).toEqual([
      "src/use.ts",
    ]);
    write("src/use.ts", "export const needle = 2;\n");

    expect(importers().out).toEqual([]);
  });

  it("drops the importers of a file that was deleted or renamed", () => {
    write("src/use.ts", 'import { x } from "./x";\nx;\n');
    expect(paths(importers().out)).toEqual(["src/use.ts"]);
    expect(paths(importers("src/y.ts").out)).toEqual([
      "src/other.ts",
      "src/x.ts",
    ]);
    rmSync(join(root, "src/x.ts"));

    expect(importers().out).toEqual([]);
    expect(paths(importers("src/y.ts").out)).toEqual(["src/other.ts"]);
  });

  it("needs no full index for a deleted file, whatever else gets a text", () => {
    write("src/use.ts", 'import { x } from "./x";\nx;\n');
    write(
      "src/app.ts",
      'export const state = useState<string>("idle");\nexport const hello = () => ("hello");\n',
    );
    rmSync(join(root, "src/x.ts"));

    const plan = cli(
      "query",
      "--recipe",
      "importers-of-file",
      "--params",
      "target=src/x.ts",
      "--print-plan",
      "--json",
    );

    expect(JSON.parse(plan.out)).toEqual({
      anchor: "file",
      mode: "scoped",
      files: ["src/use.ts"],
    });
  });

  it("drops an importer that Git ignores now", () => {
    spawn("git", "init", "-q", root);
    write("src/use.ts", 'import { x } from "./x";\nx;\n');
    expect(paths(importers().out)).toEqual(["src/use.ts"]);
    write(".gitignore", "src/use.ts\n");

    expect(importers().out).toEqual([]);
  });

  it("finds nothing for a file that isn't there", () => {
    expect(importers("src/gone.ts").out).toEqual([]);
    expect(importers("src/gone.ts", "--ephemeral").out).toEqual([]);
  });
});

describe("--ephemeral on a project without an index", () => {
  it.each([
    ["find-references", "name=ProductCard", "find-references"],
    [
      "unused-imports",
      "in_file=src/components/shop/ProductCard.tsx",
      "unused-imports",
    ],
  ])(
    "%s indexes some files in memory and writes nothing",
    (recipe, params, golden) => {
      useFixture();
      const before = snapshotTree(root);
      const result = run(recipe, params, "--ephemeral");
      expect(result.exitCode).toBe(0);
      expect(result.out).toEqual(goldenRows(golden));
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
      expect(result.out).toEqual(goldenRows(recipe));
      expect(result.err).toContain("this query needs the full index");
      expect(result.coverage).toBeUndefined();
      expect(snapshotTree(root)).toEqual(before);
    },
  );

  it("creates no state folder", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    const result = run("find-references", "name=target", "--ephemeral");
    expect(paths(result.out)).toEqual(["src/a.ts"]);
    expect(readdirSync(root)).toEqual(["src"]);
  });

  it("ignores an index on disk that is out of date", () => {
    write("src/a.ts", "export const target = 1;\n");
    write("src/b.ts", "export const other = 1;\n");
    run("find-references", "name=target");
    write("src/b.ts", "export const target = 2;\n");
    const before = snapshotTree(root);
    expect(Object.keys(before)).toContain(".codemap/index.db");
    const result = run("find-references", "name=target", "--ephemeral");
    expect(paths(result.out)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(snapshotTree(root)).toEqual(before);
  });

  it("answers from no files when `in_file` matches nothing", () => {
    useFixture();
    const result = run("unused-imports", "in_file=no/such/dir/", "--ephemeral");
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
    expect(result.out).toEqual([{ file_path: "src/a.ts", commit_count: 1 }]);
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
    ["the bundled recipe", ["--recipe", "churn-complexity"], 3],
    [
      "a project recipe for the one covered file",
      ["--recipe", "team-churn", "--params", "file_path=src/a.ts"],
      1,
    ],
    ["ad-hoc SQL", [AD_HOC], 3],
  ] as const)("%s builds the full index with churn", (_name, args, rows) => {
    commitAll();
    expect(run("find-references", "name=target").coverage).toEqual({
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
    expect(again.err).not.toContain("Auto-indexed");
  });

  it.each([
    ["the bundled recipe", ["--recipe", "churn-complexity"]],
    [
      "a project recipe for the one covered file",
      ["--recipe", "team-churn", "--params", "file_path=src/a.ts"],
    ],
    ["ad-hoc SQL", [AD_HOC]],
  ] as const)("%s is refused when nothing may be indexed", (_name, args) => {
    commitAll();
    run("find-references", "name=target");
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
    run("find-references", "name=target");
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

  it("counts the rows of churn.file, also for files that were not indexed yet", () => {
    run("find-references", "name=target");
    write(
      "churn.json",
      JSON.stringify([
        { file_path: "src/b.ts", commit_count: 7, weighted_commits: 7 },
      ]),
    );
    write(".codemap/config.json", '{ "churn": { "file": "churn.json" } }');
    expect(JSON.parse(cli("query", "--json", AD_HOC).out)).toEqual([
      { file_path: "src/b.ts", commit_count: 7 },
    ]);
  });
});
