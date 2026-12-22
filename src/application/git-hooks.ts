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

interface HookBlockSpan {
  start: number;
  end: number;
}

type HookBlockInspection =
  | { kind: "none" }
  | { kind: "blocks"; spans: HookBlockSpan[] }
  | { kind: "broken"; reason: string };

function inspectHookBlock(content: string): HookBlockInspection {
  const spans: HookBlockSpan[] = [];
  let openStart: number | undefined;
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
    } else if (trimmed === CODEMAP_HOOK_END) {
      if (openStart === undefined) {
        return { kind: "broken", reason: "end marker before begin" };
      }
      spans.push({
        start: openStart,
        end: newline === -1 ? content.length : newline + 1,
      });
      openStart = undefined;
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
    return `${existing.slice(0, span.start)}${buildHookBlock()}${existing.slice(span.end)}`;
  }
  const block = buildHookBlock();
  if (existing.length === 0) return block;
  const sep = existing.endsWith("\n") ? "" : "\n";
  return `${existing}${sep}${block}`;
}

export function stripHookBlock(content: string): string {
  const inspection = inspectHookBlock(content);
  if (inspection.kind !== "blocks") return content;
  const span = inspection.spans[0];
  return `${content.slice(0, span.start)}${content.slice(span.end)}`;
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
