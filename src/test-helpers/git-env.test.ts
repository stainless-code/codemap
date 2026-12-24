import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureGitEnv, scrubInheritedGitEnv } from "./git-env";

describe("scrubInheritedGitEnv", () => {
  it("removes repository-local variables and keeps identity settings", () => {
    const env: NodeJS.ProcessEnv = {
      GIT_DIR: "/hook/.git",
      GIT_INDEX_FILE: "/hook/.git/index",
      GIT_WORK_TREE: "/hook",
      GIT_AUTHOR_NAME: "Fixture",
      PATH: "/bin",
    };
    expect(scrubInheritedGitEnv(env).sort()).toEqual([
      "GIT_DIR",
      "GIT_INDEX_FILE",
      "GIT_WORK_TREE",
    ]);
    expect(env).toEqual({ GIT_AUTHOR_NAME: "Fixture", PATH: "/bin" });
  });

  it("fixtureGitEnv leaves its input untouched", () => {
    const env: NodeJS.ProcessEnv = { GIT_DIR: "/hook/.git", PATH: "/bin" };
    expect(fixtureGitEnv(env)).toEqual({ PATH: "/bin" });
    expect(env.GIT_DIR).toBe("/hook/.git");
  });
});

describe("fixture Git under a hook environment", () => {
  const repoRoot = join(import.meta.dir, "../..");
  const decoy = mkdtempSync(join(realpathSync(tmpdir()), "codemap-hook-"));
  const sentinel = join(decoy, "sentinel-index");
  const run = (args: string[]) =>
    spawnSync("git", args, {
      cwd: decoy,
      env: fixtureGitEnv(),
      encoding: "utf8",
    });
  let indexBefore: Buffer;
  let headBefore: string;

  beforeAll(() => {
    run(["init", "-q"]);
    run(["config", "user.email", "hook@codemap.test"]);
    run(["config", "user.name", "Hook"]);
    run(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(decoy, "real.txt"), "real\n");
    run(["add", "real.txt"]);
    run(["commit", "-q", "-m", "real"]);
    indexBefore = readFileSync(join(decoy, ".git", "index"));
    headBefore = run(["rev-parse", "HEAD"]).stdout.trim();
  });

  afterAll(() => rmSync(decoy, { recursive: true, force: true }));

  it("leaves the hook's index and history untouched", () => {
    const result = spawnSync(
      process.execPath,
      [
        "test",
        "--isolate",
        "src/cli/cmd-apply.test.ts",
        "-t",
        "creates a git commit for touched files|runs the commit hook",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_DIR: join(decoy, ".git"),
          GIT_WORK_TREE: decoy,
          GIT_INDEX_FILE: sentinel,
        },
      },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(existsSync(sentinel)).toBe(false);
    expect(readFileSync(join(decoy, ".git", "index")).equals(indexBefore)).toBe(
      true,
    );
    expect(run(["rev-parse", "HEAD"]).stdout.trim()).toBe(headBefore);
  }, 120_000);
});
