import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

import {
  MEMORY_DATABASE_PATH,
  resolveStateDir,
  STATE_CONFIG_BASENAMES,
  STATE_DB_NAME,
} from "./application/state-dir";
import { DEFAULT_MIN_CLONE_TOKENS, NEAREST_TSCONFIG } from "./constants";
import { compileSqliteGlob } from "./glob-match";
import { canonicalFsPath } from "./path-containment";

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
 * Why a `testReads` path value is refused, or `null` when it is a usable
 * project-relative path: blank, absolute, escaping (`..`), or a bare `./`
 * are configuration errors, not entries that silently do nothing.
 */
function testReadsPathIssue(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "must not be blank";
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  ) {
    return "must be a project-relative path, not absolute";
  }
  const stripped = trimmed.replace(/^(\.\/)+/, "");
  if (stripped.length === 0) return "must name a file, not just `./`";
  if (stripped.split(/[\\/]/u).includes("..")) {
    return "must not contain `..`";
  }
  return null;
}

const gateConfigSchema = z
  .strictObject({
    name: z.string().trim().min(1),
    recipe: z.string().trim().min(1).optional(),
    params: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional(),
    sql: z.string().trim().min(1).optional(),
    scope: z.enum(["all", "introduced", "changed"]).optional(),
    max: z.number().int().nonnegative().optional(),
    level: z.enum(["error", "warning", "note"]),
    message: z.string().optional(),
  })
  .superRefine((gate, ctx) => {
    if ((gate.recipe === undefined) === (gate.sql === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["recipe"],
        message: "Specify exactly one of recipe or sql.",
      });
    }
    if (gate.params !== undefined && gate.recipe === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["params"],
        message: "Params require a recipe.",
      });
    }
  });

export type GateConfig = z.infer<typeof gateConfigSchema>;

/**
 * Zod schema for user config (`<state-dir>/config.{ts,js,json}`, `defineConfig`, API).
 * Unknown keys are rejected (`.strict()`).
 */
export const codemapUserConfigSchema = z
  .object({
    gates: z.array(gateConfigSchema).optional(),
    root: z
      .string()
      .optional()
      .describe("Project root. Defaults via CLI `--root` or `process.cwd()`."),
    databasePath: z
      .string()
      .optional()
      .describe(
        "SQLite database path, relative to root or absolute. Default: `<state-dir>/index.db` (i.e. `.codemap/index.db`).",
      ),
    include: z
      .array(z.string())
      .optional()
      .describe(
        "Glob patterns relative to root; replaces default include list when set.",
      ),
    excludeDirNames: z
      .array(z.string())
      .optional()
      .describe(
        "Directory name segments to skip; replaces default exclude list when set.",
      ),
    skipBundledFiles: z
      .boolean()
      .optional()
      .describe(
        "Leave out bundled tool files and minified code: `.yarn/releases/`, `.pnp.*`, `*.min.js` / `*.min.css`, and JS or CSS files with very long lines. Default `true`.",
      ),
    tsconfigPath: z
      .union([z.string(), z.null()])
      .optional()
      .describe(
        "One tsconfig for the import aliases of all files. By default each file uses its nearest `tsconfig.json`. Use `null` to disable.",
      ),
    fts5: z
      .boolean()
      .optional()
      .describe(
        "Enable FTS5 full-text indexing of file content into the `source_fts` virtual table. Default `false` — FTS5 grows `.codemap/index.db` ~30–50% on text-heavy projects. Override at the CLI with `--with-fts` (CLI wins; logs a stderr line on override).",
      ),
    clones: z
      .strictObject({
        enabled: z
          .boolean()
          .optional()
          .describe(
            "Populate the `clone_groups` / `clone_instances` tables and cache per-file token streams in `clone_token_streams`. Default `false` — enabling pays tokenisation plus a suffix-array pass on every index run and grows `.codemap/index.db`. Measured on two repositories: full index about 13–19% slower and database about 17–27% bigger; after an edit, the clone pass runs again over all files (about 0.3–0.6 seconds there). Override at the CLI with `--with-clones` (CLI wins; logs a stderr line on override).",
          ),
        minTokens: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Minimum repeated run length in code tokens (structure markers such as `/`, `f:*` and `hole` do not count). Default " +
              DEFAULT_MIN_CLONE_TOKENS +
              ". Spans shorter than this are never stored, so the `clones` recipe can only narrow it, not widen it.",
          ),
        mode: z
          .literal("strict")
          .optional()
          .describe(
            "Matching mode recorded on every clone group. `strict` (default) matches exact normalised tokens; `renamed` and `loose` are not implemented yet (#333).",
          ),
      })
      .optional()
      .describe(
        "Opt-in token-level clone detection (copy-paste spans across TS/JS files). Off by default.",
      ),
    autoIndex: z
      .boolean()
      .optional()
      .describe("Build or refresh the index before queries. Defaults to true."),
    watchSyncTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(2_147_483_647)
      .optional()
      .describe(
        "Maximum time in milliseconds an auto-indexing query waits for pending watcher work. Defaults to 30,000.",
      ),
    recipeRecency: z
      .boolean()
      .optional()
      .describe(
        "Track per-recipe `last_run_at` + `run_count` in the `recipe_recency` table; surfaces inline on `recipes --json` for agent-host ranking. Default `true` (opt-out). Set `false` to short-circuit every write — no rows ever land. Local-only — no upload primitive. See `docs/architecture.md` § `recipe_recency`.",
      ),
    testReads: z
      .array(
        z
          .object({
            test: z.string().min(1),
            globs: z.array(z.string().min(1)).min(1),
          })
          .strict()
          .superRefine((entry, ctx) => {
            const testIssue = testReadsPathIssue(entry.test);
            if (testIssue !== null) {
              ctx.addIssue({
                code: "custom",
                path: ["test"],
                message: `testReads test ${testIssue}`,
              });
            }
            entry.globs.forEach((glob, index) => {
              const issue = testReadsPathIssue(glob);
              if (issue !== null) {
                ctx.addIssue({
                  code: "custom",
                  path: ["globs", index],
                  message: `testReads glob ${issue}`,
                });
              } else if (compileSqliteGlob(glob.trim()) === null) {
                ctx.addIssue({
                  code: "custom",
                  path: ["globs", index],
                  message: "testReads glob is not a valid SQLite GLOB pattern.",
                });
              }
            });
          }),
      )
      .optional()
      .describe(
        "Declare files a test reads at run time instead of importing, so `codemap affected` selects it when a matching file changes. `test` is a project-relative test path; `globs` are SQLite GLOB patterns (`*` matches `/` too). Used by `affected` only — no `dependencies` rows are written. Default none.",
      ),
    churn: z
      .object({
        halfLifeDays: z
          .number()
          .positive()
          .optional()
          .describe(
            "Exponential half-life (days) for `file_churn.weighted_commits`. Default `90`.",
          ),
        since: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Git revision (commit/tag/branch) — only commits after this ref contribute to churn. CLI `--churn-since` overrides.",
          ),
        file: z
          .string()
          .min(1)
          .optional()
          .describe(
            "JSON array of `file_churn` rows (relative to project root). Used when git churn is unavailable; also loadable via `codemap ingest-churn`.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Git churn ingest for `file_churn` (runs after every index pass).",
      ),
    synthesis: z
      .object({
        heuristicCalls: z
          .boolean()
          .optional()
          .describe(
            "Post-index heuristic `calls` edges: JSX parent→child composition plus EventEmitter handler dispatch (`.on` / `.emit`). Default `false` — AST `calls` row counts unchanged until enabled.",
          ),
      })
      .strict()
      .optional()
      .describe("Optional synthesis passes after bindings/call resolve."),
    apply: z
      .object({
        autoApplyRecipes: z
          .array(z.string().min(1))
          .optional()
          .describe(
            "Recipe ids allowed with `--yes` without interactive confirm. Empty/omitted = no allowlist gate. `--force` bypasses.",
          ),
      })
      .strict()
      .optional()
      .describe("Apply-engine policy (substrate-shaped fix executor)."),
    boundaries: z
      .array(
        z
          .object({
            name: z
              .string()
              .min(1)
              .describe(
                "Stable identifier surfaced as `rule_name` in `rule-violations` rows.",
              ),
            from_glob: z
              .string()
              .min(1)
              .describe(
                "SQLite GLOB matched against the file doing the import.",
              ),
            to_glob: z
              .string()
              .min(1)
              .describe(
                "SQLite GLOB matched against the project file being imported.",
              ),
            action: z
              .enum(["deny", "allow"])
              .optional()
              .describe(
                "`deny` rules surface as violations; `allow` rules reserve the slot for future whitelist semantics. Defaults to `deny` when omitted.",
              ),
          })
          .strict(),
      )
      .optional()
      .describe(
        "Architecture-boundary rules. Each row is reconciled into the `boundary_rules` table at index time and matched against every import by the bundled `rule-violations` recipe.",
      ),
    rules: z
      .array(
        z.discriminatedUnion("kind", [
          z
            .strictObject({
              kind: z.literal("banned-import"),
              name: z
                .string()
                .min(1)
                .describe(
                  "Stable identifier surfaced in `rule-violations` rows.",
                ),
              from: z
                .string()
                .min(1)
                .optional()
                .describe(
                  "SQLite GLOB matched against `imports.file_path`. Defaults to `*` (every indexed file).",
                ),
              source: z
                .string()
                .min(1)
                .describe(
                  "SQLite GLOB matched against the module specifier (`imports.source`) or its resolved path (`imports.resolved_path`). An exact string matches exactly; `*` / `?` / `[abc]` are glob metacharacters.",
                ),
              message: z
                .string()
                .optional()
                .describe("Optional text surfaced on every matching row."),
            })
            .describe("Imports whose specifier matches `source`."),
          z
            .strictObject({
              kind: z.literal("banned-call"),
              name: z
                .string()
                .min(1)
                .describe(
                  "Stable identifier surfaced in `rule-violations` rows.",
                ),
              from: z
                .string()
                .min(1)
                .optional()
                .describe(
                  "SQLite GLOB matched against `calls.file_path`. Defaults to `*` (every indexed file).",
                ),
              callee: z
                .string()
                .min(1)
                .describe(
                  "SQLite GLOB matched against `calls.callee_name`, e.g. `console.log` or `eval`. An exact string matches exactly; `*` / `?` / `[abc]` are glob metacharacters.",
                ),
              message: z
                .string()
                .optional()
                .describe("Optional text surfaced on every matching row."),
            })
            .describe("Calls whose callee name matches `callee`."),
        ]),
      )
      .superRefine((rules, ctx) => {
        // `name` is the PRIMARY KEY of both rule tables and is surfaced as
        // `rule_name`, so a per-kind duplicate would fail the INSERT with a raw
        // UNIQUE error from inside the index run instead of naming the entry.
        const firstIndexByKey = new Map<string, number>();
        rules.forEach((rule, index) => {
          const key = `${rule.kind} ${rule.name}`;
          const firstIndex = firstIndexByKey.get(key);
          if (firstIndex === undefined) {
            firstIndexByKey.set(key, index);
            return;
          }
          ctx.addIssue({
            code: "custom",
            path: [index, "name"],
            message: `Duplicate ${rule.kind} rule name "${rule.name}" (also at rules.${firstIndex}); names must be unique within a kind.`,
          });
        });
      })
      .optional()
      .describe(
        "Declarative rule packs. Each entry is reconciled into `banned_import_rules` / `banned_call_rules` at index time and matched against every import and call by the bundled `rule-violations` recipe. Rows are predicates, not verdicts.",
      ),
  })
  .strict();

/**
 * Inferred from {@link codemapUserConfigSchema}.
 */
export type CodemapUserConfig = z.infer<typeof codemapUserConfigSchema>;

function formatCodemapConfigError(error: z.ZodError, config: unknown): string {
  return error.issues
    .map((issue) => {
      const path =
        issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
      const [key, index] = issue.path;
      if (
        key === "gates" &&
        typeof index === "number" &&
        typeof config === "object" &&
        config !== null &&
        "gates" in config &&
        Array.isArray(config.gates)
      ) {
        const gate: unknown = config.gates[index];
        if (
          typeof gate === "object" &&
          gate !== null &&
          "name" in gate &&
          typeof gate.name === "string" &&
          gate.name.trim() !== ""
        ) {
          return `${path} (gate "${gate.name}"): ${issue.message}`;
        }
      }
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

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

/**
 * Runtime validation for {@link CodemapUserConfig} (from JSON, `defineConfig`, or API).
 *
 * @throws TypeError when the shape is invalid or unknown keys are present.
 */
export function parseCodemapUserConfig(config: unknown): CodemapUserConfig {
  const result = codemapUserConfigSchema.safeParse(config);
  if (!result.success) {
    throw new TypeError(
      `Codemap config: ${formatCodemapConfigError(result.error, config)}`,
    );
  }
  return result.data;
}

/**
 * Helper for `export default defineConfig({ ... })` in `.codemap/config.ts`.
 */
export function defineConfig(config: CodemapUserConfig): CodemapUserConfig {
  return parseCodemapUserConfig(config);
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
 * Merge user config with defaults (absolute paths, default DB location, tsconfig discovery).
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
  const parsed = user !== undefined ? parseCodemapUserConfig(user) : undefined;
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
    : parsed?.databasePath
      ? resolve(absRoot, parsed.databasePath)
      : join(stateDir, STATE_DB_NAME);
  const include =
    parsed?.include !== undefined
      ? [...parsed.include]
      : [...DEFAULT_INCLUDE_PATTERNS];
  const excludeDirNames = new Set<string>(
    parsed?.excludeDirNames !== undefined
      ? parsed.excludeDirNames
      : DEFAULT_EXCLUDE_DIR_NAMES,
  );
  let tsconfigPath: string | null;
  if (parsed?.tsconfigPath === null) {
    tsconfigPath = null;
  } else if (parsed?.tsconfigPath) {
    tsconfigPath = resolve(absRoot, parsed.tsconfigPath);
  } else {
    tsconfigPath = NEAREST_TSCONFIG;
  }

  // CLI > config (mirrors `--root` / `--state-dir`); explicit log on
  // override so quiet-divergence from `.codemap/config.ts` is visible.
  let fts5: boolean;
  if (opts.fts5Cli === true) {
    fts5 = true;
    if (parsed?.fts5 === false) {
      console.error("[fts5] CLI override: enabled despite config fts5=false");
    }
  } else {
    fts5 = parsed?.fts5 === true;
  }

  let clonesEnabled: boolean;
  if (opts.clonesCli === true) {
    clonesEnabled = true;
    if (parsed?.clones?.enabled === false) {
      console.error(
        "[clones] CLI override: enabled despite config clones.enabled=false",
      );
    }
  } else {
    clonesEnabled = parsed?.clones?.enabled === true;
  }
  const clones = {
    enabled: clonesEnabled,
    minTokens: parsed?.clones?.minTokens ?? DEFAULT_MIN_CLONE_TOKENS,
    mode: parsed?.clones?.mode ?? ("strict" as const),
  };

  const boundaries = (parsed?.boundaries ?? []).map((rule) => ({
    name: rule.name,
    from_glob: rule.from_glob,
    to_glob: rule.to_glob,
    action: rule.action ?? "deny",
  }));

  const rules: ReadonlyArray<ResolvedRulePack> = (parsed?.rules ?? []).map(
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
  const recipeRecency = parsed?.recipeRecency !== false;

  const heuristicCalls = parsed?.synthesis?.heuristicCalls === true;

  const churnHalfLifeDays = parsed?.churn?.halfLifeDays ?? 90;
  const churnFile = parsed?.churn?.file
    ? resolve(absRoot, parsed.churn.file)
    : null;
  let churnSince: string | null = parsed?.churn?.since ?? null;
  if (opts.churnSinceCli !== undefined && opts.churnSinceCli !== "") {
    churnSince = opts.churnSinceCli;
    if (parsed?.churn?.since && parsed.churn.since !== opts.churnSinceCli) {
      console.error(
        `[churn] CLI override: --churn-since ${opts.churnSinceCli} (config churn.since ignored)`,
      );
    }
  }

  const autoApply = parsed?.apply?.autoApplyRecipes;
  const applyAutoApplyRecipes =
    autoApply !== undefined && autoApply.length > 0
      ? [...autoApply]
      : undefined;

  return {
    root: absRoot,
    gates: parsed?.gates ?? [],
    stateDir,
    databasePath,
    ephemeral,
    include,
    excludeDirNames,
    skipBundledFiles: parsed?.skipBundledFiles !== false,
    tsconfigPath,
    fts5,
    clones,
    configured: {
      fts5: parsed?.fts5 ?? null,
      clones: { ...clones, enabled: parsed?.clones?.enabled ?? null },
    },
    loadedAt: Date.now(),
    boundaries,
    rules,
    autoIndex: parsed?.autoIndex !== false,
    watchSyncTimeoutMs: parsed?.watchSyncTimeoutMs ?? 30_000,
    recipeRecency,
    testReads: parsed?.testReads ?? [],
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
      return parseCodemapUserConfig(out);
    }
    if (def && typeof def === "object") {
      return parseCodemapUserConfig(def);
    }
    return undefined;
  };

  if (explicitPath) {
    if (explicitPath.endsWith(".json")) {
      if (!existsSync(explicitPath)) return undefined;
      const raw = await readJsonFile(explicitPath);
      return parseCodemapUserConfig(raw);
    }
    return tryImport(explicitPath);
  }

  const stateDir = opts.stateDir ?? resolveStateDir({ root });
  for (const basename of STATE_CONFIG_BASENAMES) {
    const candidate = join(stateDir, basename);
    if (basename.endsWith(".json")) {
      if (existsSync(candidate)) {
        const raw = await readJsonFile(candidate);
        return parseCodemapUserConfig(raw);
      }
      continue;
    }
    const fromImport = await tryImport(candidate);
    if (fromImport) return parseCodemapUserConfig(fromImport);
  }

  return undefined;
}
