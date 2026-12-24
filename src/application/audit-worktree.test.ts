import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { closeEphemeralDatabase, createTables } from "../db";
import type { CodemapDatabase } from "../db";
import { initCodemap, resetCodemapForTest } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { tempDirs } from "../test-helpers/temp-dirs";
import { runAuditFromRef } from "./audit-engine";
import {
  _wipeCacheForTests,
  gitSpawnEnv,
  isGitRepo,
  lookupCacheEntry,
  populateWorktree,
  resolveMergeBase,
  resolveSha,
  withWorktreeSnapshot,
} from "./audit-worktree";

const tempDir = tempDirs();

// Production `audit-worktree.ts` already strips GIT_* env vars on its
// own git spawns; the fixture-side helpers below mirror that for the
// `git init` / `git commit` calls used to set up the repo.
let projectRoot: string;
let baseSha: string;
let headSha: string;

function fixtureEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k.startsWith("HUSKY")) continue;
    e[k] = v;
  }
  e.GIT_AUTHOR_DATE = "2026-01-01T00:00:00Z";
  e.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
  return e;
}

function git(args: string[]): void {
  const r = spawnSync("git", args, {
    cwd: projectRoot,
    env: fixtureEnv(),
  });
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
    );
  }
}

function commitFiles(message: string, files: Record<string, string>): string {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(projectRoot, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  git(["add", "."]);
  const commit = spawnSync("git", ["commit", "-m", message, "--no-gpg-sign"], {
    cwd: projectRoot,
    env: fixtureEnv(),
  });
  if (commit.status !== 0) {
    throw new Error(`git commit failed: ${commit.stderr.toString().trim()}`);
  }
  const sha = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: projectRoot,
    env: fixtureEnv(),
  })
    .stdout.toString()
    .trim();
  return sha;
}

beforeEach(() => {
  projectRoot = tempDir("audit-base-");
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  git(["config", "commit.gpgsign", "false"]);

  baseSha = commitFiles("base", {
    "src/a.ts": "export const a = 1;\n",
  });
  rmSync(join(projectRoot, "src", "a.ts"));
  headSha = commitFiles("head", {
    "src/b.ts": "export const b = 2;\n",
  });
});

describe("gitSpawnEnv", () => {
  it("strips GIT_* variables inherited from an outer git operation", () => {
    const saved = { ...process.env };
    process.env.GIT_DIR = "/elsewhere/.git";
    process.env.GIT_INDEX_FILE = "/elsewhere/index";
    try {
      const env = gitSpawnEnv();
      expect(env.GIT_DIR).toBeUndefined();
      expect(env.GIT_INDEX_FILE).toBeUndefined();
      expect(env.LC_ALL).toBe("C");
      expect(env.LANG).toBe("C");
    } finally {
      for (const key of ["GIT_DIR", "GIT_INDEX_FILE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});

describe("ephemeral mode", () => {
  it("populateWorktree refuses instead of creating an audit cache", async () => {
    initCodemap(resolveCodemapConfig(projectRoot, {}, { ephemeral: true }));
    try {
      const populated = await populateWorktree({
        projectRoot,
        sha: baseSha,
        reindex: async () => {
          throw new Error("reindex must not run in ephemeral mode");
        },
      });
      expect(populated).toMatchObject({ code: "ephemeral-refused" });
      expect(existsSync(join(projectRoot, ".codemap", "audit-cache"))).toBe(
        false,
      );
    } finally {
      resetCodemapForTest();
      closeEphemeralDatabase();
    }
  });

  it("refuses a snapshot read on a cache hit instead of creating an audit cache", async () => {
    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async (worktreePath) => {
        const db = openCodemapDatabase(
          join(worktreePath, ".codemap", "index.db"),
        );
        createTables(db);
        db.close();
      },
    });
    initCodemap(resolveCodemapConfig(projectRoot, {}, { ephemeral: true }));
    try {
      let used = false;
      const result = await withWorktreeSnapshot(
        { projectRoot, sha: baseSha, reindex: async () => {} },
        () => {
          used = true;
        },
      );
      expect(result).toMatchObject({ code: "ephemeral-refused" });
      expect(used).toBe(false);
    } finally {
      resetCodemapForTest();
      closeEphemeralDatabase();
    }
  });
});

describe("isGitRepo", () => {
  it("returns true for a git-initialised dir", () => {
    expect(isGitRepo(projectRoot)).toBe(true);
  });
  it("returns false for a non-git dir", () => {
    const plain = mkdtempSync(join(tmpdir(), "non-git-"));
    try {
      expect(isGitRepo(plain)).toBe(false);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("resolveSha", () => {
  it("resolves a branch ref to its tip sha", () => {
    const r = resolveSha("HEAD", projectRoot);
    expect(r).toEqual({ sha: headSha });
  });

  it("resolves HEAD~1 to the base sha", () => {
    const r = resolveSha("HEAD~1", projectRoot);
    expect(r).toEqual({ sha: baseSha });
  });

  it("returns ref-unresolved for bogus refs", () => {
    const r = resolveSha("definitely-not-a-real-ref", projectRoot);
    expect(r).toMatchObject({ code: "ref-unresolved" });
    if ("error" in r) expect(r.error).not.toContain("shallow");
  });

  it("names shallow history when the merge base is beyond the shallow boundary", () => {
    git(["checkout", "-q", "-b", "side", baseSha]);
    try {
      commitFiles("side", { "src/side.ts": "export const s = 1;\n" });
    } finally {
      git(["checkout", "-q", "main"]);
    }
    const shallow = mkdtempSync(join(tmpdir(), "shallow-mb-"));
    try {
      const clone = spawnSync(
        "git",
        ["clone", "--quiet", "--depth", "1", `file://${projectRoot}`, shallow],
        { env: fixtureEnv(), encoding: "utf8" },
      );
      expect(clone.status).toBe(0);
      const fetch = spawnSync(
        "git",
        ["fetch", "--quiet", "--depth", "1", "origin", "side"],
        { cwd: shallow, env: fixtureEnv(), encoding: "utf8" },
      );
      expect(fetch.status).toBe(0);
      const r = resolveMergeBase("FETCH_HEAD", shallow);
      expect(r).toMatchObject({ code: "ref-unresolved" });
      if ("error" in r) {
        expect(r.error).toContain("merge base");
        expect(r.error).toContain("shallow");
        expect(r.error).toContain("git fetch --unshallow");
      }
    } finally {
      rmSync(shallow, { recursive: true, force: true });
      git(["branch", "-D", "side"]);
    }
  });

  it("omits the shallow hint in a full clone", () => {
    const r = resolveMergeBase("definitely-not-a-real-ref", projectRoot);
    expect(r).toMatchObject({ code: "ref-unresolved" });
    if ("error" in r) expect(r.error).not.toContain("shallow");
  });

  it("names shallow history and the fetch fix for refs it cannot reach", () => {
    const shallow = mkdtempSync(join(tmpdir(), "shallow-clone-"));
    try {
      const clone = spawnSync(
        "git",
        ["clone", "--quiet", "--depth", "1", `file://${projectRoot}`, shallow],
        { env: fixtureEnv(), encoding: "utf8" },
      );
      expect(clone.status).toBe(0);
      const r = resolveSha("HEAD~1", shallow);
      expect(r).toMatchObject({ code: "ref-unresolved" });
      if ("error" in r) {
        expect(r.error).toContain("shallow");
        expect(r.error).toContain("git fetch --unshallow");
      }
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
  });

  it("returns not-git-repo for non-git dirs", () => {
    const plain = mkdtempSync(join(tmpdir(), "non-git-"));
    try {
      const r = resolveSha("HEAD", plain);
      expect(r).toMatchObject({ code: "not-git-repo" });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("populateWorktree + lookupCacheEntry", () => {
  it("populates a fresh cache entry then hits on lookup", async () => {
    const populated = await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async (worktreePath) => {
        const db = openCodemapDatabase(
          join(worktreePath, ".codemap", "index.db"),
        );
        createTables(db);
        db.close();
      },
    });
    expect(populated).toMatchObject({ sha: baseSha });
    expect(existsSync((populated as { dbPath: string }).dbPath)).toBe(true);

    const hit = lookupCacheEntry(baseSha, { projectRoot });
    expect(hit).toMatchObject({ sha: baseSha });
    expect(hit?.dbPath).toBe((populated as { dbPath: string }).dbPath);
  });

  it("doesn't reuse a base that another index version cached", async () => {
    const old = join(projectRoot, ".codemap/audit-cache", baseSha, ".codemap");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "index.db"), "");

    expect(lookupCacheEntry(baseSha, { projectRoot })).toBeUndefined();
  });

  it("cache entry is a plain tree — no `.git` artifact and no registered worktree", async () => {
    const populated = await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async (worktreePath) => {
        const db = openCodemapDatabase(
          join(worktreePath, ".codemap", "index.db"),
        );
        createTables(db);
        db.close();
      },
    });
    expect(populated).toMatchObject({ sha: baseSha });
    const worktreePath = (populated as { worktreePath: string }).worktreePath;
    expect(existsSync(join(worktreePath, ".git"))).toBe(false);
    const list = spawnSync("git", ["worktree", "list", "--porcelain"], {
      cwd: projectRoot,
      env: fixtureEnv(),
    });
    expect(list.status).toBe(0);
    expect(list.stdout.toString()).not.toContain(worktreePath);
  });

  it("passes the resolved sha to the reindex callback", async () => {
    let seenCommit: string | undefined;
    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async (worktreePath, commit) => {
        seenCommit = commit;
        const db = openCodemapDatabase(
          join(worktreePath, ".codemap", "index.db"),
        );
        createTables(db);
        db.close();
      },
    });
    expect(seenCommit).toBe(baseSha);
  });

  it("cache hit short-circuits — second populate would reindex but lookup returns first", async () => {
    let reindexCalls = 0;
    const reindex = async (wp: string) => {
      reindexCalls += 1;
      const db = openCodemapDatabase(join(wp, ".codemap", "index.db"));
      createTables(db);
      db.close();
    };
    await populateWorktree({ projectRoot, sha: baseSha, reindex });
    expect(reindexCalls).toBe(1);

    const hit = lookupCacheEntry(baseSha, { projectRoot });
    expect(hit).not.toBeUndefined();
    expect(reindexCalls).toBe(1);
  });

  it("cleans up temp dir on reindex failure (no .tmp.* leftover)", async () => {
    const populated = await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async () => {
        throw new Error("simulated reindex failure");
      },
    });
    expect(populated).toMatchObject({ code: "reindex-failed" });

    const cacheRoot = join(projectRoot, ".codemap/audit-cache");
    if (existsSync(cacheRoot)) {
      const { readdirSync } = await import("node:fs");
      const entries = readdirSync(cacheRoot);
      const tmps = entries.filter((e) => e.startsWith(".tmp."));
      expect(tmps).toEqual([]);
    }
  });

  it("removes the temp dir of a run that was stopped, keeps a running one's", async () => {
    const stopped = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await stopped.exited;
    const cacheRoot = join(projectRoot, ".codemap/audit-cache");
    const orphan = `.tmp.${headSha}.${stopped.pid}.1.x`;
    const running = `.tmp.${headSha}.${process.pid}.1.x`;
    const unknown = ".tmp.of-something-else";
    mkdirSync(join(cacheRoot, orphan), { recursive: true });
    mkdirSync(join(cacheRoot, unknown));
    mkdirSync(join(cacheRoot, running));

    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async () => {},
    });

    expect(existsSync(join(cacheRoot, orphan))).toBe(false);
    expect(existsSync(join(cacheRoot, unknown))).toBe(true);
    expect(existsSync(join(cacheRoot, running))).toBe(true);
  });

  it("eviction does not delete the freshly-populated entry (protectPath)", async () => {
    const populated = await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async (worktreePath) => {
        const db = openCodemapDatabase(
          join(worktreePath, ".codemap", "index.db"),
        );
        createTables(db);
        db.close();
        const big = join(worktreePath, "big.bin");
        writeFileSync(big, "");
        truncateSync(big, 501 * 1024 * 1024);
      },
    });
    expect(populated).toMatchObject({ sha: baseSha });
    expect(lookupCacheEntry(baseSha, { projectRoot })).toMatchObject({
      sha: baseSha,
    });
  });

  it("returns ref-unresolved-shaped error for bogus shas (worktree add fails)", async () => {
    const r = await populateWorktree({
      projectRoot,
      sha: "0000000000000000000000000000000000000000",
      reindex: async () => {},
    });
    expect(r).toMatchObject({ code: "worktree-add-failed" });
  });
});

describe("runAuditFromRef — end-to-end against a fixture repo", () => {
  async function fakeReindex(worktreePath: string): Promise<void> {
    const dbPath = join(worktreePath, ".codemap", "index.db");
    const db = openCodemapDatabase(dbPath);
    try {
      createTables(db);
      const { readdirSync } = await import("node:fs");
      const srcDir = join(worktreePath, "src");
      if (existsSync(srcDir)) {
        for (const f of readdirSync(srcDir)) {
          if (f.endsWith(".ts")) {
            db.run(
              `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
               VALUES (?, 'h', 0, 1, 'ts', 0, 0)`,
              [`src/${f}`],
            );
          }
        }
      }
    } finally {
      db.close();
    }
  }

  let liveDb: CodemapDatabase | undefined;

  beforeEach(() => {
    liveDb = openCodemapDatabase(":memory:");
    createTables(liveDb);
    db().run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/b.ts', 'h', 0, 1, 'ts', 0, 0)`,
    );
    db().run(
      `INSERT INTO dependencies (from_path, to_path) VALUES ('src/b.ts', 'src/lib.ts')`,
    );
  });

  afterEach(() => {
    liveDb?.close();
    liveDb = undefined;
    _wipeCacheForTests(projectRoot);
  });

  function db(): CodemapDatabase {
    if (!liveDb) throw new Error("liveDb not initialized");
    return liveDb;
  }

  it("returns the full envelope with base.source: 'ref' for each delta", async () => {
    const env = await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot,
      reindex: fakeReindex,
    });
    expect("error" in env).toBe(false);
    if ("error" in env) return;
    expect(env.deltas.files).toBeDefined();
    expect(env.deltas.files!.base).toMatchObject({
      source: "ref",
      ref: "HEAD~1",
      sha: baseSha,
    });
    expect(env.deltas.files!.added).toEqual([
      { path: "src/b.ts", attribution: "introduced" },
    ]);
    expect(env.deltas.files!.removed).toEqual([{ path: "src/a.ts" }]);
    expect(env.deltas.dependencies!.added).toEqual([
      {
        from_path: "src/b.ts",
        to_path: "src/lib.ts",
        attribution: "introduced",
      },
    ]);
  });

  it("non-git project errors cleanly", async () => {
    const plain = mkdtempSync(join(tmpdir(), "non-git-"));
    try {
      const env = await runAuditFromRef({
        db: db(),
        ref: "HEAD~1",
        projectRoot: plain,
        reindex: fakeReindex,
      });
      expect(env).toMatchObject({
        error: "codemap audit: --base requires a git repository.",
      });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("bogus ref errors cleanly", async () => {
    const env = await runAuditFromRef({
      db: db(),
      ref: "no-such-ref-xyz",
      projectRoot,
      reindex: fakeReindex,
    });
    expect(env).toMatchObject({
      error: expect.stringContaining(`cannot resolve "no-such-ref-xyz"`),
    });
  });

  it("second run hits the cache (reindex called once total)", async () => {
    let reindexCalls = 0;
    const countingReindex = async (wp: string) => {
      reindexCalls += 1;
      await fakeReindex(wp);
    };
    await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot,
      reindex: countingReindex,
    });
    await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot,
      reindex: countingReindex,
    });
    expect(reindexCalls).toBe(1);
  });

  it("reads a cache hit before a concurrent ref can evict it", async () => {
    const cached = await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: fakeReindex,
    });
    if ("error" in cached) throw new Error(cached.error);

    for (let i = 0; i < 5; i += 1) {
      mkdirSync(join(cached.worktreePath, "..", `filler-${i}`));
    }
    utimesSync(cached.worktreePath, 0, 0);

    const ready = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    const population = populateWorktree({
      projectRoot,
      sha: headSha,
      reindex: (worktreePath) => {
        void fakeReindex(worktreePath).then(ready.resolve, ready.reject);
        return publish.promise;
      },
    });
    await ready.promise;

    publish.resolve();
    const [result, populated] = await Promise.all([
      runAuditFromRef({
        db: db(),
        ref: baseSha,
        projectRoot,
        reindex: fakeReindex,
      }),
      population,
    ]);

    expect(populated).toMatchObject({ sha: headSha });
    expect(existsSync(cached.dbPath)).toBe(false);
    expect(result).toMatchObject({
      deltas: { files: { removed: [{ path: "src/a.ts" }] } },
    });
  });

  it("per-delta override uses query_baselines for that delta only", async () => {
    db().run(
      `INSERT INTO query_baselines (name, recipe_id, sql, rows_json, row_count, git_ref, created_at)
       VALUES ('pr-files', NULL, 'SELECT path FROM files', '[]', 0, 'abc', 1700000000000)`,
    );
    const env = await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot,
      perDeltaOverrides: { files: "pr-files" },
      reindex: fakeReindex,
    });
    expect("error" in env).toBe(false);
    if ("error" in env) return;
    expect(env.deltas.files!.base).toMatchObject({
      source: "baseline",
      name: "pr-files",
    });
    expect(env.deltas.files!.added).toEqual([{ path: "src/b.ts" }]);
    for (const row of env.deltas.files!.added) {
      expect(row).not.toHaveProperty("attribution");
    }
    expect(env.deltas.dependencies?.base.source).toBe("ref");
    expect(env.deltas.deprecated?.base.source).toBe("ref");
  });
});

describe("runAuditFromRef — deprecated attribution", () => {
  let depProjectRoot: string;

  function insertDeprecated(
    db: CodemapDatabase,
    name: string,
    filePath: string,
  ): void {
    db.run(
      `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
       VALUES (?, ?, 'function', 1, 1, ?, '@deprecated')`,
      [filePath, name, `function ${name}()`],
    );
  }

  async function seedDeprecatedReindex(worktreePath: string): Promise<void> {
    const dbPath = join(worktreePath, ".codemap", "index.db");
    const db = openCodemapDatabase(dbPath);
    try {
      createTables(db);
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES ('src/a.ts', 'h', 0, 1, 'ts', 0, 0)`,
      );
      insertDeprecated(db, "legacyFn", "src/a.ts");
    } finally {
      db.close();
    }
  }

  let liveDb: CodemapDatabase | undefined;

  beforeEach(() => {
    depProjectRoot = mkdtempSync(join(tmpdir(), "audit-dep-"));
    projectRoot = depProjectRoot;
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["config", "commit.gpgsign", "false"]);

    commitFiles("base", {
      "src/a.ts": "/** @deprecated */\nexport function legacyFn() {}\n",
    });
    commitFiles("head", {
      "src/b.ts": "/** @deprecated */\nexport function newFn() {}\n",
    });

    liveDb = openCodemapDatabase(":memory:");
    createTables(liveDb);
    liveDb.run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/a.ts', 'h', 0, 1, 'ts', 0, 0), ('src/b.ts', 'h', 0, 1, 'ts', 0, 0)`,
    );
    insertDeprecated(liveDb, "legacyFn", "src/a.ts");
    insertDeprecated(liveDb, "newFn", "src/b.ts");
  });

  afterEach(() => {
    liveDb?.close();
    liveDb = undefined;
    _wipeCacheForTests(depProjectRoot);
    rmSync(depProjectRoot, { recursive: true, force: true });
  });

  function db(): CodemapDatabase {
    if (!liveDb) throw new Error("liveDb not initialized");
    return liveDb;
  }

  it("tags inherited surplus rows when finding key existed at merge base", async () => {
    insertDeprecated(liveDb!, "legacyFn", "src/a.ts");
    const env = await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot: depProjectRoot,
      reindex: seedDeprecatedReindex,
    });
    expect("error" in env).toBe(false);
    if ("error" in env) return;
    expect(env.deltas.deprecated!.added).toEqual(
      expect.arrayContaining([
        {
          name: "newFn",
          kind: "function",
          file_path: "src/b.ts",
          attribution: "introduced",
        },
        {
          name: "legacyFn",
          kind: "function",
          file_path: "src/a.ts",
          attribution: "inherited",
        },
      ]),
    );
    expect(env.deltas.deprecated!.added).toHaveLength(2);
  });

  it("tags branch-only deprecated symbols as introduced", async () => {
    const env = await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot: depProjectRoot,
      reindex: seedDeprecatedReindex,
    });
    expect("error" in env).toBe(false);
    if ("error" in env) return;
    expect(env.deltas.deprecated!.added).toEqual([
      {
        name: "newFn",
        kind: "function",
        file_path: "src/b.ts",
        attribution: "introduced",
      },
    ]);
    expect(env.deltas.deprecated!.removed).toEqual([]);
  });

  it("second run against same sha returns identical attribution (cache hit)", async () => {
    let reindexCalls = 0;
    const countingReindex = async (wp: string) => {
      reindexCalls += 1;
      await seedDeprecatedReindex(wp);
    };
    const first = await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot: depProjectRoot,
      reindex: countingReindex,
    });
    const second = await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot: depProjectRoot,
      reindex: countingReindex,
    });
    expect(reindexCalls).toBe(1);
    expect("error" in first || "error" in second).toBe(false);
    if ("error" in first || "error" in second) return;
    expect(second.deltas.deprecated!.added).toEqual(
      first.deltas.deprecated!.added,
    );
    expect(second.deltas.files!.added).toEqual(first.deltas.files!.added);
  });
});
