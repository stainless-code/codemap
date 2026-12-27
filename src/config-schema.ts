import { basename } from "node:path";

import { z } from "zod";

import { DEFAULT_MIN_CLONE_TOKENS } from "./constants";
import { didYouMean } from "./did-you-mean";
import { compileSqliteGlob } from "./glob-match";
import { REMOVED_SETTING_REASONS } from "./renames";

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

function duplicateNameIssues<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  messageOf: (item: T, firstIndex: number) => string,
  ctx: {
    addIssue(issue: {
      code: "custom";
      path: (string | number)[];
      message: string;
    }): void;
  },
): void {
  const firstIndexByKey = new Map<string, number>();
  items.forEach((item, index) => {
    const key = keyOf(item);
    const firstIndex = firstIndexByKey.get(key);
    if (firstIndex === undefined) {
      firstIndexByKey.set(key, index);
      return;
    }
    ctx.addIssue({
      code: "custom",
      path: [index, "name"],
      message: messageOf(item, firstIndex),
    });
  });
}

/**
 * Zod schema for user config (`<state-dir>/config.{ts,js,json}`, API).
 * Unknown keys are rejected (`.strict()`).
 */
export const codemapUserConfigSchema = z
  .object({
    gates: z
      .array(gateConfigSchema)
      .superRefine((gates, ctx) =>
        duplicateNameIssues(
          gates,
          (gate) => gate.name,
          (gate, firstIndex) =>
            `Duplicate gate name "${gate.name}" (also at gates.${firstIndex}); names must be unique.`,
          ctx,
        ),
      )
      .optional(),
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
        "Directory name segments to skip, also for files that Git tracks. Replaces the default list when set. The default list skips only untracked files, except below `node_modules` and `.git`.",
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
      .describe(
        "Build or refresh the index before queries. Defaults to true. When false, queries warn only when the index is behind the last commit or pending sync; uncommitted edits are not mentioned.",
      ),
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
    entryFiles: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Files that something loads without an import, for example by their folder: project-relative SQLite GLOB patterns (`*` matches `/` too). They count as entry files in addition to the ones Codemap knows by itself. Default none.",
      ),
    churn: z
      .object({
        halfLifeDays: z
          .number()
          .positive()
          .optional()
          .describe(
            "Days before HEAD after which a commit counts half in `file_churn.weighted_commits`. Default `90`.",
          ),
        since: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Git revision (commit/tag/branch) — only commits after this ref contribute to churn. CLI `--churn-since` overrides.",
          ),
        lines: z
          .boolean()
          .optional()
          .describe(
            "Count added and removed lines per file (`file_churn.lines_added` / `lines_removed`, shown by `churn-complexity`). Default `false`, because Git then compares every version of every file. Override at the CLI with `--with-churn-lines` (CLI wins; logs a stderr line on override).",
          ),
        file: z
          .string()
          .min(1)
          .optional()
          .describe(
            "JSON array of `file_churn` rows, such as for a project without Git (path relative to the project root). It replaces Git's history for all files, and Codemap reads it again when it changes.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Git churn ingest for `file_churn` (runs after every index pass).",
      ),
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
      .superRefine((boundaries, ctx) =>
        duplicateNameIssues(
          boundaries,
          (boundary) => boundary.name,
          (boundary, firstIndex) =>
            `Duplicate boundary rule name "${boundary.name}" (also at boundaries.${firstIndex}); names must be unique.`,
          ctx,
        ),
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
      .superRefine((rules, ctx) =>
        duplicateNameIssues(
          rules,
          (rule) => `${rule.kind} ${rule.name}`,
          (rule, firstIndex) =>
            `Duplicate ${rule.kind} rule name "${rule.name}" (also at rules.${firstIndex}); names must be unique within a kind.`,
          ctx,
        ),
      )
      .optional()
      .describe(
        "Declarative rule packs. Each entry is reconciled into `banned_import_rules` / `banned_call_rules` at index time and matched against every import and call by the bundled `rule-violations` recipe. Rows are predicates, not verdicts.",
      ),
    $schema: z
      .string()
      .optional()
      .describe(
        "Address of a JSON schema, for your editor. Codemap ignores it.",
      ),
  })
  .strict();

/**
 * Inferred from {@link codemapUserConfigSchema}.
 */
export type CodemapUserConfig = z.infer<typeof codemapUserConfigSchema>;

const SETTINGS = Object.keys(codemapUserConfigSchema.shape);

function formatCodemapConfigError(
  { issues }: z.ZodError,
  config: unknown,
): string {
  const lines = issues.map((issue) => {
    const gate = gateNameAt(config, issue.path);
    if (issue.code === "unrecognized_keys") {
      return issue.keys
        .map((key) => describeUnknownSetting(issue.path, key, gate))
        .join(" ");
    }
    const path =
      issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
    return `${path}${gate}: ${issue.message.replace(/\.?$/, ".")}`;
  });
  const isAtTop = issues.some(
    ({ code, path }) => code === "unrecognized_keys" && path.length === 0,
  );
  if (isAtTop) lines.push(`The settings are ${SETTINGS.join(", ")}.`);
  return lines.join(" ");
}

function gateNameAt(config: unknown, [key, index]: PropertyKey[]): string {
  if (
    key !== "gates" ||
    typeof index !== "number" ||
    typeof config !== "object" ||
    config === null ||
    !("gates" in config) ||
    !Array.isArray(config.gates)
  ) {
    return "";
  }
  const gate: unknown = config.gates[index];
  return typeof gate === "object" &&
    gate !== null &&
    "name" in gate &&
    typeof gate.name === "string" &&
    gate.name.trim() !== ""
    ? ` (gate "${gate.name}")`
    : "";
}

function describeUnknownSetting(
  path: PropertyKey[],
  key: string,
  gate: string,
): string {
  const hint = path.length === 0 ? didYouMean(key, SETTINGS) : "";
  return `"${[...path, key].map(String).join(".")}"${gate} is not a setting.${hint} Correct the name or delete it.`;
}

export interface ConfigSource {
  file?: string | undefined;
  baseCommit?: string | undefined;
}

function describeSource({ file, baseCommit }: ConfigSource): string {
  if (file === undefined) return "Codemap config";
  return baseCommit === undefined
    ? `Codemap config ${file}`
    : `Codemap config ${basename(file)} at the base commit ${baseCommit.slice(0, 10)}`;
}

/**
 * Runtime validation for {@link CodemapUserConfig} (from JSON, a module, or API).
 *
 * @throws TypeError when the shape is invalid or unknown keys are present. A setting that was removed only gives a warning.
 */
export function parseCodemapUserConfig(config: unknown): CodemapUserConfig {
  return parseConfigFrom({}, config);
}

export function parseConfigFrom(
  source: ConfigSource,
  config: unknown,
): CodemapUserConfig {
  const name = describeSource(source);
  let current = withoutRemovedSettings(config, source);
  let result = codemapUserConfigSchema.safeParse(current);
  if (!result.success && source.baseCommit !== undefined) {
    current = withoutUnknownSettings(current, result.error, name);
    result = codemapUserConfigSchema.safeParse(current);
  }
  if (!result.success) {
    throw new TypeError(
      `${name}: ${formatCodemapConfigError(result.error, current)}`,
    );
  }
  return result.data;
}

function withoutRemovedSettings(
  config: unknown,
  source: ConfigSource,
): unknown {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return config;
  }
  const kept = Object.entries(config).filter(([key]) => {
    const reason = REMOVED_SETTING_REASONS.get(key);
    if (reason !== undefined && source.baseCommit === undefined) {
      console.warn(
        `${describeSource(source)}: "${key}" has no effect any more. ${reason}. Delete it.`,
      );
    }
    return reason === undefined;
  });
  return Object.fromEntries(kept);
}

function withoutUnknownSettings(
  config: unknown,
  { issues }: z.ZodError,
  name: string,
): unknown {
  const copy = JSON.parse(JSON.stringify(config));
  for (const issue of issues) {
    if (issue.code !== "unrecognized_keys") continue;
    const parent = issue.path.reduce<object>(
      (value, key) => Reflect.get(value, key),
      copy,
    );
    for (const key of issue.keys) {
      Reflect.deleteProperty(parent, key);
      console.warn(
        `${name}: "${[...issue.path, key].map(String).join(".")}" is not a setting, so it has no effect.`,
      );
    }
  }
  return copy;
}

/**
 * Gives `export default defineConfig({ ... })` in `.codemap/config.ts` its types.
 * Codemap checks the config when it loads the file.
 */
export function defineConfig(config: CodemapUserConfig): CodemapUserConfig {
  return config;
}
