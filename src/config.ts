import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  MEMORY_DATABASE_PATH,
  resolveStateDir,
  STATE_CONFIG_BASENAMES,
  STATE_DB_NAME,
} from "./application/state-dir";
import type {
  CodemapUserConfig,
  ConfigSource,
  GateConfig,
} from "./config-schema";
import { DEFAULT_MIN_CLONE_TOKENS, NEAREST_TSCONFIG } from "./constants";
import { canonicalFsPath } from "./path-containment";
import { isReadableTsconfig } from "./tsconfig";

export type { CodemapUserConfig, GateConfig } from "./config-schema";

const require = createRequire(import.meta.url);

/**
 * Default glob patterns for indexing (relative to project root).
 * Override with `include` in `codemap.config`.
 */
export const DEFAULT_INCLUDE_PATTERNS = [
  "**/*.{ts,tsx,js,jsx,cjs,mjs,mts,cts}",
  "**/*.{vue,svelte,astro}",
  "**/*.css",
  "**/*.{md,mdx,mdc}",
  "**/*.{json,yml,yaml,toml,prisma}",
  "**/*.sh",
  "**/.*rc",
  "**/Dockerfile*",
  "**/Makefile",
  "**/pre-commit",
  "**/pre-push",
  "**/commit-msg",
  // External: tools keep passwords and tokens in these.
  "!**/.npmrc",
  "!**/.netrc",
  "!**/.pypirc",
  "!**/.terraformrc",
  "!**/.curlrc",
  "!**/.wgetrc",
  "!**/.envrc",
  "!**/.*shrc",
  "!**/credentials.toml",
  "!**/secrets.toml",
] as const;

/** The default patterns also take `B.TS`; own patterns are matched as written. */
export function isDefaultInclude(include: readonly string[]): boolean {
  return (
    include.length === DEFAULT_INCLUDE_PATTERNS.length &&
    DEFAULT_INCLUDE_PATTERNS.every((pattern, i) => include[i] === pattern)
  );
}

/**
 * Directory **names** excluded when they appear as any path segment (not full paths).
 * Override with `excludeDirNames` in `codemap.config`.
 */
export const DEFAULT_EXCLUDE_DIR_NAMES = [
  "node_modules",
  ".git",
  // Audit worktrees materialised by `codemap audit --base <ref>`. Each
  // entry under .codemap/audit-cache/<sha>/ is a snapshot of the whole
  // project — indexing them would duplicate every row N× per snapshot.
  "audit-cache",
  "dist",
  "build",
  ".next",
  ".output",
  "coverage",
  "storybook-static",
  ".turbo",
  ".cache",
  ".parcel-cache",
  "vendor",
] as const;

const EXCLUDE_TRACKED_DIR_NAMES = [
  "node_modules",
  ".git",
  "audit-cache",
] as const;

/**
 * One config-declared rule pack with defaults filled in. `from` was
 * normalised to `from_glob: "*"` and `message` to `null`.
 */
export type ResolvedRulePack =
  | {
      readonly kind: "banned-import";
      readonly name: string;
      readonly from_glob: string;
      readonly source_glob: string;
      readonly message: string | null;
    }
  | {
      readonly kind: "banned-call";
      readonly name: string;
      readonly from_glob: string;
      readonly callee_glob: string;
      readonly message: string | null;
    };

/**
 * Fully resolved config (defaults filled, paths absolute) — stored in the
 * process-global runtime after init and read for indexing / query / serve.
 */
export interface ResolvedCodemapConfig {
  /** Absolute project root (from CLI `--root`, env, or `process.cwd()`). */
  readonly root: string;
  readonly gates: readonly GateConfig[];
  /**
   * Absolute path to the codemap state directory (`<root>/.codemap` by default).
   * Overridable via `--state-dir <path>` or `CODEMAP_STATE_DIR`. Holds every
   * codemap-managed file: `index.db` (+ WAL/SHM), `audit-cache/`, `recipes/`,
   * `config.{ts,js,json}`, `.gitignore` (self-managed).
   */
  readonly stateDir: string;
  /**
   * Absolute path to the SQLite database file (default `<stateDir>/index.db`).
   * `":memory:"` when the run is ephemeral — see {@link ResolvedCodemapConfig.ephemeral}.
   */
  readonly databasePath: string;
  /**
   * Ephemeral mode: index and query in an anonymous in-memory SQLite database
   * and write nothing under `<stateDir>`. Set by `codemap query --ephemeral`
   * and `createCodemap({ ephemeral: true })`; never read from config files.
   */
  readonly ephemeral: boolean;
  /** Glob patterns relative to `root`; either user-supplied or `DEFAULT_INCLUDE_PATTERNS`. */
  readonly include: readonly string[];
  /** Directory **names** (any segment) to skip — either user-supplied or `DEFAULT_EXCLUDE_DIR_NAMES`. */
  readonly excludeDirNames: ReadonlySet<string>;
  /**
   * The names that also leave out files Git tracks: all user-supplied ones, by
   * default only `node_modules`, `.git` and `audit-cache`.
   */
  readonly excludeTrackedDirNames: ReadonlySet<string>;
  readonly skipBundledFiles: boolean;
  /** Absolute path of one tsconfig for all files, `"auto"` for the nearest one of each file, or `null` for no aliases. */
  readonly tsconfigPath: string | null;
  /**
   * FTS5 full-text indexing toggle. `true` populates the `source_fts`
   * virtual table at index time; `false` (default) leaves it empty.
   * Resolved from `.codemap/config.ts` `fts5` plus the `--with-fts` CLI
   * flag; CLI wins.
   */
  readonly fts5: boolean;
  /**
   * Opt-in token-level clone detection. `enabled` gates the whole pipeline:
   * when `false` (default) no file is tokenised and `clone_groups` /
   * `clone_instances` / `clone_token_streams` stay empty. `minTokens` is the
   * shortest repeated run the detector stores; `mode` is recorded on every
   * group (`strict` is the only implemented mode today). Resolved from
   * `.codemap/config.ts` `clones` plus the `--with-clones` CLI flag; CLI wins.
   */
  readonly clones: {
    readonly enabled: boolean;
    readonly minTokens: number;
    readonly mode: "strict";
  };
  /**
   * `fts5`, `clones` and `churn.lines` as the config file has them, without the CLI flags.
   * `null` where the file doesn't say on or off.
   */
  readonly configured: {
    readonly fts5: boolean | null;
    readonly clones: {
      readonly enabled: boolean | null;
      readonly minTokens: number;
      readonly mode: "strict";
    };
    readonly churnLines: boolean | null;
  };
  /** When this process read the config file. */
  readonly loadedAt: number;
  /** What this was resolved from. */
  readonly origin: {
    readonly user: CodemapUserConfig;
    readonly configFile?: string | undefined;
    readonly overrides?: CodemapUserConfig | undefined;
  };
  readonly autoIndex: boolean;
  readonly watchSyncTimeoutMs: number;
  /**
   * Recipe-recency tracking toggle. `true` (default) populates the
   * `recipe_recency` table on every successful recipe run and inlines
   * `last_run_at` / `run_count` on `recipes --json` reads. `false`
   * short-circuits every write — no rows ever land. Local-only — no
   * upload primitive.
   */
  readonly recipeRecency: boolean;
  /**
   * Declared links from a test to files it reads at run time, for
   * `codemap affected` only. See the `testReads` user-config key.
   */
  readonly testReads: ReadonlyArray<{
    readonly test: string;
    readonly globs: readonly string[];
  }>;
  /**
   * SQLite GLOB patterns of files that something loads without an import.
   * Reconciled into the `entry_file_globs` table on every index pass; the view
   * `framework_entry_files` adds the files they match.
   */
  readonly entryFiles: readonly string[];
  /**
   * Reconciled into the `boundary_rules` table on every index pass. The
   * bundled `rule-violations` recipe matches it against every import via
   * SQLite GLOB.
   */
  readonly boundaries: ReadonlyArray<{
    readonly name: string;
    readonly from_glob: string;
    readonly to_glob: string;
    readonly action: "deny" | "allow";
  }>;
  /**
   * Reconciled into `banned_import_rules` / `banned_call_rules` on every
   * index pass. The bundled `rule-violations` recipe joins them against
   * imports and `calls` via SQLite GLOB. `from` defaults to `*` (every file)
   * and `message` to `null`.
   */
  readonly rules: ReadonlyArray<ResolvedRulePack>;
  /** Git churn ingest tuning for `file_churn`. */
  readonly churn: {
    readonly halfLifeDays: number;
    /** When set, only commits after this git ref are counted. */
    readonly since: string | null;
    /** Whether Git counts added and removed lines, which takes much longer. */
    readonly lines: boolean;
    /** Optional JSON churn import when git is unavailable. */
    readonly file: string | null;
  };
  /**
   * When non-empty, `codemap apply --yes <recipe>` requires the recipe id to
   * appear here unless `--force` is passed.
   */
  readonly applyAutoApplyRecipes: readonly string[] | undefined;
}

export interface ResolveCodemapConfigOpts {
  configFile?: string | undefined;
  overrides?: CodemapUserConfig | undefined;
  stateDir?: string | undefined;
  fts5Cli?: boolean | undefined;
  clonesCli?: boolean | undefined;
  churnLinesCli?: boolean | undefined;
  churnSinceCli?: string | undefined;
  ephemeral?: boolean | undefined;
}

export function resolveCodemapConfig(
  root: string,
  user: CodemapUserConfig | undefined,
  opts: ResolveCodemapConfigOpts = {},
): ResolvedCodemapConfig {
  // External: oxc-resolver returns real paths, so root and state dir must be
  // real too.
  const absRoot = canonicalFsPath(root);
  const stateDir = opts.stateDir
    ? canonicalFsPath(opts.stateDir)
    : resolveStateDir({ root: absRoot });
  const ephemeral = opts.ephemeral === true;
  const databasePath = ephemeral
    ? MEMORY_DATABASE_PATH
    : user?.databasePath
      ? resolve(absRoot, user.databasePath)
      : join(stateDir, STATE_DB_NAME);
  const include =
    user?.include !== undefined
      ? expandFolderPatterns(user.include, absRoot)
      : [...DEFAULT_INCLUDE_PATTERNS];
  const excludeDirNames = new Set<string>(
    user?.excludeDirNames ?? DEFAULT_EXCLUDE_DIR_NAMES,
  );
  const excludeTrackedDirNames = new Set<string>(
    user?.excludeDirNames ?? EXCLUDE_TRACKED_DIR_NAMES,
  );
  let tsconfigPath: string | null;
  if (user?.tsconfigPath === null) {
    tsconfigPath = null;
  } else if (user?.tsconfigPath !== undefined) {
    tsconfigPath = resolve(absRoot, user.tsconfigPath);
    assertUsableTsconfig(user.tsconfigPath, tsconfigPath);
  } else {
    tsconfigPath = NEAREST_TSCONFIG;
  }

  let fts5: boolean;
  if (opts.fts5Cli === true) {
    fts5 = true;
    if (user?.fts5 === false) {
      console.error("[fts5] CLI override: enabled despite config fts5=false");
    }
  } else {
    fts5 = user?.fts5 === true;
  }

  let clonesEnabled: boolean;
  if (opts.clonesCli === true) {
    clonesEnabled = true;
    if (user?.clones?.enabled === false) {
      console.error(
        "[clones] CLI override: enabled despite config clones.enabled=false",
      );
    }
  } else {
    clonesEnabled = user?.clones?.enabled === true;
  }
  const clones = {
    enabled: clonesEnabled,
    minTokens: user?.clones?.minTokens ?? DEFAULT_MIN_CLONE_TOKENS,
    mode: user?.clones?.mode ?? ("strict" as const),
  };

  const boundaries = (user?.boundaries ?? []).map((rule) => ({
    name: rule.name,
    from_glob: rule.from_glob,
    to_glob: rule.to_glob,
    action: rule.action ?? "deny",
  }));

  const rules: ReadonlyArray<ResolvedRulePack> = (user?.rules ?? []).map(
    (rule) =>
      rule.kind === "banned-import"
        ? {
            kind: "banned-import" as const,
            name: rule.name,
            from_glob: rule.from ?? "*",
            source_glob: rule.source,
            message: rule.message ?? null,
          }
        : {
            kind: "banned-call" as const,
            name: rule.name,
            from_glob: rule.from ?? "*",
            callee_glob: rule.callee,
            message: rule.message ?? null,
          },
  );

  const recipeRecency = user?.recipeRecency !== false;

  const churnHalfLifeDays = user?.churn?.halfLifeDays ?? 90;
  const churnFile = user?.churn?.file
    ? resolve(absRoot, user.churn.file)
    : null;
  if (opts.churnLinesCli === true && user?.churn?.lines === false) {
    console.error(
      "[churn] CLI override: enabled despite config churn.lines=false",
    );
  }
  let churnSince: string | null = user?.churn?.since ?? null;
  if (opts.churnSinceCli !== undefined && opts.churnSinceCli !== "") {
    churnSince = opts.churnSinceCli;
    if (user?.churn?.since && user.churn.since !== opts.churnSinceCli) {
      console.error(
        `[churn] CLI override: --churn-since ${opts.churnSinceCli} (config churn.since ignored)`,
      );
    }
  }

  const autoApply = user?.apply?.autoApplyRecipes;
  const applyAutoApplyRecipes =
    autoApply !== undefined && autoApply.length > 0
      ? [...autoApply]
      : undefined;

  return {
    root: absRoot,
    gates: user?.gates ?? [],
    stateDir,
    databasePath,
    ephemeral,
    include,
    excludeDirNames,
    excludeTrackedDirNames,
    skipBundledFiles: user?.skipBundledFiles !== false,
    tsconfigPath,
    fts5,
    clones,
    configured: {
      fts5: user?.fts5 ?? null,
      clones: { ...clones, enabled: user?.clones?.enabled ?? null },
      churnLines: user?.churn?.lines ?? null,
    },
    loadedAt: Date.now(),
    origin: {
      user: user ?? {},
      configFile: opts.configFile,
      overrides: opts.overrides,
    },
    boundaries,
    rules,
    autoIndex: user?.autoIndex !== false,
    watchSyncTimeoutMs: user?.watchSyncTimeoutMs ?? 30_000,
    recipeRecency,
    testReads: user?.testReads ?? [],
    entryFiles: user?.entryFiles ?? [],
    churn: {
      halfLifeDays: churnHalfLifeDays,
      since: churnSince,
      lines: opts.churnLinesCli ?? user?.churn?.lines ?? false,
      file: churnFile,
    },
    applyAutoApplyRecipes,
  };
}

function assertUsableTsconfig(setting: string, resolved: string): void {
  const stat = statSync(resolved, { throwIfNoEntry: false });
  if (stat === undefined) {
    throw new TypeError(
      `Codemap config: tsconfigPath "${setting}" does not exist (looked for ${resolved}). Fix the path or remove the setting.`,
    );
  }
  if (stat.isDirectory()) {
    throw new TypeError(
      `Codemap config: tsconfigPath "${setting}" is a folder, not a tsconfig file. Name the tsconfig file or remove the setting.`,
    );
  }
  if (!stat.isFile() || !isReadableTsconfig(resolved)) {
    throw new TypeError(
      `Codemap config: tsconfigPath "${setting}" is not readable as a tsconfig. Fix the file or remove the setting.`,
    );
  }
}

export function includeNoMatchMessage(patterns: readonly string[]): string {
  if (patterns.length === 0) {
    return `The "include" setting is empty, so the index is empty and this answer says nothing about the code. Fix the patterns in the Codemap config.`;
  }
  return `The "include" patterns (${patterns.join(", ")}) match no files, so the index is empty and this answer says nothing about the code. Fix the patterns in the Codemap config.`;
}

function expandFolderPatterns(
  patterns: readonly string[],
  root: string,
): string[] {
  return patterns.map((pattern) => {
    const negated = pattern.startsWith("!");
    const body = negated ? pattern.slice(1) : pattern;
    const prefix = negated ? "!" : "";
    if (body.endsWith("/")) return `${prefix}${body}**`;
    const literal = body.replace(/^\.\//, "");
    if (/[*?[\]{}]/.test(literal)) return pattern;
    if (
      statSync(join(root, literal), { throwIfNoEntry: false })?.isDirectory()
    ) {
      return `${prefix}${body}/**`;
    }
    return pattern;
  });
}

export interface ConfigLocation {
  stateDir: string;
  configFile?: string | undefined;
}

export function findConfigFile({
  stateDir,
  configFile,
}: ConfigLocation): string | undefined {
  const candidates =
    configFile === undefined
      ? STATE_CONFIG_BASENAMES.map((basename) => join(stateDir, basename))
      : [configFile];
  return candidates.find((file) => existsSync(file));
}

export async function loadUserConfig(
  root: string,
  configFile?: string,
  opts: { stateDir?: string | undefined; baseCommit?: string | undefined } = {},
): Promise<CodemapUserConfig | undefined> {
  const file = findConfigFile({
    stateDir: opts.stateDir ?? resolveStateDir({ root }),
    configFile,
  });
  return file === undefined ? undefined : loadConfigFile(file, opts.baseCommit);
}

export function fileVersion(file: string): string {
  const { ctimeMs, size } = statSync(file);
  return `${ctimeMs}-${size}`;
}

export async function loadConfigFile(
  file: string,
  baseCommit?: string,
): Promise<CodemapUserConfig> {
  return checkConfig({ file, baseCommit }, await readConfigFile(file));
}

async function readConfigFile(file: string): Promise<unknown> {
  if (file.endsWith(".json")) {
    return parseJsonConfig(file, await readFile(file, "utf8"));
  }
  // External: Bun before 1.5 ignores the version in the URL, and every runtime
  // keeps a CommonJS module that way. The key isn't always the real path
  // (`/var` on macOS, `RUNNER~1` on Windows), so the resolver names it.
  delete require.cache[require.resolve(file)];
  const url = `${pathToFileURL(file).href}?${fileVersion(file)}`;
  const { default: exported } = await import(url);
  return typeof exported === "function" ? await exported() : exported;
}

export function parseJsonConfig(file: string, text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SyntaxError(
      `Codemap config ${file} isn't plain JSON, where comments aren't allowed: ${reason}`,
      { cause: error },
    );
  }
}

/** Without a config file nobody needs the schema, and zod takes a while to load. */
export async function checkConfig(
  source: ConfigSource & { file: string },
  config: unknown,
): Promise<CodemapUserConfig> {
  const isObject =
    typeof config === "object" && config !== null && !Array.isArray(config);
  if (!isObject && !source.file.endsWith(".json")) {
    throw new TypeError(
      `Codemap config: ${source.file} has no default export. Add one, for example: export default { include: ["src/**/*.ts"] };`,
    );
  }
  const { parseConfigFrom } = await import("./config-schema");
  return parseConfigFrom(source, config);
}
