import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig, ResolveCodemapConfigOpts } from "../config";
import { upsertQueryBaseline } from "../db";
import type { CodemapDatabase } from "../db";
import { canonicalFsPath } from "../path-containment";
import { configureResolver } from "../resolver";
import { getCodemapConfig, initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import {
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { replaceGit } from "../test-helpers/git-shim";
import {
  indexRows,
  RECORDED_TABLES,
  recordedRows,
} from "../test-helpers/index-rows";
import {
  pickWith,
  randomCommits,
  randomVariant,
  WORKSPACE_FILES,
} from "../test-helpers/random-commits";
import {
  installCodemapTestTeardown,
  resetRuntimeForTest,
} from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { seededRandom } from "../test-helpers/workspace-variants";
import { canCreateSymlinks } from "../test/symlink-capable";
import { withCompleteIndex } from "./index-guard";
import { readFreshLookup } from "./query-freshness";
import { indexProject, refreshStaleIndex } from "./run-index";
import { exactLookupScope } from "./show-search-mode";

installCodemapTestTeardown();
const makeFolder = tempDirs();

const MARK_OF_SOURCE = 1;
const FROM_NOTHING = expect.stringMatching(/^Making a new index\. /);

let main: string;
let messages: string[];

function use(
  project: string,
  config: CodemapUserConfig = {},
  flags?: ResolveCodemapConfigOpts,
): void {
  resetRuntimeForTest();
  initCodemap(resolveCodemapConfig(canonicalFsPath(project), config, flags));
  configureResolver(getCodemapConfig().root, getCodemapConfig().tsconfigPath);
}

function withIndex<T>(read: (db: CodemapDatabase) => T): T {
  const db = openCodemapDatabase();
  try {
    return read(db);
  } finally {
    db.close();
  }
}

async function indexAsSource(
  project = main,
  config?: CodemapUserConfig,
  flags?: ResolveCodemapConfigOpts,
): Promise<void> {
  use(project, config, flags);
  await indexProject({ quiet: true });
  withIndex((db) =>
    db.run("UPDATE files SET indexed_at = ?", [MARK_OF_SOURCE]),
  );
}

const readRows = (): Record<string, unknown> =>
  withIndex((db) => ({
    ...indexRows(db),
    ...recordedRows(db),
    times: db
      .query("SELECT path, last_modified FROM files ORDER BY path")
      .all(),
  }));

const isCopied = (): boolean =>
  withIndex(
    (db) =>
      db
        .query("SELECT 1 FROM files WHERE indexed_at = ?")
        .get(MARK_OF_SOURCE) != null,
  );

async function expectRowsOfFullIndex(
  project: string,
  config?: CodemapUserConfig,
): Promise<{ isCopied: boolean; rows: Record<string, unknown> }> {
  use(project, config);
  await refreshStaleIndex();
  const first = { isCopied: isCopied(), rows: readRows() };
  expect(await refreshStaleIndex()).toBeNull();
  await indexProject({ mode: "full", quiet: true });
  expect(first.rows).toEqual(readRows());
  return first;
}

function commit(files: Record<string, string> = {}): void {
  writeProjectFiles(main, files);
  gitRun(main, "add", "-A");
  gitRun(main, "commit", "-q", "--allow-empty", "-m", "change");
}

function addWorktree(ref = "HEAD"): string {
  const path = join(makeFolder("codemap-worktree-"), "copy");
  gitRun(main, "worktree", "add", "-q", "--detach", path, ref);
  return canonicalFsPath(path);
}

const indexOf = (project: string): string =>
  join(realpathSync.native(project), ".codemap", "index.db");

const manyFiles = (text: string, count: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `many/${i}.ts`,
      `export const ${text}${i} = 1;`,
    ]),
  );

beforeEach(() => {
  main = makeFolder("codemap-main-");
  initGitRepository(main);
  writeProjectFiles(main, {
    ".gitignore": "node_modules/\ndist/\n.codemap/\n",
  });
  messages = [];
  const spy = spyOn(console, "error");
  spy.mockImplementation((message: string) => {
    if (!/arse error/.test(message)) messages.push(message);
  });
  return () => spy.mockRestore();
});

describe("the first index of a new worktree", () => {
  it.each([1, 2, 3, 4])(
    "has the rows of a full index, for random commits and edits (seed %i)",
    async (seed) => {
      const next = seededRandom(seed);
      const pick = pickWith(next);
      const edits = randomCommits(main, next, commit);
      for (const files of [{}, {}, WORKSPACE_FILES]) commit(files);
      writeProjectFiles(main, {
        "node_modules/typescript/package.json": '{ "bin": { "tsc": "t.js" } }',
        "node_modules/@w/core/package.json": '{ "name": "@w/core" }',
        "packages/core/dist/index.js": "",
      });
      let copied = 0;
      for (let turn = 0; turn < 6; turn++) {
        for (let left = 1 + next(3); left > 0; left--) pick(edits)();
        commit();
        writeProjectFiles(main, {
          ...randomVariant(next),
          "app/untracked.ts": 'export { helper } from "./late";',
        });
        await indexAsSource();
        const worktree = addWorktree(pick(["HEAD", "HEAD~1", "HEAD~2"]));
        writeProjectFiles(worktree, {
          ...randomVariant(next),
          "app/new.ts": 'import "../dist/out.js";\nexport * from "@w/core";',
          "dist/out.js": "",
        });
        if ((await expectRowsOfFullIndex(worktree)).isCopied) copied++;
        gitRun(main, "worktree", "remove", "--force", worktree);
      }
      expect(copied).toBe(6);
    },
    60_000,
  );

  it("says where it came from, and takes nothing that was recorded or chosen there", async () => {
    commit(WORKSPACE_FILES);
    await indexAsSource(main, {}, { churnLinesCli: true });
    withIndex((db) => {
      db.run("INSERT INTO coverage VALUES ('app/use.ts', 'a', 1, 50, 1, 2)");
      db.run(
        "INSERT INTO meta VALUES ('coverage_last_ingested_at', '2026-01-01')",
      );
      db.run("INSERT INTO recipe_recency VALUES ('fan-in', 1, 1)");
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
    const before = readFileSync(indexOf(main));

    const { isCopied, rows } = await expectRowsOfFullIndex(addWorktree());
    expect(isCopied).toBe(true);
    expect(messages).toEqual([`Started from a copy of ${indexOf(main)}.`]);
    for (const table of RECORDED_TABLES.filter((t) => t !== "file_churn")) {
      expect(rows[table]).toEqual([]);
    }
    expect(rows.file_churn).toContainEqual(
      expect.objectContaining({ lines_added: null }),
    );
    expect(readFileSync(indexOf(main)).equals(before)).toBe(true);
  });

  it("sees an edit of the other worktree in a file with the same time", async () => {
    commit({ "a.ts": "export const a = 1;" });
    const worktree = addWorktree();
    writeProjectFiles(main, { "a.ts": "export const edited = 1;" });
    for (const project of [main, worktree]) {
      utimesSync(join(project, "a.ts"), 1_700_000_000, 1_700_000_000);
    }
    await indexAsSource();
    const { rows } = await expectRowsOfFullIndex(worktree);
    expect(rows.symbols).toEqual([expect.stringContaining("name=a ")]);
  });

  it("resolves imports again when only ignored files and installed packages differ", async () => {
    commit({
      "package.json": '{ "name": "root", "workspaces": ["packages/*"] }',
      "packages/core/package.json": '{ "name": "core", "main": "main.ts" }',
      "packages/core/main.ts": "export const core = 1;",
      "a.ts": 'import "./dist/out.js";\nimport { core } from "core";\ncore;',
    });
    writeProjectFiles(main, {
      "dist/out.js": "",
      "node_modules/core/package.json": '{ "name": "core" }',
      "node_modules/core/index.js": "",
    });
    await indexAsSource();
    const { rows } = await expectRowsOfFullIndex(addWorktree());
    expect(rows.dependencies).toEqual([
      "from_path=a.ts | to_path=packages/core/main.ts | kind=static",
    ]);
  });

  it("counts unresolved imports again when only a `paths` entry differs", async () => {
    commit({ "a.ts": 'import "@lib/gone";', "tsconfig.json": "{}" });
    const worktree = addWorktree();
    writeProjectFiles(main, {
      "tsconfig.json":
        '{ "compilerOptions": { "paths": { "@lib/*": ["./lib/*"] } } }',
    });
    await indexAsSource();
    expect((await expectRowsOfFullIndex(worktree)).isCopied).toBe(true);
  });

  it("starts from the worktree whose commit is nearest", async () => {
    commit(manyFiles("a", 9));
    commit(manyFiles("b", 5));
    commit(manyFiles("c", 1));
    const near = addWorktree("HEAD~1");
    const worktree = addWorktree();
    gitRun(main, "switch", "-q", "--detach", "HEAD~2");
    for (const source of [main, near]) await indexAsSource(source);
    messages = [];
    await expectRowsOfFullIndex(worktree);
    expect(messages).toEqual([`Started from a copy of ${indexOf(near)}.`]);
  });

  it("starts from another worktree after a scoped or a stopped first run", async () => {
    commit(WORKSPACE_FILES);
    await indexAsSource();
    const worktree = addWorktree();
    use(worktree);
    await indexProject({ mode: "files", files: ["app/use.ts"], quiet: true });
    expect(isCopied()).toBe(false);
    expect((await expectRowsOfFullIndex(worktree)).isCopied).toBe(true);
  });

  it("is copied before a lookup that would index only a few files", async () => {
    commit(WORKSPACE_FILES);
    const lookUp = async (project: string) => {
      use(project);
      return readFreshLookup(
        "show",
        (freshness) => freshness?.coverage,
        exactLookupScope({
          ok: true,
          kind: "exact",
          name: "helper",
          inPath: undefined,
        }),
      );
    };
    expect(await lookUp(main)).toMatchObject({ coverage: "partial" });
    await indexAsSource();
    expect(await lookUp(addWorktree())).toMatchObject({ coverage: "full" });
  });

  it("is up to date for a command that only needs a complete one", async () => {
    commit({ "a.ts": "export const a = 1;" });
    await indexAsSource();
    const worktree = addWorktree();
    writeProjectFiles(worktree, { "a.ts": "export const other = 1;" });
    use(worktree);
    const names = await withCompleteIndex("This test", () =>
      withIndex((db) => db.query("SELECT name FROM symbols").all()),
    );
    expect(names).toEqual([{ name: "other" }]);
  });

  it("works for a project in a subfolder", async () => {
    commit({ "packages/app/a.ts": "export const a = 1;", "b.ts": "" });
    await indexAsSource(join(main, "packages", "app"));
    const app = join(addWorktree(), "packages", "app");
    const { isCopied, rows } = await expectRowsOfFullIndex(app);
    expect(isCopied).toBe(true);
    expect(rows.symbols).toHaveLength(1);
  });

  it.each<[string, CodemapUserConfig, ResolveCodemapConfigOpts]>([
    ["a setting differs", { excludeDirNames: ["hide"] }, {}],
    ["`--with-fts` was for the other one", {}, { fts5Cli: true }],
    ["`--with-clones` was for the other one", {}, { clonesCli: true }],
  ])("is made from nothing when %s", async (_, config, flags) => {
    commit(WORKSPACE_FILES);
    await indexAsSource(main, config, flags);
    messages = [];
    expect((await expectRowsOfFullIndex(addWorktree())).isCopied).toBe(false);
    expect(messages).toEqual([
      `Making a new index. The one in ${indexOf(main)} can't be copied: it was made with other settings.`,
    ]);
  });

  it.each([
    [
      "another version of codemap made it",
      "UPDATE meta SET value = '1' WHERE key = 'schema_version'",
    ],
    [
      "it is not complete",
      "DELETE FROM meta WHERE key = 'last_indexed_commit'",
    ],
    [
      "Git can't compare its commit with this one",
      `UPDATE meta SET value = '${"1".repeat(40)}' WHERE key = 'last_indexed_commit'`,
    ],
  ])("is made from nothing when %s", async (reason, sql) => {
    commit(WORKSPACE_FILES);
    await indexAsSource();
    withIndex((db) => db.run(sql));
    expect((await expectRowsOfFullIndex(addWorktree())).isCopied).toBe(false);
    expect(messages).toEqual([
      `Making a new index. The one in ${indexOf(main)} can't be copied: ${reason}.`,
    ]);
  });

  it("is made from nothing when an update is slower", async () => {
    commit(manyFiles("a", 90));
    commit(manyFiles("b", 60));
    await indexAsSource();
    const { isCopied } = await expectRowsOfFullIndex(addWorktree("HEAD~1"));
    expect(isCopied).toBe(false);
    expect(messages).toEqual([
      `Making a new index. The one in ${indexOf(main)} can't be copied: 60 files differ, so a new index is faster.`,
    ]);
  });

  it("is made from nothing when the other one is damaged", async () => {
    commit(WORKSPACE_FILES);
    await indexAsSource();
    writeFileSync(indexOf(main), "not a database".repeat(1000));
    expect((await expectRowsOfFullIndex(addWorktree())).isCopied).toBe(false);
    expect(messages).toEqual([FROM_NOTHING]);
  });

  it.skipIf(process.platform === "win32")(
    "is made from nothing when the other one is deleted meanwhile",
    async () => {
      commit(WORKSPACE_FILES);
      await indexAsSource();
      commit({ "app/late.ts": "export const late = 1;" });
      const worktree = addWorktree();
      const state = join(main, ".codemap");
      const restore = replaceGit("*--name-only*", `rm -rf '${state}'`);
      try {
        const { isCopied } = await expectRowsOfFullIndex(worktree);
        expect(isCopied).toBe(false);
      } finally {
        restore();
      }
      expect(messages).toEqual([FROM_NOTHING]);
    },
  );

  it("is made from nothing while another process locks the other one", async () => {
    commit(WORKSPACE_FILES);
    await indexAsSource();
    const holder = openCodemapDatabase(indexOf(main));
    try {
      holder.query("PRAGMA locking_mode = EXCLUSIVE").get();
      holder.query("PRAGMA journal_mode = DELETE").get();
      holder.run("BEGIN EXCLUSIVE");
      const { isCopied } = await expectRowsOfFullIndex(addWorktree());
      expect(isCopied).toBe(false);
    } finally {
      holder.close();
    }
    expect(messages).toEqual([FROM_NOTHING]);
  });

  it("copies an index while it is written", async () => {
    commit(WORKSPACE_FILES);
    use(main);
    await indexProject({ quiet: true });
    const writer = openCodemapDatabase(indexOf(main));
    try {
      writer.run("PRAGMA wal_autocheckpoint = 0");
      writer.run("UPDATE files SET indexed_at = ?", [MARK_OF_SOURCE]);
      writer.run("BEGIN IMMEDIATE");
      writer.run("DELETE FROM files");
      expect((await expectRowsOfFullIndex(addWorktree())).isCopied).toBe(true);
      writer.run("ROLLBACK");
    } finally {
      writer.close();
    }
  });

  it.skipIf(!canCreateSymlinks())(
    "follows no link out of the other worktree",
    async () => {
      commit(WORKSPACE_FILES);
      await indexAsSource();
      const elsewhere = makeFolder("codemap-elsewhere-");
      const worktree = addWorktree();
      const expectNoCopy = async () => {
        const { isCopied } = await expectRowsOfFullIndex(worktree);
        expect(isCopied).toBe(false);
        expect(messages).toEqual([]);
        rmSync(join(worktree, ".codemap"), { recursive: true });
      };
      renameSync(join(main, ".codemap"), join(elsewhere, "state"));
      symlinkSync(join(elsewhere, "state"), join(main, ".codemap"));
      await expectNoCopy();
      rmSync(join(main, ".codemap"));
      mkdirSync(join(main, ".codemap"));
      symlinkSync(join(elsewhere, "state", "index.db"), indexOf(main));
      await expectNoCopy();
      rmSync(indexOf(main));
      cpSync(join(elsewhere, "state", "index.db"), indexOf(main));
      writeFileSync(join(elsewhere, "wal"), "");
      symlinkSync(join(elsewhere, "wal"), `${indexOf(main)}-wal`);
      await expectNoCopy();
    },
  );

  it.skipIf(process.getuid === undefined)(
    "takes no index of another user",
    async () => {
      commit(WORKSPACE_FILES);
      await indexAsSource();
      const own = process.getuid!();
      const spy = spyOn(process, "getuid").mockReturnValue(own + 1);
      try {
        const { isCopied } = await expectRowsOfFullIndex(addWorktree());
        expect(isCopied).toBe(false);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "asks Git for the worktrees only while there is no index",
    async () => {
      commit(WORKSPACE_FILES);
      const log = join(makeFolder("codemap-git-log-"), "log");
      const restore = replaceGit("*worktree*", `echo "$*" >> '${log}'`);
      try {
        await indexAsSource();
        expect(readFileSync(log, "utf8")).toBe("worktree list --porcelain\n");
        rmSync(log);
        commit({ "app/late.ts": "export const late = 1;" });
        await refreshStaleIndex();
        await indexProject({ quiet: true });
        expect(existsSync(log)).toBe(false);
      } finally {
        restore();
      }
      expect(messages).toEqual([]);
    },
  );
});

it("an unfinished index with a saved baseline is not replaced by a copy", async () => {
  commit(WORKSPACE_FILES);
  const worktree = addWorktree();
  use(worktree);
  await indexProject({ mode: "files", files: ["app/use.ts"], quiet: true });
  withIndex((db) =>
    upsertQueryBaseline(db, {
      name: "saved",
      recipe_id: null,
      sql: "SELECT 1",
      rows_json: "[]",
      row_count: 0,
      git_ref: null,
      created_at: 1,
    }),
  );
  await indexAsSource();
  messages = [];

  const { isCopied, rows } = await expectRowsOfFullIndex(worktree);
  expect(isCopied).toBe(false);
  expect(rows.query_baselines).toHaveLength(1);
  expect(messages).toEqual([]);
});

describe("a project folder that was copied or moved with its index", () => {
  it.each([
    [
      "a copy",
      (from: string, to: string) => cpSync(from, to, { recursive: true }),
    ],
    ["a moved one", renameSync],
  ])("updates the index in %s, and keeps what was recorded", async (_, put) => {
    commit({ "a.ts": 'import "./dist/out.js";' });
    writeProjectFiles(main, { "dist/out.js": "" });
    await indexAsSource();
    withIndex((db) =>
      db.run("INSERT INTO recipe_recency VALUES ('fan-in', 1, 1)"),
    );
    const folder = join(makeFolder("codemap-moved-"), "project");
    put(main, folder);
    rmSync(join(folder, "dist"), { recursive: true });

    const { isCopied, rows } = await expectRowsOfFullIndex(folder);
    expect(isCopied).toBe(true);
    expect(rows.imports).toEqual([
      expect.stringContaining("resolved_path=null"),
    ]);
    expect(rows.recipe_recency).toHaveLength(1);
    expect(messages).toEqual([]);
  });

  it("indexes all files again when a command names only some of them", async () => {
    commit({ "a.ts": "export const a = 1;", "b.ts": "export const b = 1;" });
    await indexAsSource();
    const folder = join(makeFolder("codemap-moved-"), "project");
    renameSync(main, folder);
    use(folder);
    const { mode } = await indexProject({
      mode: "files",
      files: ["a.ts"],
      quiet: true,
    });
    expect(mode).toBe("full");
    expect(isCopied()).toBe(false);
  });
});
