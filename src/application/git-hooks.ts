import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { gitSpawnEnv } from "./audit-worktree";

/** Shell-comment markers — hook files are executable scripts, not Markdown. */
export const CODEMAP_HOOK_BEGIN = "# CODEMAP_HOOK_BEGIN";
export const CODEMAP_HOOK_END = "# CODEMAP_HOOK_END";

export type GitHookName = "post-commit" | "post-merge" | "post-checkout";

export const DEFAULT_GIT_HOOKS: readonly GitHookName[] = [
  "post-commit",
  "post-merge",
  "post-checkout",
] as const;

const HOOK_BODY = "( codemap >/dev/null 2>&1 & )\n";

export function buildHookBlock(): string {
  return `${CODEMAP_HOOK_BEGIN}\n${HOOK_BODY}${CODEMAP_HOOK_END}\n`;
}

export function upsertHookBlock(existing: string): string {
  const block = buildHookBlock();
  const beginIdx = existing.indexOf(CODEMAP_HOOK_BEGIN);
  const endIdx = existing.indexOf(CODEMAP_HOOK_END);
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const tail = existing.slice(endIdx + CODEMAP_HOOK_END.length);
    const prefix = existing.slice(0, beginIdx);
    return `${prefix}${block}${tail.replace(/^\n?/, "")}`;
  }
  if (existing.length === 0) return block;
  const sep = existing.endsWith("\n") ? "" : "\n";
  return `${existing}${sep}${block}`;
}

export function stripHookBlock(content: string): string {
  const beginIdx = content.indexOf(CODEMAP_HOOK_BEGIN);
  const endIdx = content.indexOf(CODEMAP_HOOK_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    return content;
  }
  const before = content.slice(0, beginIdx).replace(/\n$/, "");
  const after = content
    .slice(endIdx + CODEMAP_HOOK_END.length)
    .replace(/^\n/, "");
  if (before.length === 0) return after;
  if (after.length === 0) return before.endsWith("\n") ? before : `${before}\n`;
  return `${before}\n${after}`;
}

function gitOutput(
  projectRoot: string,
  args: readonly string[],
): string | null {
  const result = spawnSync("git", [...args], {
    cwd: projectRoot,
    env: gitSpawnEnv(),
    encoding: "utf8",
  });
  return result.status === 0 ? (result.stdout ?? "").trim() : null;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function samePath(a: string, b: string): boolean {
  const ca = canonicalPath(a);
  const cb = canonicalPath(b);
  return process.platform === "win32"
    ? ca.toLowerCase() === cb.toLowerCase()
    : ca === cb;
}

function notGitRepository(projectRoot: string): Error {
  return new Error(
    `codemap: ${projectRoot} is not a git repository — git hooks require .git/`,
  );
}

export function hooksDirPath(projectRoot: string): string {
  const raw = gitOutput(projectRoot, ["rev-parse", "--git-path", "hooks"]);
  if (raw === null || raw.length === 0) {
    throw notGitRepository(projectRoot);
  }
  const top = gitOutput(projectRoot, ["rev-parse", "--show-toplevel"]);
  if (top === null || top.length === 0) {
    throw notGitRepository(projectRoot);
  }
  const topPath = resolve(projectRoot, top);
  if (!samePath(projectRoot, topPath)) {
    throw new Error(
      `codemap: git hooks run in ${canonicalPath(topPath)}, so this command must be run there.`,
    );
  }
  return resolve(projectRoot, raw);
}

function gitConfigValue(projectRoot: string, key: string): string | null {
  return gitOutput(projectRoot, ["config", "--get", key]);
}

function isLinkedWorktree(projectRoot: string): boolean {
  const gitDir = gitOutput(projectRoot, ["rev-parse", "--git-dir"]);
  const commonDir = gitOutput(projectRoot, ["rev-parse", "--git-common-dir"]);
  if (
    gitDir === null ||
    commonDir === null ||
    gitDir.length === 0 ||
    commonDir.length === 0
  ) {
    return false;
  }
  return !samePath(
    resolve(projectRoot, gitDir),
    resolve(projectRoot, commonDir),
  );
}

export interface GitHooksInstallPlan {
  hooksDir: string;
  coreHooksPath: string | null;
  linkedWorktree: boolean;
}

export function planGitHooksInstall(projectRoot: string): GitHooksInstallPlan {
  const hooksDir = hooksDirPath(projectRoot);
  const coreHooksPath = gitConfigValue(projectRoot, "core.hooksPath");
  return {
    hooksDir,
    coreHooksPath,
    linkedWorktree: coreHooksPath === null && isLinkedWorktree(projectRoot),
  };
}

function isHuskyHooksDir(hooksDir: string): boolean {
  const normalized = hooksDir.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.endsWith("/.husky/_");
}

function huskyHookFiles(
  projectRoot: string,
  hooksDir: string,
  hooks: readonly GitHookName[],
): string[] {
  const parent = dirname(hooksDir);
  const rel = relative(projectRoot, parent).split(sep).join("/");
  const prefix =
    rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)
      ? rel
      : parent.replace(/\\/g, "/");
  return hooks.map((hook) => `${prefix}/${hook}`);
}

export function hooksPathGuidance(
  projectRoot: string,
  hooksDir: string,
  hooks: readonly GitHookName[] = DEFAULT_GIT_HOOKS,
): string {
  const lines = [
    `Codemap: Git uses another hooks folder (${hooksDir}) because core.hooksPath is set, so codemap did not install its git hooks.`,
  ];
  if (isHuskyHooksDir(hooksDir)) {
    lines.push("Add this block to each of these files:");
    for (const file of huskyHookFiles(projectRoot, hooksDir, hooks)) {
      lines.push(`  ${file}`);
    }
  } else {
    lines.push(`Add this block to ${hooks.join(", ")} in ${hooksDir}:`);
  }
  lines.push(buildHookBlock().trimEnd());
  return lines.join("\n");
}

export function isCodemapHookInstalled(
  projectRoot: string,
  hook: GitHookName = "post-commit",
): boolean {
  const hookPath = join(hooksDirPath(projectRoot), hook);
  if (!existsSync(hookPath)) return false;
  return readFileSync(hookPath, "utf8").includes(CODEMAP_HOOK_BEGIN);
}

export type GitHookInstallResult =
  | {
      installed: true;
      hooksDir: string;
      linkedWorktree: boolean;
      madeExecutable: string[];
    }
  | { installed: false; hooksDir: string; guidance: string };

export function installGitHooks(
  projectRoot: string,
  hooks: readonly GitHookName[] = DEFAULT_GIT_HOOKS,
  plan?: GitHooksInstallPlan,
): GitHookInstallResult {
  const resolved = plan ?? planGitHooksInstall(projectRoot);
  if (resolved.coreHooksPath !== null) {
    return {
      installed: false,
      hooksDir: resolved.hooksDir,
      guidance: hooksPathGuidance(projectRoot, resolved.hooksDir, hooks),
    };
  }
  const hooksDir = resolved.hooksDir;
  const madeExecutable: string[] = [];
  mkdirSync(hooksDir, { recursive: true });
  for (const name of hooks) {
    const hookPath = join(hooksDir, name);
    const existed = existsSync(hookPath);
    const prev = existed ? readFileSync(hookPath, "utf8") : "";
    const originalMode = existed ? statSync(hookPath).mode & 0o777 : 0o755;
    const mode =
      existed && (originalMode & 0o111) === 0
        ? originalMode | ((originalMode & 0o444) >> 2)
        : originalMode;
    const next = upsertHookBlock(prev);
    writeFileSync(hookPath, next, "utf8");
    try {
      chmodSync(hookPath, mode);
      if (existed && mode !== originalMode) madeExecutable.push(hookPath);
    } catch {
      // Windows / sandbox may reject chmod; hook content still written.
    }
  }
  return {
    installed: true,
    hooksDir,
    linkedWorktree: resolved.linkedWorktree,
    madeExecutable,
  };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isPathInside(parent: string, child: string): boolean {
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function removeCodemapBlocks(
  hooksDir: string,
  hooks: readonly GitHookName[],
): void {
  for (const name of hooks) {
    const hookPath = join(hooksDir, name);
    if (!existsSync(hookPath)) continue;
    const prev = readFileSync(hookPath, "utf8");
    if (!prev.includes(CODEMAP_HOOK_BEGIN)) continue;
    let next = prev;
    for (let i = 0; i < 16; i++) {
      const stripped = stripHookBlock(next);
      if (stripped === next) break;
      next = stripped;
      if (!next.includes(CODEMAP_HOOK_BEGIN)) break;
    }
    if (next.trim().length === 0) {
      rmSync(hookPath, { force: true });
      continue;
    }
    const mode = statSync(hookPath).mode & 0o777;
    writeFileSync(hookPath, next, "utf8");
    try {
      chmodSync(hookPath, mode);
    } catch {
      // Windows / sandbox may reject chmod; hook content still written.
    }
  }
}

export interface GitHooksUninstallResult {
  hooksDirs: string[];
  skippedOutside: string[];
}

export function uninstallGitHooks(
  projectRoot: string,
  hooks: readonly GitHookName[] = DEFAULT_GIT_HOOKS,
): GitHooksUninstallResult {
  const coreHooksPath = gitConfigValue(projectRoot, "core.hooksPath");
  const gitHooksDir = hooksDirPath(projectRoot);
  const legacyHooksDir = resolve(projectRoot, ".git", "hooks");
  const dirs: string[] = [];
  const skippedOutside: string[] = [];
  const addDir = (dir: string): void => {
    const key = resolve(dir);
    if (!dirs.some((existing) => resolve(existing) === key)) dirs.push(dir);
  };
  if (coreHooksPath === null) {
    addDir(gitHooksDir);
    if (isDirectory(legacyHooksDir)) addDir(legacyHooksDir);
  } else {
    if (isDirectory(legacyHooksDir)) addDir(legacyHooksDir);
    if (isPathInside(projectRoot, gitHooksDir)) {
      if (isDirectory(gitHooksDir)) addDir(gitHooksDir);
    } else {
      skippedOutside.push(gitHooksDir);
    }
  }
  for (const dir of dirs) {
    removeCodemapBlocks(dir, hooks);
  }
  return { hooksDirs: dirs, skippedOutside };
}
