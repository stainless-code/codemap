import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig, ResolveCodemapConfigOpts } from "../config";
import { upsertQueryBaseline } from "../db";
import type { CodemapDatabase } from "../db";
import { configureResolver } from "../resolver";
import { getCodemapConfig, initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { fixtureGitEnv } from "../test-helpers/git-env";
import {
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { indexRows } from "../test-helpers/index-rows";
import {
  installCodemapTestTeardown,
  resetRuntimeForTest,
} from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import {
  seededRandom,
  WORKSPACE_VARIANTS,
} from "../test-helpers/workspace-variants";
import { _wipeCacheForTests } from "./audit-cache";
import {
  makeWorktreeReindex,
  runAuditFromRef,
  withBaseIndex,
} from "./audit-engine";
import * as indexInspection from "./index-inspection";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();
const makeFolder = tempDirs();

const RECORDED = [
  "query_baselines",
  "coverage",
  "recipe_recency",
  "file_churn",
  "file_churn_ingest",
];
const TIMES_AND_PLACES = [
  "indexed_at",
  "files_listed_at",
  "index_settings",
  "index_fingerprint",
  "project_root",
];
const MARK_OF_PROJECT_INDEX = 1;

let root: string;

function use(
  project: string,
  config: CodemapUserConfig,
  flags?: ResolveCodemapConfigOpts,
): void {
  resetRuntimeForTest();
  initCodemap(resolveCodemapConfig(project, config, flags));
  configureResolver(project, getCodemapConfig().tsconfigPath);
}

async function indexProject(mode: "full" | "incremental" = "full") {
  const db = openCodemapDatabase();
  try {
    await runCodemapIndex(db, { mode, quiet: true });
    db.run("UPDATE files SET indexed_at = ?", [MARK_OF_PROJECT_INDEX]);
  } finally {
    db.close();
  }
}

interface Base {
  isCopied: boolean;
  rows: Record<string, unknown>;
}

function readBase(db: CodemapDatabase): Base {
  const meta = db
    .query<{ key: string; value: string }>("SELECT key, value FROM meta")
    .all()
    .filter(({ key }) => !TIMES_AND_PLACES.includes(key));
  const recorded = RECORDED.map((table) => [
    table,
    db
      .query<Record<string, unknown>>(`SELECT * FROM ${table}`)
      .all()
      .map((row) => ({ ...row, computed_at: null })),
  ]);
  return {
    isCopied:
      db
        .query("SELECT 1 FROM files WHERE indexed_at = ?")
        .get(MARK_OF_PROJECT_INDEX) != null,
    rows: {
      ...indexRows(db),
      ...Object.fromEntries(recorded),
      meta: Object.fromEntries(meta.map(({ key, value }) => [key, value])),
    },
  };
}

async function baseOf(ref: string, userConfig: CodemapUserConfig = {}) {
  _wipeCacheForTests(root);
  const base = await withBaseIndex(
    { sha: gitRun(root, "rev-parse", ref), userConfig },
    readBase,
  );
  if ("error" in base) throw new Error(base.error);
  return base;
}

async function baseFromNothing(ref: string, userConfig?: CodemapUserConfig) {
  const { databasePath } = getCodemapConfig();
  renameSync(databasePath, `${databasePath}.aside`);
  try {
    return await baseOf(ref, userConfig);
  } finally {
    renameSync(`${databasePath}.aside`, databasePath);
  }
}

async function expectSameBase(
  ref: string,
  userConfig?: CodemapUserConfig,
): Promise<Base> {
  const base = await baseOf(ref, userConfig);
  const wanted = await baseFromNothing(ref, userConfig);
  expect(wanted.isCopied).toBe(false);
  expect(base.rows).toEqual(wanted.rows);
  return base;
}

const remove = (path: string): void =>
  rmSync(join(root, path), { recursive: true, force: true });

function commit(files: Record<string, string> = {}): void {
  writeProjectFiles(root, files);
  gitRun(root, "add", "-A");
  gitRun(root, "commit", "-q", "--allow-empty", "-m", "change");
}

function editProjectIndex(edit: (db: CodemapDatabase) => void): void {
  const db = openCodemapDatabase();
  try {
    edit(db);
  } finally {
    db.close();
  }
}

beforeEach(() => {
  root = makeFolder("codemap-base-");
  initGitRepository(root);
  writeProjectFiles(root, {
    ".gitignore": "node_modules/\ndist/\n.codemap/\n",
  });
  use(root, {});
});

describe("the base index made from the index of the project", () => {
  const FILES: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(WORKSPACE_VARIANTS).map(([path, [text]]) => [path, text!]),
    ),
    "tsconfig.json": '{ "compilerOptions": {} }',
    "app/styles.css": '@import "./theme.css";\n.a { color: var(--main); }',
    "app/theme.css": ":root { --main: red; }",
    "app/notes.md": "TODO: write this",
  };

  it.each([1, 2, 3])(
    "has the rows of one made from nothing, for random commits (seed %i)",
    async (seed) => {
      const next = seededRandom(seed);
      const paths = Object.keys(WORKSPACE_VARIANTS);
      const pick = <T>(from: readonly T[]): T => from[next(from.length)]!;
      const variantOf = (path: string) => ({
        [path]: pick(WORKSPACE_VARIANTS[path]!),
      });
      const steps: (() => void)[] = [
        () => writeProjectFiles(root, variantOf(pick(paths))),
        () => writeProjectFiles(root, variantOf(pick(paths))),
        () => remove(pick(paths)),
        () => {
          const from = pick(
            paths.filter((path) => existsSync(join(root, path))),
          );
          const to = join(root, dirname(from), `moved-${next(9)}.ts`);
          renameSync(join(root, from), to);
        },
        () =>
          writeProjectFiles(root, {
            "tsconfig.json": pick([
              '{ "compilerOptions": {} }',
              '{ "compilerOptions": { "paths": { "@w/core": ["./app/child.ts"] } } }',
            ]),
          }),
        () =>
          writeProjectFiles(root, {
            "app/theme.css": pick([
              ":root { --main: red; }",
              `.a{color:red}${".b{color:blue}".repeat(600)}`,
            ]),
          }),
        () => {
          const branch = `side-${steps.length}-${next(1e6)}`;
          commit();
          gitRun(root, "switch", "-q", "-c", branch, "HEAD");
          commit({ [`app/${branch}.ts`]: 'export * from "./use";' });
          gitRun(root, "switch", "-q", "main");
          commit({ "app/notes.md": `FIXME: ${branch}` });
          gitRun(root, "merge", "-q", "--no-ff", "-m", "merge", branch);
        },
      ];
      for (const files of [{}, {}, FILES]) commit(files);
      writeProjectFiles(root, {
        "node_modules/typescript/package.json": '{ "bin": { "tsc": "t.js" } }',
        "packages/ui/node_modules/eslint/package.json":
          '{ "bin": { "eslint": "e.js", "typescript": "t.js" } }',
      });
      let copied = 0;
      for (let turn = 0; turn < 8; turn++) {
        for (let edits = 1 + next(3); edits > 0; edits--) pick(steps)();
        commit();
        writeProjectFiles(root, {
          ...variantOf(pick(paths)),
          "app/untracked.ts": 'export { helper } from "./late";',
        });
        await indexProject("incremental");
        const base = await expectSameBase(pick(["HEAD", "HEAD~1", "HEAD~2"]));
        if (base.isCopied) copied++;
      }
      expect(copied).toBeGreaterThan(3);
    },
    60_000,
  );

  it("holds the committed files only, and nothing that was recorded in the project", async () => {
    commit({
      "a.ts": "export const a = 1;",
      "b.ts": "export const b = 1;",
      "same.ts": "export const same = 1;",
    });
    writeProjectFiles(root, {
      "a.ts": "export const changed = 1;",
      "untracked.ts": 'import { a } from "./a";\nvoid a;',
    });
    remove("b.ts");
    await indexProject();
    editProjectIndex((db) => {
      db.run("INSERT INTO coverage VALUES ('a.ts', 'a', 1, 50, 1, 2)");
      db.run("INSERT INTO recipe_recency VALUES ('fan-in', 1, 1)");
      db.run(
        "INSERT INTO file_churn_ingest VALUES ('a.ts', 9, 9, 9, 9, NULL, NULL, 'now')",
      );
      upsertQueryBaseline(db, {
        name: "saved",
        recipe_id: null,
        sql: "SELECT 1",
        rows_json: "[]",
        row_count: 0,
        git_ref: null,
        created_at: 1,
      });
    });

    const { isCopied, rows } = await expectSameBase("HEAD");
    expect(isCopied).toBe(true);
    expect(rows.symbols).toEqual([
      expect.stringContaining("file_path=a.ts | name=a "),
      expect.stringContaining("file_path=b.ts | name=b "),
      expect.stringContaining("file_path=same.ts | name=same "),
    ]);
    expect(rows.dependencies).toEqual([]);
    for (const table of RECORDED) expect(rows[table]).toEqual([]);
  });

  it("has the churn of a `churn.file` at the base", async () => {
    const config = { churn: { file: "churn.json" } };
    const churn = (commits: number) =>
      JSON.stringify([{ file_path: "a.ts", commit_count: commits }]);
    commit({ ...FILES, "a.ts": "", "churn.json": churn(3) });
    commit({ "churn.json": churn(8) });
    use(root, config);
    await indexProject();
    const { isCopied, rows } = await expectSameBase("HEAD~1", config);
    expect(isCopied).toBe(true);
    expect(rows.file_churn).toEqual([
      expect.objectContaining({ file_path: "a.ts", commit_count: 3 }),
    ]);
  });

  it("leaves the index of the project as it is", async () => {
    commit(FILES);
    commit({ "app/late.ts": "export function late() {}" });
    await indexProject();
    const { databasePath } = getCodemapConfig();
    const before = readFileSync(databasePath);
    expect((await baseOf("HEAD~1")).isCopied).toBe(true);
    expect(readFileSync(databasePath).equals(before)).toBe(true);
  });

  it.each(["VACUUM INTO", "DELETE FROM query_baselines", "COMMIT"])(
    "leaves the index of the project as it is when killed at `%s`",
    async (statement) => {
      commit(FILES);
      commit({ "app/late.ts": "export function late() {}" });
      await indexProject();
      const { databasePath } = getCodemapConfig();
      const before = readFileSync(databasePath);
      const module = (path: string) =>
        JSON.stringify(join(import.meta.dir, "..", path));
      const killed = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `
          const { writeSync } = await import("node:fs");
          const { Database } = await import("bun:sqlite");
          const { bootstrapCodemap } = await import(${module("cli/bootstrap-codemap.ts")});
          const { withBaseIndex } = await import(${module("application/audit-engine.ts")});
          await bootstrapCodemap({ root: ${JSON.stringify(root)} });
          const run = Database.prototype.run;
          Database.prototype.run = function (sql, ...params) {
            if (sql.includes("${statement}")) {
              writeSync(1, "killed");
              process.kill(process.pid, "SIGKILL");
            }
            return run.call(this, sql, ...params);
          };
          const sha = "${gitRun(root, "rev-parse", "HEAD~1")}";
          await withBaseIndex({ sha, userConfig: {} }, () => {});
          `,
        ],
        { env: fixtureGitEnv(), stdout: "pipe", stderr: "pipe" },
      );
      expect(killed.stdout.toString()).toBe("killed");
      expect(killed.exitCode).not.toBe(0);
      expect(readFileSync(databasePath).equals(before)).toBe(true);
      expect((await expectSameBase("HEAD~1")).isCopied).toBe(true);
    },
  );

  it("is right when the index changes while it is copied", async () => {
    commit(FILES);
    await indexProject();
    const inspect = indexInspection.inspectForArchive;
    const spy = spyOn(indexInspection, "inspectForArchive");
    spy.mockImplementationOnce((db, context) => {
      const check = inspect(db, context);
      editProjectIndex((writer) => {
        writer.run("DELETE FROM files WHERE path = 'app/late.ts'");
        writer.run(
          "UPDATE files SET content_hash = '' WHERE path = 'app/use.ts'",
        );
      });
      return check;
    });
    try {
      expect((await expectSameBase("HEAD")).isCopied).toBe(true);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("resolves imports again that lead to ignored files and installed packages", async () => {
    const libPackage = (main: string) => JSON.stringify({ name: "lib", main });
    commit({
      ...FILES,
      "app/built.ts":
        'import "../dist/out.js";\nimport "lib";\nimport "later";',
    });
    writeProjectFiles(root, {
      "dist/out.js": "",
      "node_modules/lib/package.json": libPackage("old.js"),
      "node_modules/lib/old.js": "",
      "node_modules/lib/new.js": "",
    });
    await indexProject();
    writeProjectFiles(root, {
      "node_modules/lib/package.json": libPackage("new.js"),
      "node_modules/later/index.js": "",
    });
    const { isCopied, rows } = await expectSameBase("HEAD");
    expect(isCopied).toBe(true);
    const targets = (rows.imports as string[])
      .filter((row) => row.includes("file_path=app/built.ts"))
      .map((row) => /resolved_path=([^ ]+)/.exec(row)![1]);
    expect(targets.sort()).toEqual([
      "node_modules/later/index.js",
      "node_modules/lib/new.js",
      "null",
    ]);
  });

  it("serves `audit --base` too, with a `databasePath` in the config of the base", async () => {
    commit({
      "a.ts": "export const a = 1;",
      ".codemap/config.json": '{ "databasePath": "own/index.db" }',
      ".gitignore": "own/\n.codemap/audit-cache/\n.codemap/index.*\n",
    });
    commit({ "b.ts": "export const b = 1;" });
    use(root, { databasePath: "own/index.db" });
    await indexProject();
    const db = openCodemapDatabase();
    try {
      const envelope = await runAuditFromRef({
        db,
        ref: "HEAD~1",
        projectRoot: root,
        reindex: makeWorktreeReindex(),
      });
      expect(envelope).toMatchObject({
        deltas: { files: { added: [{ path: "b.ts" }], removed: [] } },
      });
    } finally {
      db.close();
    }
  });

  it("doesn't start from an index that was committed", async () => {
    commit({ ...FILES, ".gitignore": "" });
    await indexProject();
    commit();
    gitRun(root, "rm", "-rq", "--cached", ".codemap");
    commit({ ".gitignore": ".codemap/" });
    expect((await expectSameBase("HEAD~1")).isCopied).toBe(true);
  });

  it.each<[string, () => unknown, CodemapUserConfig?]>([
    ["a setting differs", () => use(root, {}), { excludeDirNames: ["hide"] }],
    [
      "`--with-fts` was for the project",
      () => use(root, {}, { fts5Cli: true }),
    ],
    [
      "`--with-clones` was for the project",
      () => use(root, {}, { clonesCli: true }),
    ],
    [
      "a tsconfig differs",
      () =>
        commit({ "app/tsconfig.json": '{ "extends": "../tsconfig.json" }' }),
    ],
    [
      "a package.json has another entry",
      () => commit({ "packages/core/package.json": '{ "name": "@w/core" }' }),
    ],
  ])("is made from nothing when %s", async (_, change, userConfig = {}) => {
    commit(FILES);
    change();
    await indexProject();
    const ref = gitRun(root, "rev-list", "--max-parents=0", "HEAD");
    expect((await expectSameBase(ref, userConfig)).isCopied).toBe(false);
  });

  it("is made from nothing when an own package is installed from npm", async () => {
    commit(FILES);
    await indexProject();
    writeProjectFiles(root, {
      "node_modules/@w/core/package.json": '{ "name": "@w/core" }',
    });
    expect((await expectSameBase("HEAD")).isCopied).toBe(false);
  });

  it.each([
    [
      "is from another schema",
      "UPDATE meta SET value = '1' WHERE key = 'schema_version'",
    ],
    [
      "holds a part of the project",
      "DELETE FROM meta WHERE key = 'last_indexed_commit'",
    ],
  ])("is made from nothing when the index %s", async (_, sql) => {
    commit(FILES);
    await indexProject();
    editProjectIndex((db) => db.run(sql));
    expect((await expectSameBase("HEAD")).isCopied).toBe(false);
  });

  it("is made from nothing when an update is slower", async () => {
    const files = (text: string, count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `many/${i}.ts`,
          `export const ${text}${i} = 1;`,
        ]),
      );
    commit(files("a", 180));
    commit(files("b", 60));
    commit(files("c", 61));
    await indexProject();
    expect((await expectSameBase("HEAD~1")).isCopied).toBe(false);
    commit(files("b", 1));
    await indexProject();
    expect((await expectSameBase("HEAD~2")).isCopied).toBe(true);
  });

  it("knows a project in a subfolder by the files around it", async () => {
    const repository = root;
    root = join(repository, "packages", "app");
    const write = (base: string, text: string, outer = "{}") => {
      writeProjectFiles(repository, {
        "package.json": outer,
        "tsconfig.base.json": base,
        "packages/app/tsconfig.json":
          '{ "extends": "../../tsconfig.base.json" }',
        "packages/app/src/use.ts": 'import { a } from "@/a";\nvoid a;',
        "packages/app/src/a.ts": text,
      });
      commit();
    };
    const paths =
      '{ "compilerOptions": { "paths": { "@/*": ["./packages/app/src/*"] } } }';
    write("{}", "export const a = 1;");
    write(paths, "export const a = 1;", '{ "name": "outer" }');
    write(paths, "export const a = 1;");
    write(paths, "export const a = 2;");
    use(root, {});
    await indexProject();

    const near = await expectSameBase("HEAD~1");
    expect(near.isCopied).toBe(true);
    expect(near.rows.dependencies).toEqual([
      "from_path=src/use.ts | to_path=src/a.ts | kind=static",
    ]);
    expect((await expectSameBase("HEAD~2")).isCopied).toBe(false);
    const far = await expectSameBase("HEAD~3");
    expect(far.isCopied).toBe(false);
    expect(far.rows.dependencies).toEqual([]);
  });
});
