import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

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

function indexAtLineStart(content: string, marker: string, from = 0): number {
  let idx = content.indexOf(marker, from);
  while (idx !== -1 && idx !== 0 && content[idx - 1] !== "\n") {
    idx = content.indexOf(marker, idx + 1);
  }
  return idx;
}

export function stripHookBlock(content: string): string {
  const beginIdx = indexAtLineStart(content, CODEMAP_HOOK_BEGIN);
  if (beginIdx === -1) return content;
  const endIdx = indexAtLineStart(
    content,
    CODEMAP_HOOK_END,
    beginIdx + CODEMAP_HOOK_BEGIN.length,
  );
  if (endIdx === -1) return content;
  const before = content.slice(0, beginIdx);
  let after = content.slice(endIdx + CODEMAP_HOOK_END.length);
  if (after.startsWith("\r\n")) {
    after = after.slice(2);
  } else if (after.startsWith("\n") || after.startsWith("\r")) {
    after = after.slice(1);
  }
  if (after.length === 0) return before;
  if (before.length === 0) return after;
  if (before.endsWith("\n") || before.endsWith("\r"))
    return `${before}${after}`;
  return `${before}\n${after}`;
}

export function isCodemapHookInstalled(hookPath: string): boolean {
  if (!existsSync(hookPath)) return false;
  return readFileSync(hookPath, "utf8").includes(CODEMAP_HOOK_BEGIN);
}

export function existingGitHooksDir(projectRoot: string): string | undefined {
  const hooksDir = join(projectRoot, ".git", "hooks");
  try {
    return statSync(hooksDir).isDirectory() ? hooksDir : undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

function resolveGitHooksDir(projectRoot: string): string {
  const gitDir = join(projectRoot, ".git");
  if (!existsSync(gitDir)) {
    throw new Error(
      `codemap: ${projectRoot} is not a git repository — git hooks require .git/`,
    );
  }
  const hooksDir = join(gitDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  return hooksDir;
}

export function installGitHooks(
  projectRoot: string,
  hooks: readonly GitHookName[] = DEFAULT_GIT_HOOKS,
): void {
  const hooksDir = resolveGitHooksDir(projectRoot);
  for (const name of hooks) {
    const hookPath = join(hooksDir, name);
    const prev = existsSync(hookPath) ? readFileSync(hookPath, "utf8") : "";
    const next = upsertHookBlock(prev);
    writeFileSync(hookPath, next, "utf8");
    try {
      chmodSync(hookPath, 0o755);
    } catch {
      // Windows / sandbox may reject chmod; hook content still written.
    }
  }
}

export function uninstallGitHooks(
  projectRoot: string,
  hooks: readonly GitHookName[] = DEFAULT_GIT_HOOKS,
): void {
  const hooksDir = resolveGitHooksDir(projectRoot);
  for (const name of hooks) {
    const hookPath = join(hooksDir, name);
    if (!existsSync(hookPath)) continue;
    const prev = readFileSync(hookPath, "utf8");
    const next = stripHookBlock(prev);
    if (next.trim().length === 0) {
      continue;
    }
    writeFileSync(hookPath, next, "utf8");
  }
}
