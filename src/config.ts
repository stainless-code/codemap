import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  MEMORY_DATABASE_PATH,
  resolveStateDir,
  STATE_CONFIG_BASENAMES,
  STATE_DB_NAME,
} from "./application/state-dir";
import type { CodemapUserConfig, GateConfig } from "./config-schema";
import { DEFAULT_MIN_CLONE_TOKENS, NEAREST_TSCONFIG } from "./constants";
import { canonicalFsPath } from "./path-containment";

export type { CodemapUserConfig, GateConfig } from "./config-schema";

/** Without a config file nobody needs the schema, and zod takes a while to load. */
async function validate(config: unknown): Promise<CodemapUserConfig> {
  const { parseCodemapUserConfig } = await import("./config-schema");
  return parseCodemapUserConfig(config);
}

async function readJsonFile(filePath: string): Promise<unknown> {
  if (typeof Bun !== "undefined") {
    return Bun.file(filePath).json();
  }
  const text = await readFile(filePath, "utf-8");
  return JSON.parse(text) as unknown;
}

/**
 * Default glob patterns for indexing (relative to project root).
 * Override with `include` in `codemap.config`.
 */
export const DEFAULT_INCLUDE_PATTERNS = [
  "**/*.{ts,tsx,js,jsx,cjs,mjs,mts,cts}",
  "**/*.css",
  "**/*.{md,mdx,mdc}",
  "**/*.{json,yml,yaml}",
  "**/*.sh",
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
   * `fts5` and `clones` as the config file has them, without the CLI flags.
   * `null` where the file doesn't say on or off.
   */
  readonly configured: {
    readonly fts5: boolean | null;
    readonly clones: {
      readonly enabled: boolean | null;
      readonly minTokens: number;
      readonly mode: "strict";
    };
  };
  /** When this process read the config file. */
  readonly loadedAt: number;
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
    /** Optional JSON churn import when git is unavailable. */
    readonly file: string | null;
  };
  /** When `heuristicCalls` is true, runs callback-synthesis after `resolveCalls`. */
  readonly synthesis: {
    readonly heuristicCalls: boolean;
  };
  /**
   * When non-empty, `codemap apply --yes <recipe>` requires the recipe id to
   * appear here unless `--force` is passed.
   */
  readonly applyAutoApplyRecipes: readonly string[] | undefined;
}

export interface ResolveCodemapConfigOpts {
  /**
   * Pre-resolved state-dir (from CLI `--state-dir` or `CODEMAP_STATE_DIR`).
   * When omitted the default `<root>/.codemap` is used. Resolved at the
   * bootstrap layer (NOT via the user config — the config file lives
   * inside `<state-dir>/` so we'd hit a chicken-and-egg).
   */
  stateDir?: string | undefined;
  /**
   * CLI override for `fts5` — when `true`, forces the toggle on
   * regardless of `.codemap/config.ts`. When `undefined` (default), the
   * config value (or false default) wins. Set by `--with-fts` argv
   * parsing in the bootstrap layer.
   */
  fts5Cli?: boolean | undefined;
  /**
   * CLI override for `clones.enabled` — when `true`, forces clone detection
   * on regardless of `.codemap/config.ts`. Set by `--with-clones` argv
   * parsing in the bootstrap layer.
   */
  clonesCli?: boolean | undefined;
  /** CLI `--churn-since <ref>` — overrides config `churn.since`. */
  churnSinceCli?: string | undefined;
  /**
   * Run entirely in memory (`codemap query --ephemeral`). Forces
   * `databasePath` to `":memory:"` and marks the resolved config ephemeral so
   * every state-dir writer can opt out.
   */
  ephemeral?: boolean | undefined;
}

/**
 * Merge a validated user config with defaults (absolute paths, default DB location, tsconfig discovery).
 *
 * Three-arg form (`opts.stateDir`) lets the bootstrap pass the resolved
 * state directory through; legacy two-arg call sites keep working with the
 * default `<root>/.codemap`. User-supplied `databasePath` (escape hatch for
 * non-standard layouts) wins over the state-dir derivation.
 */
export function resolveCodemapConfig(
  root: string,
  user: CodemapUserConfig | undefined,
  opts: ResolveCodemapConfigOpts = {},
): ResolvedCodemapConfig {
  // Real paths, so root and state dir agree with oxc-resolver output.
  const absRoot = canonicalFsPath(root);
  const stateDir = opts.stateDir
    ? canonicalFsPath(opts.stateDir)
    : resolveStateDir({ root: absRoot });
  const ephemeral = opts.ephemeral === true;
  // Ephemeral wins over the user-config `databasePath` escape hatch: the whole
  // point is that this run touches neither the index file nor the state dir.
  const databasePath = ephemeral
    ? MEMORY_DATABASE_PATH
    : user?.databasePath
      ? resolve(absRoot, user.databasePath)
      : join(stateDir, STATE_DB_NAME);
  const include =
    user?.include !== undefined
      ? [...user.include]
      : [...DEFAULT_INCLUDE_PATTERNS];
  const excludeDirNames = new Set<string>(
    user?.excludeDirNames !== undefined
      ? user.excludeDirNames
      : DEFAULT_EXCLUDE_DIR_NAMES,
  );
  let tsconfigPath: string | null;
  if (user?.tsconfigPath === null) {
    tsconfigPath = null;
  } else if (user?.tsconfigPath) {
    tsconfigPath = resolve(absRoot, user.tsconfigPath);
  } else {
    tsconfigPath = NEAREST_TSCONFIG;
  }

  // CLI > config (mirrors `--root` / `--state-dir`); explicit log on
  // override so quiet-divergence from `.codemap/config.ts` is visible.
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

  // Default ON (opt-out, not opt-in). Only `false` disables.
  const recipeRecency = user?.recipeRecency !== false;

  const heuristicCalls = user?.synthesis?.heuristicCalls === true;

  const churnHalfLifeDays = user?.churn?.halfLifeDays ?? 90;
  const churnFile = user?.churn?.file
    ? resolve(absRoot, user.churn.file)
    : null;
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
    skipBundledFiles: user?.skipBundledFiles !== false,
    tsconfigPath,
    fts5,
    clones,
    configured: {
      fts5: user?.fts5 ?? null,
      clones: { ...clones, enabled: user?.clones?.enabled ?? null },
    },
    loadedAt: Date.now(),
    boundaries,
    rules,
    autoIndex: user?.autoIndex !== false,
    watchSyncTimeoutMs: user?.watchSyncTimeoutMs ?? 30_000,
    recipeRecency,
    testReads: user?.testReads ?? [],
    churn: {
      halfLifeDays: churnHalfLifeDays,
      since: churnSince,
      file: churnFile,
    },
    synthesis: { heuristicCalls },
    applyAutoApplyRecipes,
  };
}

/**
 * Load `<state-dir>/config.{ts,js,json}` (D8 order) — or `explicitPath`
 * when CLI `--config` is set. Pre-v1: legacy `<root>/codemap.config.{ts,json}`
 * paths are not searched; the changelog notes the one-line move.
 *
 * Three-arg form (`opts.stateDir`) lets the bootstrap pass the resolved
 * state directory through; legacy two-arg form (`loadUserConfig(root)`)
 * defaults to `<root>/.codemap/`.
 */
export async function loadUserConfig(
  root: string,
  explicitPath?: string,
  opts: { stateDir?: string | undefined } = {},
): Promise<CodemapUserConfig | undefined> {
  const tryImport = async (
    file: string,
  ): Promise<CodemapUserConfig | undefined> => {
    if (!existsSync(file)) return undefined;
    const mod = await import(pathToFileURL(file).href);
    const def = mod.default;
    if (typeof def === "function") {
      const out = await def();
      return validate(out);
    }
    if (def && typeof def === "object") {
      return validate(def);
    }
    return undefined;
  };

  if (explicitPath) {
    if (explicitPath.endsWith(".json")) {
      if (!existsSync(explicitPath)) return undefined;
      const raw = await readJsonFile(explicitPath);
      return validate(raw);
    }
    return tryImport(explicitPath);
  }

  const stateDir = opts.stateDir ?? resolveStateDir({ root });
  for (const basename of STATE_CONFIG_BASENAMES) {
    const candidate = join(stateDir, basename);
    if (basename.endsWith(".json")) {
      if (existsSync(candidate)) {
        const raw = await readJsonFile(candidate);
        return validate(raw);
      }
      continue;
    }
    const fromImport = await tryImport(candidate);
    if (fromImport) return fromImport;
  }

  return undefined;
}
