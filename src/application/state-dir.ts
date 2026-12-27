import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const STATE_DIR_DEFAULT = ".codemap";

export const STATE_DB_NAME = "index.db";

export const MEMORY_DATABASE_PATH = ":memory:";

export const STATE_GITIGNORE_NAME = ".gitignore";

export const STATE_CONFIG_BASENAMES = [
  "config.ts",
  "config.js",
  "config.json",
] as const;

export interface ResolveStateDirOpts {
  root: string;
  cliFlag?: string | undefined;
  env?: string | undefined;
}

function cleanStateDirValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

export function resolveStateDir(opts: ResolveStateDirOpts): string {
  const raw =
    cleanStateDirValue(opts.cliFlag) ??
    cleanStateDirValue(opts.env) ??
    STATE_DIR_DEFAULT;
  return isAbsolute(raw) ? raw : resolve(opts.root, raw);
}

export const STATE_GENERATED_FILES = [
  "index.db",
  "index.db-shm",
  "index.db-wal",
  "index.lock",
  "errors.log",
  "audit-cache/",
] as const;

export const STATE_GITIGNORE_BODY = `# Managed by codemap — overwritten on next run.
# Generated artifacts only; user-authored config (config.*, recipes/) stays tracked.
${STATE_GENERATED_FILES.join("\n")}
`;

const NAMES_IN_STATE_DIR = [
  STATE_GITIGNORE_NAME,
  ...STATE_CONFIG_BASENAMES,
  ...STATE_GENERATED_FILES,
  "recipes/",
  "version",
];

export function isStateOfNestedProject(path: string): boolean {
  const [, ...inside] = `/${path}`.split(`/${STATE_DIR_DEFAULT}/`);
  return inside.some((rest) =>
    NAMES_IN_STATE_DIR.some((name) =>
      name.endsWith("/") ? rest.startsWith(name) : rest === name,
    ),
  );
}

export interface EnsureStateGitignoreResult {
  before: string | undefined;
  after: string;
  written: boolean;
}

export function writeToStateDir<T>(stateDir: string, write: () => T): T {
  try {
    return write();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "EACCES" && code !== "EROFS" && code !== "EPERM") throw error;
    throw new Error(
      `codemap can't write to ${stateDir}. Make this folder writable, or choose another one with \`--state-dir <folder>\`.`,
      { cause: error },
    );
  }
}

export function ensureStateGitignore(
  stateDir: string,
): EnsureStateGitignoreResult {
  const path = join(stateDir, STATE_GITIGNORE_NAME);
  const before = existsSync(path) ? readFileSync(path, "utf-8") : undefined;
  if (before === STATE_GITIGNORE_BODY) {
    return { before, after: STATE_GITIGNORE_BODY, written: false };
  }
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path, STATE_GITIGNORE_BODY, "utf-8");
  return { before, after: STATE_GITIGNORE_BODY, written: true };
}
