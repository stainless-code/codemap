import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { SCHEMA_VERSION, closeEphemeralDatabase, createTables } from "../db";
import type { CodemapDatabase } from "../db";
import { gitSpawnEnv } from "../git-env";
import { initCodemap, resetCodemapForTest } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { tempDirs } from "../test-helpers/temp-dirs";
import { runAuditFromRef } from "./audit-engine";
import {
  _wipeCacheForTests,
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

import { getCurrentCommit } from "./index-engine";

describe("gitSpawnEnv", () => {
  it("keeps an intentional GIT_DIR + GIT_WORK_TREE pair, absolutized against the spawn folder", () => {
    const saved = { ...process.env };
    process.env.GIT_DIR = ".git";
    process.env.GIT_WORK_TREE = ".";
    process.env.GIT_INDEX_FILE = "/elsewhere/index";
    try {
      const env = gitSpawnEnv("/some/project");
      expect(env.GIT_DIR).toBe(join("/some/project", ".git"));
      expect(env.GIT_WORK_TREE).toBe("/some/project");
      expect(env.GIT_INDEX_FILE).toBeUndefined();
    } finally {
      for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("drops a lone GIT_WORK_TREE", () => {
    const saved = { ...process.env };
    delete process.env.GIT_DIR;
    process.env.GIT_WORK_TREE = "/elsewhere";
    try {
      expect(gitSpawnEnv().GIT_WORK_TREE).toBeUndefined();
    } finally {
      for (const key of ["GIT_DIR", "GIT_WORK_TREE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("resolves HEAD through an intentional pair from outside the repository", () => {
    const plain = mkdtempSync(join(tmpdir(), "audit-plain-"));
    const saved = { ...process.env };
    process.env.GIT_DIR = join(projectRoot, ".git");
    process.env.GIT_WORK_TREE = projectRoot;
    try {
      expect(getCurrentCommit(plain)).toBe(headSha);
    } finally {
      for (const key of ["GIT_DIR", "GIT_WORK_TREE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("keeps caller-set author identity variables", () => {
    const saved = { ...process.env };
    process.env.GIT_AUTHOR_NAME = "CI Author";
    process.env.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
    try {
      const env = gitSpawnEnv(projectRoot);
      expect(env.GIT_AUTHOR_NAME).toBe("CI Author");
      expect(env.GIT_COMMITTER_DATE).toBe("2026-01-01T00:00:00Z");
    } finally {
      for (const key of ["GIT_AUTHOR_NAME", "GIT_COMMITTER_DATE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("keeps configuration and transport variables people pass on purpose", () => {
    const saved = { ...process.env };
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.excludesFile";
    process.env.GIT_CONFIG_VALUE_0 = "/tmp/excludes";
    process.env.GIT_CONFIG_PARAMETERS = "'core.excludesFile=/tmp/excludes'";
    process.env.GIT_SSH_COMMAND = "ssh -i key";
    process.env.GIT_TRACE = "1";
    process.env.GIT_CEILING_DIRECTORIES = "/tmp";
    try {
      const env = gitSpawnEnv(projectRoot);
      expect(env.GIT_CONFIG_COUNT).toBe("1");
      expect(env.GIT_CONFIG_KEY_0).toBe("core.excludesFile");
      expect(env.GIT_CONFIG_VALUE_0).toBe("/tmp/excludes");
      expect(env.GIT_CONFIG_PARAMETERS).toBe(
        "'core.excludesFile=/tmp/excludes'",
      );
      expect(env.GIT_SSH_COMMAND).toBe("ssh -i key");
      expect(env.GIT_TRACE).toBe("1");
      expect(env.GIT_CEILING_DIRECTORIES).toBe("/tmp");
    } finally {
      for (const key of [
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "GIT_CONFIG_PARAMETERS",
        "GIT_SSH_COMMAND",
        "GIT_TRACE",
        "GIT_CEILING_DIRECTORIES",
      ]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("strips every variable that names a repository, work tree or index", () => {
    const saved = { ...process.env };
    const names = [
      "GIT_PREFIX",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_IMPLICIT_WORK_TREE",
      "GIT_NAMESPACE",
      "GIT_SHALLOW_FILE",
      "GIT_GRAFT_FILE",
    ];
    for (const name of names) process.env[name] = "/elsewhere";
    try {
      const env = gitSpawnEnv(projectRoot);
      for (const name of names) expect(env[name]).toBeUndefined();
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });

  it("keeps the caller's language when forceLocale is off", () => {
    const saved = { ...process.env };
    process.env.LANG = "xx_TEST";
    process.env.LC_ALL = "xx_TEST";
    try {
      const env = gitSpawnEnv(projectRoot, { forceLocale: false });
      expect(env.LANG).toBe("xx_TEST");
      expect(env.LC_ALL).toBe("xx_TEST");
      expect(gitSpawnEnv(projectRoot).LANG).toBe("C");
    } finally {
      for (const key of ["LANG", "LC_ALL"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("ignores an inherited pair when discovery from the folder finds a repository", () => {
    const saved = { ...process.env };
    process.env.GIT_DIR = "/elsewhere/.git";
    process.env.GIT_WORK_TREE = "/elsewhere";
    try {
      const env = gitSpawnEnv(projectRoot);
      expect(env.GIT_DIR).toBeUndefined();
      expect(env.GIT_WORK_TREE).toBeUndefined();
    } finally {
      for (const key of ["GIT_DIR", "GIT_WORK_TREE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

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

  it("keys a root project's entry by schema and sha alone", async () => {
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
    expect(worktreePath.split(/[\\/]/).at(-1)).toMatch(
      /^v\d+\.3-[0-9a-f]{40}$/,
    );
  });

  async function fakeReindex(worktreePath: string): Promise<void> {
    const db = openCodemapDatabase(join(worktreePath, ".codemap", "index.db"));
    createTables(db);
    db.close();
  }

  it("ignores and sweeps an entry left by the old layout name", async () => {
    const oldEntry = join(
      projectRoot,
      ".codemap",
      "audit-cache",
      `v${SCHEMA_VERSION}-${baseSha}`,
    );
    mkdirSync(join(oldEntry, ".codemap"), { recursive: true });
    writeFileSync(join(oldEntry, ".codemap", "index.db"), "");

    expect(lookupCacheEntry(baseSha, { projectRoot })).toBeUndefined();
    const populated = await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: fakeReindex,
    });
    expect(populated).toMatchObject({ sha: baseSha });
    expect(existsSync(oldEntry)).toBe(false);
    expect(lookupCacheEntry(baseSha, { projectRoot })).toMatchObject({
      sha: baseSha,
    });
  });

  it("misses the cache when node_modules appears or disappears after populate", async () => {
    const modules = join(projectRoot, "node_modules");
    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: fakeReindex,
    });
    expect(lookupCacheEntry(baseSha, { projectRoot })).toMatchObject({
      sha: baseSha,
    });

    mkdirSync(join(modules, "some-lib"), { recursive: true });
    writeFileSync(join(modules, "some-lib", "package.json"), "{}\n");
    expect(lookupCacheEntry(baseSha, { projectRoot })).toBeUndefined();

    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: fakeReindex,
    });
    expect(lookupCacheEntry(baseSha, { projectRoot })).toMatchObject({
      sha: baseSha,
    });

    rmSync(modules, { recursive: true, force: true });
    expect(lookupCacheEntry(baseSha, { projectRoot })).toBeUndefined();
  });

  it("keeps the hit when a hidden folder appears in node_modules", async () => {
    const modules = join(projectRoot, "node_modules");
    mkdirSync(join(modules, "some-lib"), { recursive: true });
    writeFileSync(join(modules, "some-lib", "package.json"), "{}\n");
    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: fakeReindex,
    });
    expect(lookupCacheEntry(baseSha, { projectRoot })).toMatchObject({
      sha: baseSha,
    });

    mkdirSync(join(modules, ".cache"), { recursive: true });
    writeFileSync(join(modules, ".cache", "x.bin"), "x");
    writeFileSync(join(modules, ".package-lock.json"), "{}\n");
    expect(lookupCacheEntry(baseSha, { projectRoot })).toMatchObject({
      sha: baseSha,
    });
  });

  it("never deletes through links when an entry is wiped", async () => {
    const sentinel = mkdtempSync(join(tmpdir(), "audit-sentinel-"));
    writeFileSync(join(sentinel, "keep.txt"), "keep\n");
    const modules = join(projectRoot, "node_modules");
    mkdirSync(modules, { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(sentinel, join(modules, "outside-lib"), linkType);
    const wsDir = join(projectRoot, "packages", "ws");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "package.json"), "{}\n");
    symlinkSync(wsDir, join(modules, "ws-lib"), linkType);
    try {
      const populated = await populateWorktree({
        projectRoot,
        sha: baseSha,
        reindex: fakeReindex,
      });
      expect(populated).toMatchObject({ sha: baseSha });
      const worktreePath = (populated as { worktreePath: string }).worktreePath;
      expect(
        existsSync(join(worktreePath, "node_modules", "outside-lib")),
      ).toBe(true);
      _wipeCacheForTests(projectRoot);
      expect(existsSync(join(sentinel, "keep.txt"))).toBe(true);
      expect(existsSync(join(wsDir, "package.json"))).toBe(true);
    } finally {
      rmSync(sentinel, { recursive: true, force: true });
    }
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
    if ("error" in r) expect(r.error).toContain("git read-tree failed");
  });
});

describe("snapshot extraction via a temporary index", () => {
  async function fakeReindex(worktreePath: string): Promise<void> {
    const db = openCodemapDatabase(join(worktreePath, ".codemap", "index.db"));
    createTables(db);
    db.close();
  }

  function cacheNames(): string[] {
    const cacheRoot = join(projectRoot, ".codemap", "audit-cache");
    return existsSync(cacheRoot) ? readdirSync(cacheRoot) : [];
  }

  it("leaves the user's index untouched and works while index.lock exists", async () => {
    const indexFile = join(projectRoot, ".git", "index");
    const before = readFileSync(indexFile);
    const lockFile = join(projectRoot, ".git", "index.lock");
    writeFileSync(lockFile, "");
    try {
      const populated = await populateWorktree({
        projectRoot,
        sha: baseSha,
        reindex: fakeReindex,
      });
      expect(populated).toMatchObject({ sha: baseSha });
      expect(readFileSync(indexFile).equals(before)).toBe(true);
      expect(cacheNames().filter((n) => n.startsWith(".tmp."))).toEqual([]);
    } finally {
      rmSync(lockFile, { force: true });
    }
  });

  it("two concurrent populates of the same sha both succeed", async () => {
    const [a, b] = await Promise.all([
      populateWorktree({ projectRoot, sha: baseSha, reindex: fakeReindex }),
      populateWorktree({ projectRoot, sha: baseSha, reindex: fakeReindex }),
    ]);
    expect(a).toMatchObject({ sha: baseSha });
    expect(b).toMatchObject({ sha: baseSha });
    expect(cacheNames().filter((n) => n.startsWith(".tmp."))).toEqual([]);
  });

  it("removes the temporary index when reindex fails", async () => {
    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: async () => {
        throw new Error("boom");
      },
    });
    expect(cacheNames().filter((n) => n.startsWith(".tmp."))).toEqual([]);
  });

  it("sweeps a stopped run's temporary index and lock files", async () => {
    const stopped = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await stopped.exited;
    const cacheRoot = join(projectRoot, ".codemap", "audit-cache");
    mkdirSync(cacheRoot, { recursive: true });
    const orphanIndex = `.tmp.${headSha}.${stopped.pid}.1.x.index`;
    writeFileSync(join(cacheRoot, orphanIndex), "stale");
    writeFileSync(join(cacheRoot, `${orphanIndex}.lock`), "stale");

    await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: fakeReindex,
    });

    expect(existsSync(join(cacheRoot, orphanIndex))).toBe(false);
    expect(existsSync(join(cacheRoot, `${orphanIndex}.lock`))).toBe(false);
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

describe("project in a subfolder of its repository", () => {
  let repoRoot: string;
  let pkgRoot: string;
  let emptyBaseSha: string;
  let pkgBaseSha: string;
  let liveDb: CodemapDatabase | undefined;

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
      if (existsSync(join(worktreePath, "src", "a.ts"))) {
        insertDeprecated(db, "legacyFn", "src/a.ts");
      }
    } finally {
      db.close();
    }
  }

  function db(): CodemapDatabase {
    if (!liveDb) throw new Error("liveDb not initialized");
    return liveDb;
  }

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), "audit-subfolder-"));
    projectRoot = repoRoot;
    pkgRoot = join(repoRoot, "packages", "app");
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["config", "commit.gpgsign", "false"]);

    emptyBaseSha = commitFiles("root only", { "other.txt": "other\n" });
    pkgBaseSha = commitFiles("base", {
      "tsconfig.base.json": '{"compilerOptions":{}}\n',
      "packages/app/tsconfig.json":
        '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
      "packages/app/src/a.ts": "export const a = 1;\n",
      "packages/app/src/c.ts": "export const c = 3;\n",
    });
    rmSync(join(pkgRoot, "src", "c.ts"));
    headSha = commitFiles("head", {
      "packages/app/src/b.ts": "export const b = 2;\n",
    });

    liveDb = openCodemapDatabase(":memory:");
    createTables(liveDb);
    liveDb.run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/a.ts', 'h', 0, 1, 'ts', 0, 0), ('src/b.ts', 'h', 0, 1, 'ts', 0, 0)`,
    );
    insertDeprecated(liveDb, "legacyFn", "src/a.ts");
    insertDeprecated(liveDb, "legacyFn", "src/a.ts");
    insertDeprecated(liveDb, "newFn", "src/b.ts");
  });

  afterEach(() => {
    liveDb?.close();
    liveDb = undefined;
    _wipeCacheForTests(pkgRoot);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("resolves refs and the merge base from the subfolder", () => {
    expect(isGitRepo(pkgRoot)).toBe(true);
    expect(isGitRepo(join(pkgRoot, "src"))).toBe(true);
    expect(resolveSha("HEAD~1", pkgRoot)).toEqual({ sha: pkgBaseSha });
    expect(resolveMergeBase("HEAD~1", pkgRoot)).toEqual({ sha: pkgBaseSha });
    expect(resolveSha("HEAD", join(pkgRoot, "src"))).toEqual({ sha: headSha });
  });

  it("packs only the project folder, with paths relative to it", async () => {
    const seen: Record<string, boolean> = {};
    const populated = await populateWorktree({
      projectRoot: pkgRoot,
      sha: pkgBaseSha,
      reindex: async (worktreePath) => {
        seen.hasA = existsSync(join(worktreePath, "src", "a.ts"));
        seen.hasOther = existsSync(join(worktreePath, "other.txt"));
        seen.hasPackagesPrefix = existsSync(join(worktreePath, "packages"));
        await fakeReindex(worktreePath);
      },
    });
    expect(populated).toMatchObject({ sha: pkgBaseSha });
    expect(seen).toEqual({
      hasA: true,
      hasOther: false,
      hasPackagesPrefix: false,
    });
    const worktreePath = (populated as { worktreePath: string }).worktreePath;
    expect(worktreePath.endsWith(join("packages", "app"))).toBe(true);
    const entryRoot = join(worktreePath, "..", "..");
    expect(existsSync(join(entryRoot, "tsconfig.base.json"))).toBe(true);
    expect(existsSync(join(entryRoot, "other.txt"))).toBe(false);
    expect(
      existsSync(join(worktreePath, "..", "..", "tsconfig.base.json")),
    ).toBe(true);
    expect(
      lookupCacheEntry(pkgBaseSha, { projectRoot: pkgRoot }),
    ).toMatchObject({
      sha: pkgBaseSha,
    });
    expect(existsSync(join(repoRoot, ".codemap", "audit-cache"))).toBe(false);
  });

  it("treats a base where the project folder did not exist yet as empty", async () => {
    const env = await runAuditFromRef({
      db: db(),
      ref: emptyBaseSha,
      projectRoot: pkgRoot,
      reindex: fakeReindex,
    });
    expect("error" in env).toBe(false);
    if ("error" in env) return;
    expect(env.deltas.files!.base).toMatchObject({
      source: "ref",
      sha: emptyBaseSha,
    });
    expect(env.deltas.files!.removed).toEqual([]);
    expect(env.deltas.files!.added).toHaveLength(2);
    for (const row of env.deltas.files!.added) {
      expect(row).toMatchObject({ attribution: "introduced" });
    }
    expect(env.deltas.deprecated!.added).toHaveLength(3);
    for (const row of env.deltas.deprecated!.added) {
      expect(row).toMatchObject({ attribution: "introduced" });
    }
  });

  it("diffs with project-relative paths and attribution at the base", async () => {
    const env = await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot: pkgRoot,
      reindex: fakeReindex,
    });
    expect("error" in env).toBe(false);
    if ("error" in env) return;
    expect(env.deltas.files!.base).toMatchObject({
      source: "ref",
      ref: "HEAD~1",
      sha: pkgBaseSha,
    });
    expect(env.deltas.files!.added).toEqual([
      { path: "src/b.ts", attribution: "introduced" },
    ]);
    expect(env.deltas.files!.removed).toEqual([{ path: "src/c.ts" }]);
    expect(env.deltas.deprecated!.added).toHaveLength(2);
    expect(env.deltas.deprecated!.added).toEqual(
      expect.arrayContaining([
        {
          name: "legacyFn",
          kind: "function",
          file_path: "src/a.ts",
          attribution: "inherited",
        },
        {
          name: "newFn",
          kind: "function",
          file_path: "src/b.ts",
          attribution: "introduced",
        },
      ]),
    );
    expect(
      lookupCacheEntry(pkgBaseSha, { projectRoot: pkgRoot }),
    ).toMatchObject({
      sha: pkgBaseSha,
    });
  });

  it("still audits a cached commit after the project folder is renamed", async () => {
    const first = await populateWorktree({
      projectRoot: pkgRoot,
      sha: pkgBaseSha,
      reindex: fakeReindex,
    });
    expect(first).toMatchObject({ sha: pkgBaseSha });
    const cacheRoot = join(pkgRoot, ".codemap", "audit-cache");
    expect(readdirSync(cacheRoot)).toHaveLength(1);
    expect(readdirSync(cacheRoot)[0]).toMatch(
      /^v\d+\.3-[0-9a-f]{40}-[0-9a-f]{16}$/,
    );

    const renamed = join(repoRoot, "packages", "web");
    renameSync(pkgRoot, renamed);
    const env = await runAuditFromRef({
      db: db(),
      ref: pkgBaseSha,
      projectRoot: renamed,
      reindex: fakeReindex,
    });
    expect("error" in env).toBe(false);
    if ("error" in env) return;
    expect(env.deltas.files!.added).toEqual([
      { path: "src/a.ts", attribution: "introduced" },
      { path: "src/b.ts", attribution: "introduced" },
    ]);
    expect(env.deltas.files!.removed).toEqual([]);
    expect(
      lookupCacheEntry(pkgBaseSha, { projectRoot: renamed }),
    ).toMatchObject({ sha: pkgBaseSha });
    expect(readdirSync(join(renamed, ".codemap", "audit-cache"))).toHaveLength(
      2,
    );
  });

  it("hits the cache on a second run in a subfolder", async () => {
    let reindexCalls = 0;
    const countingReindex = async (wp: string) => {
      reindexCalls += 1;
      await fakeReindex(wp);
    };
    await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot: pkgRoot,
      reindex: countingReindex,
    });
    await runAuditFromRef({
      db: db(),
      ref: "HEAD~1",
      projectRoot: pkgRoot,
      reindex: countingReindex,
    });
    expect(reindexCalls).toBe(1);
  });
});

describe("subfolder archive edge cases", () => {
  function buildRepo(
    files: Record<string, string>,
    pkgRel: string,
  ): {
    repo: string;
    project: string;
    sha: string;
  } {
    const repo = mkdtempSync(join(tmpdir(), "audit-edge-"));
    projectRoot = repo;
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["config", "commit.gpgsign", "false"]);
    const sha = commitFiles("base", files);
    return { repo, project: join(repo, pkgRel), sha };
  }

  async function fakeReindex(worktreePath: string): Promise<void> {
    const dbPath = join(worktreePath, ".codemap", "index.db");
    const db = openCodemapDatabase(dbPath);
    try {
      createTables(db);
    } finally {
      db.close();
    }
  }

  it("packs a prefix with spaces, brackets and non-ASCII letters", async () => {
    const pkg = join("packages", "app [id] ünïcode");
    const { repo, project, sha } = buildRepo(
      {
        "tsconfig.base.json": '{"compilerOptions":{}}\n',
        [join(pkg, "src", "a.ts")]: "export const a = 1;\n",
        "other.txt": "other\n",
      },
      pkg,
    );
    try {
      const seen: Record<string, boolean> = {};
      const populated = await populateWorktree({
        projectRoot: project,
        sha,
        reindex: async (worktreePath) => {
          seen.hasA = existsSync(join(worktreePath, "src", "a.ts"));
          await fakeReindex(worktreePath);
        },
      });
      expect(populated).toMatchObject({ sha });
      expect(seen.hasA).toBe(true);
      const worktreePath = (populated as { worktreePath: string }).worktreePath;
      expect(worktreePath.endsWith(pkg)).toBe(true);
      expect(
        existsSync(join(worktreePath, "..", "..", "tsconfig.base.json")),
      ).toBe(true);
      expect(existsSync(join(worktreePath, "..", "..", "other.txt"))).toBe(
        false,
      );
    } finally {
      _wipeCacheForTests(project);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("works in a subfolder repository with no JSON files at all", async () => {
    const { repo, project, sha } = buildRepo(
      {
        "packages/app/src/a.ts": "export const a = 1;\n",
        "packages/app/src/b.ts": "export const b = 2;\n",
      },
      join("packages", "app"),
    );
    try {
      const seen: Record<string, boolean> = {};
      const populated = await populateWorktree({
        projectRoot: project,
        sha,
        reindex: async (worktreePath) => {
          seen.hasA = existsSync(join(worktreePath, "src", "a.ts"));
          seen.hasB = existsSync(join(worktreePath, "src", "b.ts"));
          await fakeReindex(worktreePath);
        },
      });
      expect(populated).toMatchObject({ sha });
      expect(seen).toEqual({ hasA: true, hasB: true });
    } finally {
      _wipeCacheForTests(project);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("snapshot extraction edge cases", () => {
  function buildRepo(files: Record<string, string>): {
    repo: string;
    sha: string;
  } {
    const repo = mkdtempSync(join(tmpdir(), "audit-snap-"));
    projectRoot = repo;
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["config", "commit.gpgsign", "false"]);
    const sha = commitFiles("base", files);
    return { repo, sha };
  }

  async function fakeReindex(worktreePath: string): Promise<void> {
    const db = openCodemapDatabase(join(worktreePath, ".codemap", "index.db"));
    createTables(db);
    db.close();
  }

  it("includes export-ignore files and leaves export-subst keywords alone", async () => {
    const { repo, sha } = buildRepo({
      ".gitattributes": "ignored.ts export-ignore\nid.ts export-subst\n",
      "ignored.ts": "export const ignored = 1;\n",
      "id.ts": 'export const id = "$Id$";\n',
      "src/a.ts": "export const a = 1;\n",
    });
    try {
      let ignored = "";
      let id = "";
      const populated = await populateWorktree({
        projectRoot: repo,
        sha,
        reindex: async (worktreePath) => {
          ignored = readFileSync(join(worktreePath, "ignored.ts"), "utf8");
          id = readFileSync(join(worktreePath, "id.ts"), "utf8");
          await fakeReindex(worktreePath);
        },
      });
      expect(populated).toMatchObject({ sha });
      expect(ignored).toBe("export const ignored = 1;\n");
      expect(id).toBe('export const id = "$Id$";\n');
    } finally {
      _wipeCacheForTests(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps a line break and a leading dash in snapshot names", async () => {
    if (process.platform === "win32") return;
    const pkg = join("packages", "app");
    const { repo, sha } = buildRepo({
      "tsconfig.base.json": '{"compilerOptions":{}}\n',
      [join(pkg, "src", "-dash.ts")]: "export const dash = 1;\n",
      [join(pkg, "src", "line\nbreak.ts")]: "export const line = 1;\n",
    });
    const project = join(repo, pkg);
    try {
      const seen: Record<string, boolean> = {};
      const populated = await populateWorktree({
        projectRoot: project,
        sha,
        reindex: async (worktreePath) => {
          seen.dash = existsSync(join(worktreePath, "src", "-dash.ts"));
          seen.line = existsSync(join(worktreePath, "src", "line\nbreak.ts"));
          await fakeReindex(worktreePath);
        },
      });
      expect(populated).toMatchObject({ sha });
      expect(seen).toEqual({ dash: true, line: true });
    } finally {
      _wipeCacheForTests(project);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("extracts a symbolic link as a link", async () => {
    if (process.platform === "win32") return;
    const { repo } = buildRepo({
      "src/a.ts": "export const a = 1;\n",
    });
    try {
      symlinkSync(join("src", "a.ts"), join(repo, "link.ts"));
      git(["add", "."]);
      git(["commit", "-q", "-m", "add link", "--no-gpg-sign"]);
      const linkSha = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        env: fixtureEnv(),
      })
        .stdout.toString()
        .trim();
      const populated = await populateWorktree({
        projectRoot: repo,
        sha: linkSha,
        reindex: fakeReindex,
      });
      expect(populated).toMatchObject({ sha: linkSha });
      const worktreePath = (populated as { worktreePath: string }).worktreePath;
      const linkPath = join(worktreePath, "link.ts");
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(linkPath).split("\\").join("/")).toBe("src/a.ts");
    } finally {
      _wipeCacheForTests(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("checks out a repository with a submodule as an empty folder there", async () => {
    const sourceRepo = mkdtempSync(join(tmpdir(), "audit-snap-sub-src-"));
    const { repo } = buildRepo({
      "src/a.ts": "export const a = 1;\n",
    });
    try {
      const run = (cwd: string, args: string[]) => {
        const r = spawnSync("git", args, { cwd, env: fixtureEnv() });
        if (r.status !== 0)
          throw new Error(
            `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
          );
        return r.stdout.toString().trim();
      };
      run(sourceRepo, ["init", "-q", "-b", "main"]);
      run(sourceRepo, ["config", "user.email", "test@example.com"]);
      run(sourceRepo, ["config", "user.name", "Test"]);
      run(sourceRepo, ["config", "commit.gpgsign", "false"]);
      writeFileSync(join(sourceRepo, "s.ts"), "export const s = 1;\n");
      run(sourceRepo, ["add", "."]);
      run(sourceRepo, ["commit", "-q", "-m", "sub base", "--no-gpg-sign"]);

      git([
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sourceRepo,
        join("vendor", "sub"),
      ]);
      git(["commit", "-q", "-m", "add submodule", "--no-gpg-sign"]);
      const withSubSha = run(repo, ["rev-parse", "HEAD"]);

      const populated = await populateWorktree({
        projectRoot: repo,
        sha: withSubSha,
        reindex: fakeReindex,
      });
      expect(populated).toMatchObject({ sha: withSubSha });
      const worktreePath = (populated as { worktreePath: string }).worktreePath;
      expect(existsSync(join(worktreePath, "src", "a.ts"))).toBe(true);
      expect(existsSync(join(worktreePath, "vendor", "sub"))).toBe(true);
    } finally {
      _wipeCacheForTests(repo);
      rmSync(sourceRepo, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps an LFS pointer as a pointer instead of downloading its target", async () => {
    const lfsCheck = spawnSync("git", ["lfs", "version"], {
      env: fixtureEnv(),
    });
    if (lfsCheck.status !== 0) return;
    const repo = mkdtempSync(join(tmpdir(), "audit-lfs-"));
    projectRoot = repo;
    try {
      const run = (args: string[]) => {
        const r = spawnSync("git", args, { cwd: repo, env: fixtureEnv() });
        if (r.status !== 0)
          throw new Error(
            `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
          );
        return r.stdout.toString().trim();
      };
      run(["init", "-q", "-b", "main"]);
      run(["config", "user.email", "test@example.com"]);
      run(["config", "user.name", "Test"]);
      run(["config", "commit.gpgsign", "false"]);
      const pointer =
        "version https://git-lfs.github.com/spec/v1\noid sha256:abc123\nsize 999\n";
      writeFileSync(join(repo, "big.bin"), pointer);
      writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs\n");
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      run([
        "-c",
        "filter.lfs.clean=cat",
        "-c",
        "filter.lfs.smudge=cat",
        "add",
        ".",
      ]);
      run(["commit", "-qm", "lfs pointer"]);
      const sha = run(["rev-parse", "HEAD"]);
      const install = spawnSync("git", ["lfs", "install", "--local"], {
        cwd: repo,
        env: fixtureEnv(),
      });
      if (install.status !== 0) return;

      let seen = "";
      const populated = await populateWorktree({
        projectRoot: repo,
        sha,
        reindex: async (worktreePath) => {
          seen = readFileSync(join(worktreePath, "big.bin"), "utf8");
          await fakeReindex(worktreePath);
        },
      });
      expect(populated).toMatchObject({ sha });
      expect(seen).toBe(pointer);
    } finally {
      _wipeCacheForTests(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("checks out files outside a sparse checkout's patterns too", async () => {
    const { repo, sha } = buildRepo({
      "keep/k.ts": "export const k = 1;\n",
      "drop/d.ts": "export const d = 1;\n",
    });
    try {
      git(["sparse-checkout", "init", "--cone"]);
      git(["sparse-checkout", "set", "keep"]);
      expect(existsSync(join(repo, "drop", "d.ts"))).toBe(false);

      const populated = await populateWorktree({
        projectRoot: repo,
        sha,
        reindex: fakeReindex,
      });
      expect(populated).toMatchObject({ sha });
      const worktreePath = (populated as { worktreePath: string }).worktreePath;
      expect(existsSync(join(worktreePath, "drop", "d.ts"))).toBe(true);
      expect(existsSync(join(worktreePath, "keep", "k.ts"))).toBe(true);
    } finally {
      _wipeCacheForTests(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not fail on files that differ only in case", async () => {
    const repo = mkdtempSync(join(tmpdir(), "audit-case-"));
    projectRoot = repo;
    try {
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      git(["config", "commit.gpgsign", "false"]);
      const run = (args: string[], input?: string) => {
        const r = spawnSync("git", args, {
          cwd: repo,
          env: fixtureEnv(),
          input,
        });
        if (r.status !== 0)
          throw new Error(
            `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
          );
        return r.stdout.toString().trim();
      };
      const upper = run(
        ["hash-object", "-w", "--stdin"],
        "export const upper = 1;\n",
      );
      const lower = run(
        ["hash-object", "-w", "--stdin"],
        "export const lower = 2;\n",
      );
      run(
        ["update-index", "--index-info"],
        `100644 ${upper}\tsrc/Foo.ts\n100644 ${lower}\tsrc/foo.ts\n`,
      );
      const tree = run(["write-tree"]);
      const sha = run(["commit-tree", tree, "-m", "case twins"]);
      run(["update-ref", "HEAD", sha]);

      const contents: Record<string, string> = {};
      const populated = await populateWorktree({
        projectRoot: repo,
        sha,
        reindex: async (worktreePath) => {
          contents.upper = readFileSync(
            join(worktreePath, "src", "Foo.ts"),
            "utf8",
          );
          contents.lower = readFileSync(
            join(worktreePath, "src", "foo.ts"),
            "utf8",
          );
          await fakeReindex(worktreePath);
        },
      });
      expect(populated).toMatchObject({ sha });
      if (process.platform === "linux") {
        expect(contents.upper).toContain("upper");
        expect(contents.lower).toContain("lower");
      }
    } finally {
      _wipeCacheForTests(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("checks out a path longer than 260 characters on Windows", async () => {
    if (process.platform !== "win32") return;
    const repo = mkdtempSync(join(tmpdir(), "audit-long-"));
    projectRoot = repo;
    try {
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      git(["config", "commit.gpgsign", "false"]);
      git(["config", "core.longpaths", "true"]);
      const run = (args: string[], input?: string) => {
        const r = spawnSync("git", args, {
          cwd: repo,
          env: fixtureEnv(),
          input,
        });
        if (r.status !== 0)
          throw new Error(
            `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
          );
        return r.stdout.toString().trim();
      };
      const blob = run(
        ["hash-object", "-w", "--stdin"],
        "export const deep = 1;\n",
      );
      const deepPath = `${Array.from({ length: 12 }, () => "d".repeat(24)).join(
        "/",
      )}/deep.ts`;
      run(["update-index", "--index-info"], `100644 ${blob}\t${deepPath}\n`);
      const tree = run(["write-tree"]);
      const sha = run(["commit-tree", tree, "-m", "deep"]);
      run(["update-ref", "HEAD", sha]);

      const populated = await populateWorktree({
        projectRoot: repo,
        sha,
        reindex: fakeReindex,
      });
      expect(populated).toMatchObject({ sha });
    } finally {
      _wipeCacheForTests(repo);
      try {
        rmSync(repo, { recursive: true, force: true });
      } catch {}
    }
  });
});

describe("isGitRepo in worktrees, submodules and inherited GIT_DIR", () => {
  it("finds a linked worktree from a subfolder of it", () => {
    const wtParent = mkdtempSync(join(tmpdir(), "audit-wt-"));
    const wtRoot = join(wtParent, "wt");
    try {
      git(["worktree", "add", "-q", wtRoot, "HEAD"]);
      const deep = join(wtRoot, "src");
      expect(isGitRepo(deep)).toBe(true);
      expect(resolveSha("HEAD", deep)).toEqual({ sha: headSha });
    } finally {
      rmSync(wtParent, { recursive: true, force: true });
    }
  });

  it("finds a submodule from a subfolder of it", () => {
    const sourceRepo = mkdtempSync(join(tmpdir(), "audit-sub-src-"));
    try {
      const run = (cwd: string, args: string[]) => {
        const r = spawnSync("git", args, { cwd, env: fixtureEnv() });
        if (r.status !== 0)
          throw new Error(
            `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
          );
        return r.stdout.toString().trim();
      };
      run(sourceRepo, ["init", "-q", "-b", "main"]);
      run(sourceRepo, ["config", "user.email", "test@example.com"]);
      run(sourceRepo, ["config", "user.name", "Test"]);
      run(sourceRepo, ["config", "commit.gpgsign", "false"]);
      mkdirSync(join(sourceRepo, "src"), { recursive: true });
      writeFileSync(join(sourceRepo, "src", "s.ts"), "export const s = 1;\n");
      run(sourceRepo, ["add", "."]);
      run(sourceRepo, ["commit", "-q", "-m", "sub base", "--no-gpg-sign"]);
      const subSha = run(sourceRepo, ["rev-parse", "HEAD"]);

      git([
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sourceRepo,
        join("vendor", "sub"),
      ]);
      const inner = join(projectRoot, "vendor", "sub", "src");
      expect(existsSync(join(projectRoot, "vendor", "sub", ".git"))).toBe(true);
      expect(isGitRepo(inner)).toBe(true);
      expect(resolveSha("HEAD", inner)).toEqual({ sha: subSha });
    } finally {
      rmSync(sourceRepo, { recursive: true, force: true });
    }
  });

  it("ignores a GIT_DIR inherited from an outer git operation", () => {
    const decoy = mkdtempSync(join(tmpdir(), "audit-decoy-"));
    const saved = process.env.GIT_DIR;
    try {
      const run = (cwd: string, args: string[]) => {
        const r = spawnSync("git", args, { cwd, env: fixtureEnv() });
        if (r.status !== 0)
          throw new Error(
            `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
          );
        return r.stdout.toString().trim();
      };
      run(decoy, ["init", "-q", "-b", "main"]);
      run(decoy, ["config", "user.email", "test@example.com"]);
      run(decoy, ["config", "user.name", "Test"]);
      run(decoy, ["config", "commit.gpgsign", "false"]);
      commitFilesDecoy(decoy);
      const decoySha = run(decoy, ["rev-parse", "HEAD"]);

      process.env.GIT_DIR = join(decoy, ".git");
      const inner = join(projectRoot, "src");
      expect(isGitRepo(inner)).toBe(true);
      expect(resolveSha("HEAD", inner)).toEqual({ sha: headSha });
      expect(resolveSha("HEAD", inner)).not.toEqual({ sha: decoySha });

      const plain = mkdtempSync(join(tmpdir(), "audit-plain-"));
      try {
        expect(isGitRepo(plain)).toBe(false);
        expect(resolveSha("HEAD", plain)).toMatchObject({
          code: "not-git-repo",
        });
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
      rmSync(decoy, { recursive: true, force: true });
    }
  });

  it("reports an unborn HEAD, not a missing repository, when nothing is committed yet", () => {
    const fresh = mkdtempSync(join(tmpdir(), "audit-unborn-"));
    try {
      const r = spawnSync("git", ["init", "-q", "-b", "main"], {
        cwd: fresh,
        env: fixtureEnv(),
      });
      expect(r.status).toBe(0);
      expect(isGitRepo(fresh)).toBe(true);
      const resolved = resolveSha("HEAD", fresh);
      expect(resolved).toMatchObject({ code: "ref-unresolved" });
      if ("error" in resolved) {
        expect(resolved.error).toContain(`cannot resolve "HEAD"`);
        expect(resolved.error).not.toContain("requires a git repository");
      }
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

function commitFilesDecoy(decoy: string): void {
  writeFileSync(join(decoy, "d.ts"), "export const d = 1;\n");
  const run = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: decoy, env: fixtureEnv() });
    if (r.status !== 0)
      throw new Error(
        `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
      );
  };
  run(["add", "."]);
  run(["commit", "-q", "-m", "decoy", "--no-gpg-sign"]);
}
