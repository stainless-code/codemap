import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import {
  buildHookBlock,
  CODEMAP_HOOK_BEGIN,
  isCodemapHookInstalled,
} from "./git-hooks";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CLI = join(REPO_ROOT, "src", "index.ts");
const HOOKS = ["post-commit", "post-merge", "post-checkout"] as const;
const isWindows = process.platform === "win32";

interface Fixture {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

let fixture: Fixture | undefined;

async function removeFixtureRoot(root: string): Promise<void> {
  const deadline = Date.now() + (isWindows ? 10_000 : 0);
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable =
        isWindows &&
        (code === "EBUSY" ||
          code === "EPERM" ||
          code === "ENOTEMPTY" ||
          code === "EACCES");
      if (!retryable || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

afterEach(async () => {
  if (fixture !== undefined) {
    const root = fixture.root;
    fixture = undefined;
    await removeFixtureRoot(root);
  }
});

async function waitForHookIndex(wt: string, log: string): Promise<string> {
  const stateDir = join(wt, ".codemap");
  const worktreeDb = join(stateDir, "index.db");
  const lock = join(stateDir, "index.lock");
  const probe = join(stateDir, "index.db.ready");
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (existsSync(log) && existsSync(worktreeDb) && !existsSync(lock)) {
      try {
        renameSync(worktreeDb, probe);
        renameSync(probe, worktreeDb);
        return worktreeDb;
      } catch {
        if (existsSync(probe)) renameSync(probe, worktreeDb);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        "timed out waiting for the hook codemap process to finish",
      );
    }
    await Bun.sleep(25);
  }
}

function pathKeyOf(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path");
  return key ?? (isWindows ? "Path" : "PATH");
}

function withPath(env: NodeJS.ProcessEnv, value: string): NodeJS.ProcessEnv {
  const key = pathKeyOf(env);
  const next = { ...env };
  for (const k of Object.keys(next)) {
    if (k.toLowerCase() === "path" && k !== key) delete next[k];
  }
  next[key] = value;
  return next;
}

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
  env.GIT_CONFIG_NOSYSTEM = "1";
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
    process.execPath,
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
const nativePath = (path: string): string => {
  const resolved = realpathSync.native(path);
  return isWindows ? resolved.toLowerCase() : resolved;
};

describe("agents init git hooks where Git looks", () => {
  it("installs and removes hooks, preserving a user hook byte-for-byte and its mode", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hooksDir = join(repo, ".git", "hooks");
    const userHook = join(hooksDir, "post-commit");
    const original = "#!/bin/sh\necho keep\n";
    writeFileSync(userHook, original, "utf8");
    if (!isWindows) chmodSync(userHook, 0o750);

    const installed = runInit(f.env, repo, "--git-hooks");
    expect(installed.exitCode).toBe(0);
    expect(installed.out).toContain(hooksDir);
    for (const name of HOOKS) {
      expect(text(join(hooksDir, name))).toContain(CODEMAP_HOOK_BEGIN);
    }
    if (!isWindows) expect(fileMode(userHook)).toBe(0o750);
    expect(text(userHook).startsWith(original)).toBe(true);

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(text(userHook)).toBe(original);
    if (!isWindows) expect(fileMode(userHook)).toBe(0o750);
    expect(existsSync(join(hooksDir, "post-merge"))).toBe(false);
    expect(existsSync(join(hooksDir, "post-checkout"))).toBe(false);
  });

  it("treats marker-like comment lines as user text through install, reinstall and remove", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hook = join(repo, ".git", "hooks", "post-commit");
    const userLines = [
      "#!/bin/sh",
      "# CODEMAP_HOOK_BEGIN is added by codemap",
      "# CODEMAP_HOOK_END is not a marker",
      "echo keep",
      "",
    ].join("\n");
    writeFileSync(hook, userLines, "utf8");
    if (!isWindows) chmodSync(hook, 0o755);
    expect(isCodemapHookInstalled(repo, "post-commit")).toBe(false);

    const first = runInit(f.env, repo, "--git-hooks");
    expect(first.exitCode).toBe(0);
    expect(text(hook).startsWith(userLines)).toBe(true);
    expect(isCodemapHookInstalled(repo, "post-commit")).toBe(true);

    const second = runInit(f.env, repo, "--git-hooks");
    expect(second.exitCode).toBe(0);
    expect(text(hook).match(/^# CODEMAP_HOOK_BEGIN$/gm)?.length).toBe(1);

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(text(hook)).toBe(userLines);
    expect(isCodemapHookInstalled(repo, "post-commit")).toBe(false);
  });

  it("leaves broken hook files unchanged on install, install again and remove", () => {
    const f = makeFixture();
    const cases = [
      {
        name: "begin-without-end",
        content: "#!/bin/sh\n# CODEMAP_HOOK_BEGIN\necho keep\n",
        reason: "begin marker without end",
      },
      {
        name: "second-begin",
        content:
          "#!/bin/sh\n# CODEMAP_HOOK_BEGIN\n# CODEMAP_HOOK_BEGIN\n# CODEMAP_HOOK_END\necho keep\n",
        reason: "second begin marker before end",
      },
      {
        name: "end-before-begin",
        content: "#!/bin/sh\n# CODEMAP_HOOK_END\necho keep\n",
        reason: "end marker before begin",
      },
    ];
    for (const entry of cases) {
      const repo = join(f.root, entry.name);
      initRepo(repo, f.env);
      const hooksDir = join(repo, ".git", "hooks");
      const hook = join(hooksDir, "post-commit");
      const postMerge = join(hooksDir, "post-merge");
      const userHook = "#!/bin/sh\necho keep\n";
      writeFileSync(hook, entry.content, "utf8");
      writeFileSync(postMerge, userHook, "utf8");
      if (!isWindows) chmodSync(postMerge, 0o644);
      for (const [index, args] of [
        ["--git-hooks"],
        ["--git-hooks"],
        ["--no-git-hooks"],
      ].entries()) {
        const result = runInit(f.env, repo, ...args);
        expect(result.exitCode).toBe(1);
        expect(result.err).toContain(hook);
        expect(result.err).toContain(entry.reason);
        expect(text(hook)).toBe(entry.content);
        expect(result.out).toContain("post-merge");
        expect(result.out).toContain("post-checkout");
        expect(result.out).toContain(hooksDir);
        if (args[0] === "--git-hooks" && index === 0 && !isWindows) {
          expect(result.out).toContain("executable");
          expect(result.out).toContain(postMerge);
        }
        if (args[0] === "--no-git-hooks") {
          expect(text(postMerge)).toBe(userHook);
          expect(existsSync(join(hooksDir, "post-checkout"))).toBe(false);
        }
      }
    }
  });

  it("reports written and cleaned hooks beside a broken one in a linked worktree", () => {
    const f = makeFixture();
    const main = join(f.root, "main");
    initRepo(main, f.env);
    const wt = join(f.root, "wt");
    git(main, f.env, ["worktree", "add", "-q", "-b", "feature", wt]);
    const shared = resolve(
      git(wt, f.env, ["rev-parse", "--git-path", "hooks"]),
    );
    const hook = join(shared, "post-commit");
    const content = "#!/bin/sh\n# CODEMAP_HOOK_BEGIN\necho keep\n";
    writeFileSync(hook, content, "utf8");

    const installed = runInit(f.env, wt, "--git-hooks");
    expect(installed.exitCode).toBe(1);
    expect(installed.err).toContain(hook);
    expect(installed.out).toContain(shared);
    expect(installed.out).toContain("all worktrees");
    expect(installed.out).toContain("post-merge");
    expect(installed.out).toContain("post-checkout");

    const removed = runInit(f.env, wt, "--no-git-hooks");
    expect(removed.exitCode).toBe(1);
    expect(removed.err).toContain(hook);
    expect(removed.out).toContain(shared);
    expect(removed.out).toContain("all worktrees");
    expect(removed.out).toContain("post-merge");
    expect(removed.out).toContain("post-checkout");
    expect(text(hook)).toBe(content);
  });

  it("keeps blank and shebang-only hooks, and deletes a hook file that was empty", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hooksDir = join(repo, ".git", "hooks");
    writeFileSync(join(hooksDir, "post-commit"), "\n", "utf8");
    writeFileSync(join(hooksDir, "post-merge"), "#!/bin/sh\n", "utf8");
    writeFileSync(join(hooksDir, "post-checkout"), "", "utf8");

    expect(runInit(f.env, repo, "--git-hooks").exitCode).toBe(0);
    expect(
      text(join(hooksDir, "post-commit")).startsWith(
        `\n${CODEMAP_HOOK_BEGIN}\n`,
      ),
    ).toBe(true);
    expect(
      text(join(hooksDir, "post-merge")).startsWith(
        `#!/bin/sh\n${CODEMAP_HOOK_BEGIN}\n`,
      ),
    ).toBe(true);
    expect(text(join(hooksDir, "post-merge"))).not.toContain(
      "codemap created this file",
    );
    expect(
      text(join(hooksDir, "post-checkout")).startsWith(
        `#!/bin/sh\n${CODEMAP_HOOK_BEGIN}\n# codemap created this file\n`,
      ),
    ).toBe(true);
    expect(runInit(f.env, repo, "--no-git-hooks").exitCode).toBe(0);
    expect(text(join(hooksDir, "post-commit"))).toBe("\n");
    expect(text(join(hooksDir, "post-merge"))).toBe("#!/bin/sh\n");
    expect(existsSync(join(hooksDir, "post-checkout"))).toBe(false);
  });

  it("creates hook files with shebang and creation marker, keeps it on reinstall, and removes them", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hooksDir = join(repo, ".git", "hooks");

    const created = runInit(f.env, repo, "--git-hooks");
    expect(created.exitCode).toBe(0);
    for (const name of HOOKS) {
      expect(
        text(join(hooksDir, name)).startsWith(
          `#!/bin/sh\n${CODEMAP_HOOK_BEGIN}\n# codemap created this file\n`,
        ),
      ).toBe(true);
    }
    expect(isCodemapHookInstalled(repo, "post-commit")).toBe(true);
    const before = text(join(hooksDir, "post-commit"));
    expect(runInit(f.env, repo, "--git-hooks").exitCode).toBe(0);
    expect(text(join(hooksDir, "post-commit"))).toBe(before);
    expect(
      text(join(hooksDir, "post-commit")).match(
        /^# codemap created this file$/gm,
      )?.length,
    ).toBe(1);

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    for (const name of HOOKS) {
      expect(existsSync(join(hooksDir, name))).toBe(false);
    }
  });

  it("upgrades old codemap-only hooks and leaves user lines added to them alone", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hooksDir = join(repo, ".git", "hooks");
    const oldBlock = buildHookBlock();
    const oldOnly = join(hooksDir, "post-commit");
    const withUserLines = join(hooksDir, "post-merge");
    writeFileSync(oldOnly, oldBlock, "utf8");
    writeFileSync(withUserLines, `${oldBlock}echo keep\n`, "utf8");

    const installed = runInit(f.env, repo, "--git-hooks");
    expect(installed.exitCode).toBe(0);
    expect(
      text(oldOnly).startsWith(
        `#!/bin/sh\n${CODEMAP_HOOK_BEGIN}\n# codemap created this file\n`,
      ),
    ).toBe(true);
    expect(text(withUserLines)).toBe(`${oldBlock}echo keep\n`);

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(existsSync(oldOnly)).toBe(false);
    expect(text(withUserLines)).toBe("echo keep\n");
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
    expect(installed.err).toContain("#!/bin/sh");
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
    const huskyCommit = join(repo, ".husky", "post-commit");
    const huskyCheckout = join(repo, ".husky", "post-checkout");
    writeFileSync(legacy, `${userContent}${buildHookBlock()}`, "utf8");
    writeFileSync(inHusky, `${userContent}${buildHookBlock()}`, "utf8");
    writeFileSync(huskyCommit, buildHookBlock(), "utf8");
    writeFileSync(huskyCheckout, `#!/bin/sh\n${buildHookBlock()}`, "utf8");
    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(text(legacy)).toBe(userContent);
    expect(text(inHusky)).toBe(userContent);
    expect(text(huskyCommit)).toContain(CODEMAP_HOOK_BEGIN);
    expect(removed.out).toContain(".husky/post-commit");
    expect(removed.out).toContain(".husky/post-checkout");
    expect(removed.out).toContain("by hand");
    expect(removed.out).not.toContain("Removed codemap blocks");
  });

  it("names broken Husky hook files and exits 1 without changing them", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    mkdirSync(join(repo, ".husky", "_"), { recursive: true });
    git(repo, f.env, ["config", "core.hooksPath", ".husky/_"]);
    const hook = join(repo, ".husky", "post-commit");
    const content = "#!/bin/sh\n# CODEMAP_HOOK_BEGIN\necho keep\n";
    writeFileSync(hook, content, "utf8");

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(1);
    expect(removed.err).toContain(hook);
    expect(removed.err).toContain("begin marker without end");
    expect(text(hook)).toBe(content);
  });

  it("leaves core.hooksPath=.husky files alone and names them by hand", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    mkdirSync(join(repo, ".husky"));
    git(repo, f.env, ["config", "core.hooksPath", ".husky"]);
    const commit = join(repo, ".husky", "post-commit");
    const checkout = join(repo, ".husky", "post-checkout");
    const withBlock = `#!/bin/sh\necho keep\n${buildHookBlock()}`;
    writeFileSync(commit, withBlock, "utf8");
    writeFileSync(checkout, buildHookBlock(), "utf8");

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(removed.out).toContain(".husky/post-commit");
    expect(removed.out).toContain(".husky/post-checkout");
    expect(removed.out).toContain("by hand");
    expect(removed.out).not.toContain("Removed codemap blocks");
    expect(text(commit)).toBe(withBlock);
    expect(text(checkout)).toBe(buildHookBlock());
  });

  it("says there was nothing to remove when no codemap blocks exist", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const userHook = join(repo, ".git", "hooks", "post-commit");
    const content = "#!/bin/sh\necho keep\n";
    writeFileSync(userHook, content, "utf8");

    const removed = runInit(f.env, repo, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(removed.out).toContain("nothing to remove");
    expect(removed.out).not.toContain("Removed codemap blocks");
    expect(text(userHook)).toBe(content);
  });

  it("reads core.hooksPath from GIT_CONFIG_GLOBAL and leaves an outside folder alone", () => {
    const f = makeFixture();
    const outside = join(f.root, "outside-hooks");
    mkdirSync(outside);
    const globalConfig = join(f.root, "global.gitconfig");
    writeFileSync(
      globalConfig,
      `[core]\n\thooksPath = ${outside.replace(/\\/g, "/")}\n`,
      "utf8",
    );
    f.env.GIT_CONFIG_GLOBAL = globalConfig;

    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const outsideHook = join(outside, "post-commit");
    const original = "#!/bin/sh\necho outside\n";
    writeFileSync(outsideHook, original, "utf8");
    if (!isWindows) chmodSync(outsideHook, 0o751);

    const installed = runInit(f.env, repo, "--git-hooks");
    expect(installed.exitCode).toBe(1);
    expect(installed.err).toContain(outside);
    expect(installed.err).toContain("another hooks folder");
    expect(installed.err).toContain("#!/bin/sh");
    expect(installed.err).toContain("make each file executable");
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
    if (!isWindows) expect(fileMode(outsideHook)).toBe(0o751);
  });

  it("installs in the shared folder from a linked worktree and the commit hook indexes that worktree", async () => {
    const f = makeFixture();
    const main = join(f.root, "main");
    initRepo(main, f.env);
    const wt = join(f.root, "wt");
    git(main, f.env, ["worktree", "add", "-q", "-b", "feature", wt]);

    const installed = runInit(f.env, wt, "--git-hooks");
    expect(installed.exitCode).toBe(0);
    const shared = resolve(
      git(wt, f.env, ["rev-parse", "--git-path", "hooks"]),
    );
    expect(installed.out).toContain(shared);
    expect(installed.out).toContain("all worktrees");
    expect(existsSync(join(shared, "post-commit"))).toBe(true);

    const bin = join(f.root, "bin");
    mkdirSync(bin);
    const log = join(f.root, "codemap-hook.log");
    const script = join(bin, "codemap");
    writeFileSync(
      script,
      `#!/bin/sh\nfolder=$(pwd -W 2>/dev/null || pwd)\nprintf '%s\\n' "$folder" > ${JSON.stringify(log)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`,
      "utf8",
    );
    if (!isWindows) chmodSync(script, 0o755);
    const currentPath = f.env[pathKeyOf(f.env)] ?? "";
    const commitEnv = withPath(f.env, `${bin}${delimiter}${currentPath}`);
    writeFileSync(join(wt, "a.txt"), "two\n");
    git(wt, commitEnv, ["add", "a.txt"]);
    git(wt, commitEnv, ["commit", "-qm", "second"]);

    const worktreeDb = await waitForHookIndex(wt, log);
    expect(nativePath(text(log).trim())).toBe(nativePath(wt));
    expect(existsSync(worktreeDb)).toBe(true);
    expect(existsSync(join(main, ".codemap", "index.db"))).toBe(false);

    const removed = runInit(f.env, wt, "--no-git-hooks");
    expect(removed.exitCode).toBe(0);
    expect(removed.out).toContain(shared);
    expect(removed.out).toContain("all worktrees");
    expect(existsSync(join(shared, "post-commit"))).toBe(false);
  });

  it("refuses hooks from a project folder below the worktree top", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });
    const top = realpathSync.native(repo);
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

  it("makes an existing non-executable hook executable on POSIX and says so", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const hook = join(repo, ".git", "hooks", "post-commit");
    const original = "#!/bin/sh\necho keep\n";
    writeFileSync(hook, original, "utf8");
    if (!isWindows) chmodSync(hook, 0o644);

    const installed = runInit(f.env, repo, "--git-hooks");
    expect(installed.exitCode).toBe(0);
    expect(text(hook).startsWith(original)).toBe(true);
    if (isWindows) {
      expect(installed.out).not.toContain("executable");
    } else {
      expect(fileMode(hook)).toBe(0o755);
      expect(installed.out).toContain("executable");
      expect(installed.out).toContain(hook);
    }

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

  it("shows the failure when git cannot run", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const emptyBin = join(f.root, "empty-bin");
    mkdirSync(emptyBin);
    const result = runInit(withPath(f.env, emptyBin), repo, "--git-hooks");
    expect(result.exitCode).toBe(1);
    expect(result.err).not.toContain("is not a git repository");
    expect(result.err).toContain("cannot run git");
    expect(existsSync(join(repo, ".agents"))).toBe(false);
  });

  it.skipIf(isWindows)("shows Git's own error for dubious ownership", () => {
    const f = makeFixture();
    const repo = join(f.root, "repo");
    initRepo(repo, f.env);
    const bin = join(f.root, "fake-bin");
    mkdirSync(bin);
    const fakeGit = join(bin, "git");
    writeFileSync(
      fakeGit,
      "#!/bin/sh\necho \"fatal: detected dubious ownership in repository at '$PWD'\" >&2\nexit 128\n",
      "utf8",
    );
    chmodSync(fakeGit, 0o755);
    const currentPath = f.env[pathKeyOf(f.env)] ?? "";
    const env = withPath(f.env, `${bin}${delimiter}${currentPath}`);
    const result = runInit(env, repo, "--git-hooks");
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain("detected dubious ownership");
    expect(result.err).not.toContain("is not a git repository");
    expect(existsSync(join(repo, ".agents"))).toBe(false);
  });

  it.skipIf(isWindows)(
    "treats a missing core.hooksPath folder inside a symlinked project as inside",
    () => {
      const f = makeFixture();
      const repo = join(f.root, "repo");
      initRepo(repo, f.env);
      const link = join(f.root, "link");
      symlinkSync(repo, link, "dir");
      git(repo, f.env, ["config", "core.hooksPath", ".husky/_"]);
      const legacy = join(repo, ".git", "hooks", "post-commit");
      writeFileSync(legacy, buildHookBlock(), "utf8");

      const removed = runInit(f.env, link, "--no-git-hooks");
      expect(removed.exitCode).toBe(0);
      expect(removed.out).not.toContain("outside the project");
      expect(existsSync(legacy)).toBe(false);
    },
  );

  it.skipIf(!isWindows)(
    "accepts a project reached through a Windows short path",
    () => {
      const f = makeFixture();
      const repo = join(
        f.root,
        "really-long-repository-name-for-short-path-test",
      );
      initRepo(repo, f.env);
      const cmd = join(f.root, "short-path.cmd");
      writeFileSync(
        cmd,
        `@echo off\r\nfor %%I in ("${repo}") do @echo %%~sI\r\n`,
        "utf8",
      );
      const result = spawnSync("cmd.exe", ["/d", "/c", cmd], {
        encoding: "utf8",
      });
      const short = result.stdout.trim();
      if (short.length === 0 || short === repo) return;

      const installed = runInit(f.env, short, "--git-hooks");
      expect(installed.exitCode).toBe(0);
      expect(existsSync(join(repo, ".git", "hooks", "post-commit"))).toBe(true);
      const removed = runInit(f.env, short, "--no-git-hooks");
      expect(removed.exitCode).toBe(0);
    },
  );
});
