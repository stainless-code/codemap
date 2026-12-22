import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  delimiter as pathDelimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep as pathSep,
} from "node:path";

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
const CREATED_COMMENT = "# codemap created this file";

const REPO_GIT_ENV_VARS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_QUARANTINE_PATH",
  "GIT_REPLACE_REF_BASE",
  "GIT_ATTR_SOURCE",
]);

function hookBlock(created: boolean): string {
  const createdLine = created ? `${CREATED_COMMENT}\n` : "";
  return `${CODEMAP_HOOK_BEGIN}\n${createdLine}${HOOK_BODY}${CODEMAP_HOOK_END}\n`;
}

export function buildHookBlock(): string {
  return hookBlock(false);
}

/**
 * True when a real `codemap` executable sits on PATH. Folders inside a
 * `node_modules/.bin` (a project's own or the npx cache's) do not count:
 * the hooks must run an installed codemap, never a file a checked-out
 * tree brings along.
 */
export function hasCodemapOnPath(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const pathValue =
    env.PATH ?? (process.platform === "win32" ? env.Path : undefined) ?? "";
  const names =
    process.platform === "win32"
      ? ["codemap.cmd", "codemap.exe", "codemap"]
      : ["codemap"];
  for (const entry of pathValue.split(pathDelimiter)) {
    if (!isAbsolute(entry)) continue;
    const segments = entry.split(pathSep);
    const binAt = segments.findIndex(
      (seg, i) => seg === ".bin" && segments[i - 1] === "node_modules",
    );
    if (binAt >= 0) continue;
    for (const name of names) {
      try {
        const st = statSync(join(entry, name));
        if (!st.isFile()) continue;
        if (process.platform === "win32" || (st.mode & 0o111) !== 0) {
          return true;
        }
      } catch {
        // Not in this folder; keep looking.
      }
    }
  }
  return false;
}

interface HookBlockSpan {
  start: number;
  end: number;
  created: boolean;
}

type HookBlockInspection =
  | { kind: "none" }
  | { kind: "blocks"; spans: HookBlockSpan[] }
  | { kind: "broken"; reason: string };

function inspectHookBlock(content: string): HookBlockInspection {
  const spans: HookBlockSpan[] = [];
  let openStart: number | undefined;
  let openCreated = false;
  let lineStart = 0;
  for (;;) {
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    let line = content.slice(lineStart, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const trimmed = line.replace(/^[ \t]+|[ \t]+$/g, "");
    if (trimmed === CODEMAP_HOOK_BEGIN) {
      if (openStart !== undefined) {
        return { kind: "broken", reason: "second begin marker before end" };
      }
      openStart = lineStart;
      openCreated = false;
    } else if (trimmed === CODEMAP_HOOK_END) {
      if (openStart === undefined) {
        return { kind: "broken", reason: "end marker before begin" };
      }
      spans.push({
        start: openStart,
        end: newline === -1 ? content.length : newline + 1,
        created: openCreated,
      });
      openStart = undefined;
      openCreated = false;
    } else if (openStart !== undefined && trimmed === CREATED_COMMENT) {
      openCreated = true;
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  if (openStart !== undefined) {
    return { kind: "broken", reason: "begin marker without end" };
  }
  return spans.length === 0 ? { kind: "none" } : { kind: "blocks", spans };
}

export function upsertHookBlock(existing: string): string {
  const inspection = inspectHookBlock(existing);
  if (inspection.kind === "broken") return existing;
  if (inspection.kind === "blocks") {
    const span = inspection.spans[0];
    if (
      inspection.spans.length === 1 &&
      span.start === 0 &&
      existing.slice(span.end).trim().length === 0
    ) {
      return `#!/bin/sh\n${hookBlock(true)}`;
    }
    return `${existing.slice(0, span.start)}${hookBlock(span.created)}${existing.slice(span.end)}`;
  }
  if (existing.length === 0) return `#!/bin/sh\n${hookBlock(true)}`;
  const sep = existing.endsWith("\n") ? "" : "\n";
  return `${existing}${sep}${hookBlock(false)}`;
}

export function stripHookBlock(content: string): string {
  const inspection = inspectHookBlock(content);
  if (inspection.kind !== "blocks") return content;
  const span = inspection.spans[0];
  return `${content.slice(0, span.start)}${content.slice(span.end)}`;
}

function gitHooksEnv(): NodeJS.ProcessEnv {
  const env = gitSpawnEnv();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_") && !REPO_GIT_ENV_VARS.has(key)) {
      env[key] = value;
    }
  }
  return env;
}

interface GitCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function gitCommand(
  projectRoot: string,
  args: readonly string[],
): GitCommandResult {
  const result = spawnSync("git", [...args], {
    cwd: projectRoot,
    env: gitHooksEnv(),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function gitOutput(
  projectRoot: string,
  args: readonly string[],
): string | null {
  const result = gitCommand(projectRoot, args);
  return result.status === 0 ? result.stdout.trim() : null;
}

function gitFailed(result: GitCommandResult, fallback: string): Error {
  if (result.error !== undefined) {
    return new Error(`codemap: cannot run git: ${result.error.message}`);
  }
  const stderr = result.stderr.trim();
  return new Error(`codemap: ${stderr || fallback}`);
}

function isNotGitRepositoryStderr(stderr: string): boolean {
  return /not a git repository/i.test(stderr);
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.unshift(basename(current));
      current = parent;
    }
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
  const rev = gitCommand(projectRoot, ["rev-parse", "--git-path", "hooks"]);
  if (rev.status !== 0) {
    if (rev.error === undefined && isNotGitRepositoryStderr(rev.stderr)) {
      throw notGitRepository(projectRoot);
    }
    throw gitFailed(rev, `git rev-parse failed (exit ${rev.status})`);
  }
  const raw = rev.stdout.trim();
  if (raw.length === 0) throw notGitRepository(projectRoot);
  const top = gitCommand(projectRoot, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) {
    if (top.error === undefined && isNotGitRepositoryStderr(top.stderr)) {
      throw notGitRepository(projectRoot);
    }
    throw gitFailed(top, `git rev-parse failed (exit ${top.status})`);
  }
  const topPath = resolve(projectRoot, top.stdout.trim());
  if (!samePath(projectRoot, topPath)) {
    throw new Error(
      `codemap: git hooks run in ${canonicalPath(topPath)}, so this command must be run there.`,
    );
  }
  return resolve(projectRoot, raw);
}

function gitConfigValue(projectRoot: string, key: string): string | null {
  const result = gitCommand(projectRoot, ["config", "--get", key]);
  if (result.status === 0) return result.stdout.trim();
  if (result.status === 1) return null;
  throw gitFailed(result, `git config failed (exit ${result.status})`);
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

export function canInstallGitHooks(projectRoot: string): boolean {
  try {
    return planGitHooksInstall(projectRoot).coreHooksPath === null;
  } catch {
    return false;
  }
}

function isHuskyHooksDir(hooksDir: string): boolean {
  const normalized = hooksDir.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.endsWith("/.husky/_");
}

function isLegacyHuskyHooksDir(hooksDir: string): boolean {
  const normalized = hooksDir.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.endsWith("/.husky");
}

function displayProjectPath(projectRoot: string, path: string): string {
  const rel = relative(projectRoot, path);
  if (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${pathSep}`) &&
    !isAbsolute(rel)
  ) {
    return rel.split(pathSep).join("/");
  }
  return path;
}

function huskyHookFiles(
  projectRoot: string,
  hooksDir: string,
  hooks: readonly GitHookName[],
): string[] {
  const parent = dirname(hooksDir);
  return hooks.map((hook) =>
    displayProjectPath(projectRoot, join(parent, hook)),
  );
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
    lines.push(
      "Add this block to each of these files (start a new file with #!/bin/sh):",
    );
    for (const file of huskyHookFiles(projectRoot, hooksDir, hooks)) {
      lines.push(`  ${file}`);
    }
  } else {
    lines.push(
      `Start a new hook file with #!/bin/sh, add this block to ${hooks.join(", ")} in ${hooksDir}, and make each file executable:`,
    );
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
  const inspection = inspectHookBlock(readFileSync(hookPath, "utf8"));
  return inspection.kind === "blocks" && inspection.spans.length > 0;
}

export type GitHookInstallResult =
  | {
      installed: true;
      hooksDir: string;
      linkedWorktree: boolean;
      written: GitHookName[];
      madeExecutable: string[];
    }
  | {
      installed: false;
      hooksDir: string;
      linkedWorktree: boolean;
      written: GitHookName[];
      madeExecutable: string[];
      guidance?: string;
      warnings: string[];
    };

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
      linkedWorktree: resolved.linkedWorktree,
      written: [],
      madeExecutable: [],
      guidance: hooksPathGuidance(projectRoot, resolved.hooksDir, hooks),
      warnings: [],
    };
  }
  const hooksDir = resolved.hooksDir;
  const written: GitHookName[] = [];
  const madeExecutable: string[] = [];
  const problems: string[] = [];
  const canHaveExecBits = process.platform !== "win32";
  mkdirSync(hooksDir, { recursive: true });
  for (const name of hooks) {
    const hookPath = join(hooksDir, name);
    const existed = existsSync(hookPath);
    const prev = existed ? readFileSync(hookPath, "utf8") : "";
    const inspection = inspectHookBlock(prev);
    if (inspection.kind === "broken") {
      problems.push(
        `Codemap: ${hookPath} is broken (${inspection.reason}); left unchanged.`,
      );
      continue;
    }
    const originalMode = existed ? statSync(hookPath).mode & 0o777 : 0o755;
    const mode =
      canHaveExecBits && existed && (originalMode & 0o111) === 0
        ? originalMode | ((originalMode & 0o444) >> 2)
        : originalMode;
    const next = upsertHookBlock(prev);
    writeFileSync(hookPath, next, "utf8");
    written.push(name);
    let chmodFailed = false;
    try {
      chmodSync(hookPath, mode);
    } catch {
      chmodFailed = true;
      // Windows / sandbox may reject chmod; hook content still written.
    }
    if (
      canHaveExecBits &&
      chmodFailed &&
      (statSync(hookPath).mode & 0o111) === 0
    ) {
      problems.push(
        `Codemap: ${hookPath} is not executable; Git will ignore it.`,
      );
      continue;
    }
    if (canHaveExecBits && existed && mode !== originalMode) {
      madeExecutable.push(hookPath);
    }
  }
  if (problems.length > 0) {
    return {
      installed: false,
      hooksDir,
      linkedWorktree: resolved.linkedWorktree,
      written,
      madeExecutable,
      warnings: problems,
    };
  }
  return {
    installed: true,
    hooksDir,
    linkedWorktree: resolved.linkedWorktree,
    written,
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
    (rel !== ".." && !rel.startsWith(`..${pathSep}`) && !isAbsolute(rel))
  );
}

function isOnlyShebangOrWhitespace(content: string): boolean {
  return content.split(/\r?\n/).every((line) => {
    const trimmed = line.trim();
    return trimmed.length === 0 || trimmed === "#!/bin/sh";
  });
}

function removeCodemapBlocks(
  projectRoot: string,
  hooksDir: string,
  hooks: readonly GitHookName[],
  cleaned: string[],
  skippedLinks: string[],
): string[] {
  const problems: string[] = [];
  // Never write through a linked folder on the way to the hooks folder:
  // walk the segments inside the project and stop at the first link.
  const relToHooks = relative(resolve(projectRoot), resolve(hooksDir));
  if (
    relToHooks !== "" &&
    relToHooks !== ".." &&
    !relToHooks.startsWith(`..${pathSep}`) &&
    !isAbsolute(relToHooks)
  ) {
    let cur = resolve(projectRoot);
    for (const seg of relToHooks.split(pathSep)) {
      cur = join(cur, seg);
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          skippedLinks.push(cur);
          return problems;
        }
      } catch {
        return problems;
      }
    }
  }
  for (const name of hooks) {
    const hookPath = join(hooksDir, name);
    if (!existsSync(hookPath)) continue;
    try {
      if (lstatSync(hookPath).isSymbolicLink()) {
        skippedLinks.push(hookPath);
        continue;
      }
    } catch (err) {
      problems.push(
        `Codemap: ${hookPath} could not be cleaned (${err instanceof Error ? err.message : String(err)}); left unchanged.`,
      );
      continue;
    }
    let prev: string;
    try {
      prev = readFileSync(hookPath, "utf8");
    } catch (err) {
      problems.push(
        `Codemap: ${hookPath} could not be cleaned (${err instanceof Error ? err.message : String(err)}); left unchanged.`,
      );
      continue;
    }
    const inspection = inspectHookBlock(prev);
    if (inspection.kind === "broken") {
      problems.push(
        `Codemap: ${hookPath} is broken (${inspection.reason}); left unchanged.`,
      );
      continue;
    }
    if (inspection.kind === "none") continue;
    let next = prev;
    for (let i = 0; i < 16; i++) {
      const stripped = stripHookBlock(next);
      if (stripped === next) break;
      next = stripped;
      if (inspectHookBlock(next).kind !== "blocks") break;
    }
    if (next === prev) continue;
    const first = inspection.spans[0];
    try {
      if (
        (first.created && isOnlyShebangOrWhitespace(next)) ||
        (!first.created && first.start === 0 && next.trim().length === 0)
      ) {
        rmSync(hookPath, { force: true });
        cleaned.push(hookPath);
        continue;
      }
      const mode = statSync(hookPath).mode & 0o777;
      writeFileSync(hookPath, next, "utf8");
      try {
        chmodSync(hookPath, mode);
      } catch {
        // Windows / sandbox may reject chmod; hook content still written.
      }
      cleaned.push(hookPath);
    } catch (err) {
      problems.push(
        `Codemap: ${hookPath} could not be cleaned (${err instanceof Error ? err.message : String(err)}); left unchanged.`,
      );
    }
  }
  return problems;
}

export interface GitHooksUninstallResult {
  hooksDirs: string[];
  skippedOutside: string[];
  sharedHooksDir?: string;
  manualCleanup: string[];
  cleaned: string[];
  /** Hook files that are links; never written through, named by callers. */
  skippedLinks: string[];
  broken: string[];
}

export function uninstallGitHooks(
  projectRoot: string,
  hooks: readonly GitHookName[] = DEFAULT_GIT_HOOKS,
): GitHooksUninstallResult {
  const gitHooksDir = hooksDirPath(projectRoot);
  const coreHooksPath = gitConfigValue(projectRoot, "core.hooksPath");
  const linkedWorktree =
    coreHooksPath === null && isLinkedWorktree(projectRoot);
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
    if (isLegacyHuskyHooksDir(gitHooksDir)) {
      if (!isPathInside(projectRoot, gitHooksDir)) {
        skippedOutside.push(gitHooksDir);
      }
    } else if (isPathInside(projectRoot, gitHooksDir)) {
      if (isDirectory(gitHooksDir)) addDir(gitHooksDir);
    } else {
      skippedOutside.push(gitHooksDir);
    }
  }
  const broken: string[] = [];
  const manualCleanup: string[] = [];
  const manualHooks = isHuskyHooksDir(gitHooksDir)
    ? hooks.map((hook) => join(dirname(gitHooksDir), hook))
    : isLegacyHuskyHooksDir(gitHooksDir)
      ? hooks.map((hook) => join(gitHooksDir, hook))
      : [];
  for (const hookPath of manualHooks) {
    if (!existsSync(hookPath)) continue;
    let inspection: HookBlockInspection;
    try {
      inspection = inspectHookBlock(readFileSync(hookPath, "utf8"));
    } catch (err) {
      broken.push(
        `Codemap: ${hookPath} could not be cleaned (${err instanceof Error ? err.message : String(err)}); left unchanged.`,
      );
      continue;
    }
    if (inspection.kind === "blocks") {
      manualCleanup.push(displayProjectPath(projectRoot, hookPath));
    } else if (inspection.kind === "broken") {
      broken.push(
        `Codemap: ${hookPath} is broken (${inspection.reason}); left unchanged.`,
      );
    }
  }
  const cleaned: string[] = [];
  const skippedLinks: string[] = [];
  for (const dir of dirs) {
    broken.push(
      ...removeCodemapBlocks(projectRoot, dir, hooks, cleaned, skippedLinks),
    );
  }
  return {
    hooksDirs: dirs,
    skippedOutside,
    sharedHooksDir: linkedWorktree ? gitHooksDir : undefined,
    manualCleanup,
    cleaned,
    skippedLinks,
    broken,
  };
}
