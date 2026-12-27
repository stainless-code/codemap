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
import { gitSpawnEnv } from "../git-env";
import { initCodemap, resetCodemapForTest } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { deterministicGitEnv } from "../test-helpers/git-repo";
import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import * as baseCache from "./base-cache";
import type { PopulateOpts } from "./base-cache";

const { isGitRepo, resolveMergeBase, resolveSha } = baseCache;

const inDefaultStateDir = <T extends { projectRoot: string }>(options: T) => ({
  ...options,
  stateDir: join(options.projectRoot, ".codemap"),
});
const lookupCacheEntry = (sha: string, options: { projectRoot: string }) =>
  baseCache.lookupCacheEntry(sha, inDefaultStateDir(options));
const populateWorktree = (options: Omit<PopulateOpts, "stateDir">) =>
  baseCache.populateWorktree(inDefaultStateDir(options));
const wipeCache = (projectRoot: string) =>
  baseCache._wipeCacheForTests(join(projectRoot, ".codemap"));

const tempDir = tempDirs();

let projectRoot: string;
let baseSha: string;
let headSha: string;

beforeEach(() => {
  projectRoot = tempDir("base-cache-");
  initGitRepository(projectRoot);

  baseSha = commitProjectFiles(projectRoot, "base", {
    "src/a.ts": "export const a = 1;\n",
  });
  rmSync(join(projectRoot, "src", "a.ts"));
  headSha = commitProjectFiles(projectRoot, "head", {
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
      expect(env.GIT_WORK_TREE).toBe(join("/some/project", "."));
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
      const result = await baseCache.withWorktreeSnapshot(
        inDefaultStateDir({
          projectRoot,
          sha: baseSha,
          reindex: async () => {},
        }),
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
    gitRun(projectRoot, "checkout", "-q", "-b", "side", baseSha);
    try {
      commitProjectFiles(projectRoot, "side", {
        "src/side.ts": "export const s = 1;\n",
      });
    } finally {
      gitRun(projectRoot, "checkout", "-q", "main");
    }
    const shallow = mkdtempSync(join(tmpdir(), "shallow-mb-"));
    try {
      const clone = spawnSync(
        "git",
        ["clone", "--quiet", "--depth", "1", `file://${projectRoot}`, shallow],
        { env: deterministicGitEnv(), encoding: "utf8" },
      );
      expect(clone.status).toBe(0);
      const fetch = spawnSync(
        "git",
        ["fetch", "--quiet", "--depth", "1", "origin", "side"],
        { cwd: shallow, env: deterministicGitEnv(), encoding: "utf8" },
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
      gitRun(projectRoot, "branch", "-D", "side");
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
        { env: deterministicGitEnv(), encoding: "utf8" },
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
      /^v\d+\.4-[0-9a-f]{40}$/,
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
      wipeCache(projectRoot);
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
      env: deterministicGitEnv(),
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
    if ("error" in r) expect(r.error).toContain("aren't in this clone");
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

async function indexPaths(worktreePath: string): Promise<void> {
  const db = openCodemapDatabase(join(worktreePath, ".codemap", "index.db"));
  try {
    createTables(db);
    const folder = join(worktreePath, "src");
    for (const name of existsSync(folder) ? readdirSync(folder) : []) {
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES (?, 'h', 0, 1, 'ts', 0, 0)`,
        [`src/${name}`],
      );
    }
  } finally {
    db.close();
  }
}

const readBasePaths = (
  root: string,
  sha: string,
  reindex: (worktreePath: string) => Promise<void> = indexPaths,
) =>
  baseCache.withWorktreeSnapshot(
    inDefaultStateDir({ projectRoot: root, sha, reindex }),
    ({ dbPath }) => {
      const db = openCodemapDatabase(dbPath);
      try {
        return db
          .query<{ path: string }>("SELECT path FROM files ORDER BY path")
          .all()
          .map(({ path }) => path);
      } finally {
        db.close();
      }
    },
  );

function countCalls(reindex: (worktreePath: string) => Promise<void>) {
  let calls = 0;
  return {
    calls: () => calls,
    reindex: (worktreePath: string) => {
      calls += 1;
      return reindex(worktreePath);
    },
  };
}

describe("withWorktreeSnapshot", () => {
  it("indexes a commit once and reads it from the cache then", async () => {
    const counted = countCalls(indexPaths);
    const read = () => readBasePaths(projectRoot, baseSha, counted.reindex);
    expect(await read()).toEqual(["src/a.ts"]);
    expect(await read()).toEqual(["src/a.ts"]);
    expect(counted.calls()).toBe(1);
  });

  it("reads a cache hit before a concurrent ref can evict it", async () => {
    const cached = await populateWorktree({
      projectRoot,
      sha: baseSha,
      reindex: indexPaths,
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
        void indexPaths(worktreePath).then(ready.resolve, ready.reject);
        return publish.promise;
      },
    });
    await ready.promise;

    publish.resolve();
    const [paths, populated] = await Promise.all([
      readBasePaths(projectRoot, baseSha),
      population,
    ]);

    expect(populated).toMatchObject({ sha: headSha });
    expect(existsSync(cached.dbPath)).toBe(false);
    expect(paths).toEqual(["src/a.ts"]);
  });
});

describe("project in a subfolder of its repository", () => {
  let repoRoot: string;
  let pkgRoot: string;
  let emptyBaseSha: string;
  let pkgBaseSha: string;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), "audit-subfolder-"));
    projectRoot = repoRoot;
    pkgRoot = join(repoRoot, "packages", "app");
    gitRun(projectRoot, "init", "-q", "-b", "main");
    gitRun(projectRoot, "config", "user.email", "test@example.com");
    gitRun(projectRoot, "config", "user.name", "Test");
    gitRun(projectRoot, "config", "commit.gpgsign", "false");

    emptyBaseSha = commitProjectFiles(projectRoot, "root only", {
      "other.txt": "other\n",
    });
    pkgBaseSha = commitProjectFiles(projectRoot, "base", {
      "tsconfig.base.json": '{"compilerOptions":{}}\n',
      "packages/app/tsconfig.json":
        '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
      "packages/app/src/a.ts": "export const a = 1;\n",
      "packages/app/src/c.ts": "export const c = 3;\n",
    });
    rmSync(join(pkgRoot, "src", "c.ts"));
    headSha = commitProjectFiles(projectRoot, "head", {
      "packages/app/src/b.ts": "export const b = 2;\n",
    });
  });

  afterEach(() => {
    wipeCache(pkgRoot);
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
        await indexPaths(worktreePath);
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
    expect(await readBasePaths(pkgRoot, emptyBaseSha)).toEqual([]);
  });

  it("still reads a cached commit after the project folder is renamed", async () => {
    expect(await readBasePaths(pkgRoot, pkgBaseSha)).toEqual([
      "src/a.ts",
      "src/c.ts",
    ]);
    const cacheRoot = join(pkgRoot, ".codemap", "audit-cache");
    expect(readdirSync(cacheRoot)).toEqual([
      expect.stringMatching(/^v\d+\.4-[0-9a-f]{40}-[0-9a-f]{16}$/),
    ]);

    const renamed = join(repoRoot, "packages", "web");
    renameSync(pkgRoot, renamed);
    expect(await readBasePaths(renamed, pkgBaseSha)).toEqual([]);
    expect(readdirSync(join(renamed, ".codemap", "audit-cache"))).toHaveLength(
      2,
    );
  });

  it("hits the cache on a second run in a subfolder", async () => {
    const counted = countCalls(indexPaths);
    await readBasePaths(pkgRoot, pkgBaseSha, counted.reindex);
    await readBasePaths(pkgRoot, pkgBaseSha, counted.reindex);
    expect(counted.calls()).toBe(1);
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
    gitRun(projectRoot, "init", "-q", "-b", "main");
    gitRun(projectRoot, "config", "user.email", "test@example.com");
    gitRun(projectRoot, "config", "user.name", "Test");
    gitRun(projectRoot, "config", "commit.gpgsign", "false");
    const sha = commitProjectFiles(projectRoot, "base", files);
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
        [join(pkg, "tsconfig.json")]:
          '{"extends":"../../tsconfig.base.json"}\n',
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
      wipeCache(project);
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
      wipeCache(project);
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
    gitRun(projectRoot, "init", "-q", "-b", "main");
    gitRun(projectRoot, "config", "user.email", "test@example.com");
    gitRun(projectRoot, "config", "user.name", "Test");
    gitRun(projectRoot, "config", "commit.gpgsign", "false");
    const sha = commitProjectFiles(projectRoot, "base", files);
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
      wipeCache(repo);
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
      wipeCache(project);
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
      gitRun(projectRoot, "add", ".");
      gitRun(projectRoot, "commit", "-q", "-m", "add link", "--no-gpg-sign");
      const linkSha = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        env: deterministicGitEnv(),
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
      wipeCache(repo);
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
        const r = spawnSync("git", args, { cwd, env: deterministicGitEnv() });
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

      gitRun(
        projectRoot,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sourceRepo,
        join("vendor", "sub"),
      );
      gitRun(
        projectRoot,
        "commit",
        "-q",
        "-m",
        "add submodule",
        "--no-gpg-sign",
      );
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
      wipeCache(repo);
      rmSync(sourceRepo, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps an LFS pointer as a pointer instead of downloading its target", async () => {
    const lfsCheck = spawnSync("git", ["lfs", "version"], {
      env: deterministicGitEnv(),
    });
    if (lfsCheck.status !== 0) return;
    const repo = mkdtempSync(join(tmpdir(), "audit-lfs-"));
    projectRoot = repo;
    try {
      const run = (args: string[]) => {
        const r = spawnSync("git", args, {
          cwd: repo,
          env: deterministicGitEnv(),
        });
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
      writeFileSync(join(repo, "big.json"), pointer);
      writeFileSync(join(repo, ".gitattributes"), "*.json filter=lfs\n");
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
        env: deterministicGitEnv(),
      });
      if (install.status !== 0) return;

      let seen = "";
      const populated = await populateWorktree({
        projectRoot: repo,
        sha,
        reindex: async (worktreePath) => {
          seen = readFileSync(join(worktreePath, "big.json"), "utf8");
          await fakeReindex(worktreePath);
        },
      });
      expect(populated).toMatchObject({ sha });
      expect(seen).toBe(pointer);
    } finally {
      wipeCache(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("checks out files outside a sparse checkout's patterns too", async () => {
    const { repo, sha } = buildRepo({
      "keep/k.ts": "export const k = 1;\n",
      "drop/d.ts": "export const d = 1;\n",
    });
    try {
      gitRun(projectRoot, "sparse-checkout", "init", "--cone");
      gitRun(projectRoot, "sparse-checkout", "set", "keep");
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
      wipeCache(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not fail on files that differ only in case", async () => {
    const repo = mkdtempSync(join(tmpdir(), "audit-case-"));
    projectRoot = repo;
    try {
      gitRun(projectRoot, "init", "-q", "-b", "main");
      gitRun(projectRoot, "config", "user.email", "test@example.com");
      gitRun(projectRoot, "config", "user.name", "Test");
      gitRun(projectRoot, "config", "commit.gpgsign", "false");
      const run = (args: string[], input?: string) => {
        const r = spawnSync("git", args, {
          cwd: repo,
          env: deterministicGitEnv(),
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
      wipeCache(repo);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("checks out a path longer than 260 characters on Windows", async () => {
    if (process.platform !== "win32") return;
    const repo = mkdtempSync(join(tmpdir(), "audit-long-"));
    projectRoot = repo;
    try {
      gitRun(projectRoot, "init", "-q", "-b", "main");
      gitRun(projectRoot, "config", "user.email", "test@example.com");
      gitRun(projectRoot, "config", "user.name", "Test");
      gitRun(projectRoot, "config", "commit.gpgsign", "false");
      gitRun(projectRoot, "config", "core.longpaths", "true");
      const run = (args: string[], input?: string) => {
        const r = spawnSync("git", args, {
          cwd: repo,
          env: deterministicGitEnv(),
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
      wipeCache(repo);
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
      gitRun(projectRoot, "worktree", "add", "-q", wtRoot, "HEAD");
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
        const r = spawnSync("git", args, { cwd, env: deterministicGitEnv() });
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

      gitRun(
        projectRoot,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sourceRepo,
        join("vendor", "sub"),
      );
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
        const r = spawnSync("git", args, { cwd, env: deterministicGitEnv() });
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
        env: deterministicGitEnv(),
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
    const r = spawnSync("git", args, {
      cwd: decoy,
      env: deterministicGitEnv(),
    });
    if (r.status !== 0)
      throw new Error(
        `git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`,
      );
  };
  run(["add", "."]);
  run(["commit", "-q", "-m", "decoy", "--no-gpg-sign"]);
}
