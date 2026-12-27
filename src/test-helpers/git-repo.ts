import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export function deterministicGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("GIT_") || name.startsWith("HUSKY")) continue;
    env[name] = value;
  }
  for (const role of ["AUTHOR", "COMMITTER"]) {
    env[`GIT_${role}_NAME`] = "Test";
    env[`GIT_${role}_EMAIL`] = "test@example.com";
    env[`GIT_${role}_DATE`] = "2026-01-01T00:00:00Z";
  }
  return env;
}

export function gitRun(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, env: deterministicGitEnv() });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout.toString().trim();
}

export function writeProjectFiles(
  root: string,
  files: Record<string, string>,
): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

export function initGitRepository(root: string): void {
  gitRun(root, "init", "-q", "-b", "main");
  gitRun(root, "config", "user.email", "test@example.com");
  gitRun(root, "config", "user.name", "Test");
  gitRun(root, "config", "commit.gpgsign", "false");
}

export function commitProjectFiles(
  root: string,
  message: string,
  files?: Record<string, string>,
): string {
  if (files !== undefined) writeProjectFiles(root, files);
  gitRun(root, "add", "-A");
  gitRun(root, "commit", "-q", "-m", message, "--no-gpg-sign");
  return gitRun(root, "rev-parse", "HEAD");
}

export function fetchShallow(
  source: string,
  target: string,
  ref: string,
  depth: number,
): void {
  initGitRepository(target);
  // External: with a plain path Git copies the repository and ignores the depth.
  const url = pathToFileURL(source).href;
  gitRun(target, "fetch", "-q", `--depth=${depth}`, url, ref);
  gitRun(target, "checkout", "-q", "--detach", "FETCH_HEAD");
}

export function clonePartially(
  source: string,
  target: string,
  filter: "blob:none" | "tree:0",
): void {
  gitRun(source, "config", "uploadpack.allowFilter", "true");
  // External: with a plain path Git copies the repository and ignores the filter.
  const url = pathToFileURL(source).href;
  gitRun(source, "clone", "-q", `--filter=${filter}`, url, target);
  gitRun(target, "config", "user.email", "test@example.com");
  gitRun(target, "config", "user.name", "Test");
}
