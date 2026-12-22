import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildHookBlock, CODEMAP_HOOK_BEGIN } from "./git-hooks";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CLI = join(REPO_ROOT, "src", "index.ts");
const HOOKS = ["post-commit", "post-merge", "post-checkout"] as const;

interface Fixture {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

let fixture: Fixture | undefined;

afterEach(() => {
  if (fixture !== undefined) {
    rmSync(fixture.root, { recursive: true, force: true });
    fixture = undefined;
  }
});

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "codemap-git-hooks-path-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const empty = join(root, "empty-gitconfig");
  writeFileSync(empty, "");
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env.HOME = home;
  env.GIT_CONFIG_GLOBAL = empty;
  fixture = { root, home, env };
  return fixture;
}

function git(cwd: string, env: NodeJS.ProcessEnv, args: string[]): string {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function initRepo(dir: string, env: NodeJS.ProcessEnv): void {
  mkdirSync(dir, { recursive: true });
  git(dir, env, ["init", "-q"]);
  git(dir, env, ["config", "user.email", "test@example.com"]);
  git(dir, env, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, env, ["add", "a.txt"]);
  git(dir, env, ["commit", "-qm", "init"]);
}

function runInit(env: NodeJS.ProcessEnv, root: string, ...args: string[]) {
  const result = spawnSync(
    "bun",
    [CLI, "--root", root, "agents", "init", ...args],
    { cwd: REPO_ROOT, env, encoding: "utf8" },
  );
  return {
    exitCode: result.status ?? 1,
    out: result.stdout ?? "",
    err: result.stderr ?? "",
  };
}

const text = (file: string): string => readFileSync(file, "utf8");
const fileMode = (file: string): number => statSync(file).mode & 0o777;

describe("agents init git hooks where Git looks", () => {
  it("installs and removes hooks, preserving a user hook byte-for-byte and its mode", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hooksDir = join(repo, ".git", "hooks");
    const userHook = join(hooksDir, "post-commit");
    const original = "#!/bin/sh\necho keep\n";
    writeFileSync(userHook, original, "utf8");
    chmodSync(userHook, 0o750);

    const installed = runInit(f.env, repo, "--git-hooks");
    expect(installed.exitCode).toBe(0);
    expect(installed.out).toContain(hooksDir);
    for (const name of HOOKS) {
      expect(text(join(hooksDir, name))).toContain(CODEMAP_HOOK_BEGIN);
    }
    expect(fileMode(userHook)).toBe(0o750);
    expect(text(userHook).startsWith(original)).toBe(true);

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(text(userHook)).toBe(original);
    expect(fileMode(userHook)).toBe(0o750);
    expect(existsSync(join(hooksDir, "post-merge"))).toBe(false);
    expect(existsSync(join(hooksDir, "post-checkout"))).toBe(false);
  });

  it("writes no hook with core.hooksPath=.husky/_ and prints the files to edit", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    mkdirSync(join(repo, ".husky", "_"), { recursive: true });
    git(repo, f.env, ["config", "core.hooksPath", ".husky/_"]);

    const installed = runInit(f.env, repo, "--git-hooks", "--mcp", "--write");
    expect(installed.exitCode).toBe(1);
    expect(installed.err).toContain("another hooks folder");
    expect(installed.err).toContain(join(repo, ".husky", "_"));
    for (const name of HOOKS) {
      expect(installed.err).toContain(`.husky/${name}`);
    }
    expect(installed.err).toContain(buildHookBlock().trimEnd());
    expect(existsSync(join(repo, ".agents", "rules", "codemap.md"))).toBe(true);
    expect(existsSync(join(repo, ".mcp.json"))).toBe(true);
    expect(existsSync(join(repo, ".git", "hooks", "post-commit"))).toBe(false);
    expect(existsSync(join(repo, ".husky", "_", "post-commit"))).toBe(false);

    const userContent = "#!/bin/sh\necho keep\n";
    const legacy = join(repo, ".git", "hooks", "post-commit");
    const inHusky = join(repo, ".husky", "_", "post-commit");
    writeFileSync(legacy, `${userContent}${buildHookBlock()}`, "utf8");
    writeFileSync(inHusky, `${userContent}${buildHookBlock()}`, "utf8");
    expect(runInit(f.env, repo, "--no-git-hooks").exitCode).toBe(0);
    expect(text(legacy)).toBe(userContent);
    expect(text(inHusky)).toBe(userContent);
  });

  it("detects a global core.hooksPath and leaves a folder outside the project alone", () => {
    const f = makeFixture();
    const outside = join(f.root, "outside-hooks");
    mkdirSync(outside);
    writeFileSync(
      join(f.home, ".gitconfig"),
      `[core]\n\thooksPath = ${outside}\n`,
    );
    delete f.env.GIT_CONFIG_GLOBAL;

    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const outsideHook = join(outside, "post-commit");
    const original = "#!/bin/sh\necho outside\n";
    writeFileSync(outsideHook, original, "utf8");
    chmodSync(outsideHook, 0o751);

    const installed = runInit(f.env, repo, "--git-hooks");
    expect(installed.exitCode).toBe(1);
    expect(installed.err).toContain(outside);
    expect(installed.err).toContain("another hooks folder");
    expect(existsSync(join(repo, ".agents", "rules", "codemap.md"))).toBe(true);
    expect(existsSync(join(repo, ".git", "hooks", "post-commit"))).toBe(false);

    const legacy = join(repo, ".git", "hooks", "post-commit");
    writeFileSync(legacy, `#!/bin/sh\necho keep\n${buildHookBlock()}`, "utf8");
    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(text(legacy)).toBe("#!/bin/sh\necho keep\n");
    expect(removed.out).toContain(outside);
    expect(removed.out).toContain("outside the project");
    expect(text(outsideHook)).toBe(original);
    expect(fileMode(outsideHook)).toBe(0o751);
  });

  it("installs in the shared folder from a linked worktree and the commit hook indexes that worktree", async () => {
    const f = makeFixture();
    const main = join(f.root, "main");
    initRepo(main, f.env);
    const wt = join(f.root, "wt");
    git(main, f.env, ["worktree", "add", "-q", "-b", "feature", wt]);

    const installed = runInit(f.env, wt, "--git-hooks");
    expect(installed.exitCode).toBe(0);
    const shared = git(wt, f.env, ["rev-parse", "--git-path", "hooks"]);
    expect(installed.out).toContain(shared);
    expect(installed.out).toContain("all worktrees");
    expect(existsSync(join(shared, "post-commit"))).toBe(true);

    const bin = join(f.root, "bin");
    mkdirSync(bin);
    const log = join(f.root, "codemap-hook.log");
    const script = join(bin, "codemap");
    writeFileSync(
      script,
      `#!/bin/sh\nprintf '%s\\n' "$PWD" > ${JSON.stringify(log)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`,
      "utf8",
    );
    chmodSync(script, 0o755);
    const commitEnv = { ...f.env, PATH: `${bin}:${f.env.PATH ?? ""}` };
    writeFileSync(join(wt, "a.txt"), "two\n");
    git(wt, commitEnv, ["add", "a.txt"]);
    git(wt, commitEnv, ["commit", "-qm", "second"]);

    const worktreeDb = join(wt, ".codemap", "index.db");
    for (let i = 0; i < 100; i++) {
      if (existsSync(log) && existsSync(worktreeDb)) break;
      await Bun.sleep(50);
    }
    expect(realpathSync(text(log).trim())).toBe(realpathSync(wt));
    expect(existsSync(worktreeDb)).toBe(true);
    expect(existsSync(join(main, ".codemap", "index.db"))).toBe(false);

    expect(runInit(f.env, wt, "--no-git-hooks").exitCode).toBe(0);
    expect(existsSync(join(shared, "post-commit"))).toBe(false);
  });

  it("refuses hooks from a project folder below the worktree top", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });
    const top = realpathSync(repo);
    const sentence = `git hooks run in ${top}, so this command must be run there.`;

    const installed = runInit(f.env, sub, "--git-hooks");
    expect(installed.exitCode).toBe(1);
    expect(installed.err).toContain(sentence);
    expect(existsSync(join(sub, ".agents"))).toBe(false);
    expect(existsSync(join(repo, ".git", "hooks", "post-commit"))).toBe(false);

    const sharedHook = join(repo, ".git", "hooks", "post-commit");
    writeFileSync(sharedHook, buildHookBlock(), "utf8");
    const removed = runInit(f.env, sub, "--no-git-hooks");
    expect(removed.exitCode).toBe(1);
    expect(removed.err).toContain(sentence);
    expect(text(sharedHook)).toBe(buildHookBlock());
  });

  it("makes an existing non-executable hook executable and says so", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hook = join(repo, ".git", "hooks", "post-commit");
    const original = "#!/bin/sh\necho keep\n";
    writeFileSync(hook, original, "utf8");
    chmodSync(hook, 0o644);

    const installed = runInit(f.env, repo, "--git-hooks");
    expect(installed.exitCode).toBe(0);
    expect(fileMode(hook)).toBe(0o755);
    expect(text(hook).startsWith(original)).toBe(true);
    expect(installed.out).toContain("executable");
    expect(installed.out).toContain(hook);

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(text(hook)).toBe(original);
  });

  it("refuses --git-hooks outside a git repository before writing .agents", () => {
    const f = makeFixture();
    const dir = join(f.root, "plain");
    mkdirSync(dir);
    const result = runInit(f.env, dir, "--git-hooks");
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain("not a git repository");
    expect(existsSync(join(dir, ".agents"))).toBe(false);
  });
});
