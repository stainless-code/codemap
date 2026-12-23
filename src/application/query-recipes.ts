import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { resolveAgentsTemplateDir } from "../agents-template-path";
import { getProjectRoot, getStateDir } from "../runtime";
import { renderRecipeActionCommands } from "./apply-command-template";
import { closestQueryNames } from "./query-errors";
import {
  recipeParamValuesFromResolved,
  resolveRecipeParams,
} from "./recipe-params";
import type { RecipeParamValues } from "./recipe-params";
import { loadAllRecipes, resolveRecipeAnchor } from "./recipes-loader";
import type {
  LoadedRecipe,
  RecipeAnchor,
  RecipePlanHints,
} from "./recipes-loader";
import type { PreparedQueryScope } from "./scoped-index";
import { resolveStateDir } from "./state-dir";

export type {
  RecipeAction,
  RecipeParam,
  RecipeAnchor,
  RecipePlanHints,
  RecipePlanScope,
} from "./recipes-loader";
import type { RecipeAction, RecipeParam } from "./recipes-loader";

/**
 * Catalog entry surfaced to `recipes --json`, the `codemap://recipes` MCP
 * resource, and the per-id `codemap://recipes/{id}` lookup. Backwards-compat
 * shape with three extensions added in Tracer 4:
 *
 * - **`body`** — full Markdown body of the sibling `<id>.md` (when present);
 *   description is the first non-empty line of that body.
 * - **`source`** — `"bundled"` (ships with the npm package) or `"project"`
 *   (loaded from `<state-dir>/recipes/`).
 * - **`shadows`** — `true` when a project recipe overrides a bundled recipe
 *   of the same id (per plan §9 Q-E — agents read this at session start to
 *   know when a recipe behaves differently from the documented bundled
 *   version). Absent / `false` for non-shadowing entries.
 * - **`params`** — declared recipe parameters in bind order, when the recipe
 *   is parametrised. Each entry carries `name` / `type` / `required` /
 *   `default` / `description`; the same shape `application/recipe-params.ts`
 *   validates against before SQL binding. Omitted on recipes that take no
 *   params.
 * - **`anchor`** — what the scoped-index planner anchors the recipe on:
 *   `symbol`, `file`, or `global`. Always resolved (declared frontmatter first,
 *   then derived from params, then `global`), so every catalog entry carries
 *   one and `codemap recipes` / `recipes --json` expose it.
 */
export interface QueryRecipeCatalogEntry {
  id: string;
  description: string;
  category: string;
  example: string;
  body?: string;
  sql: string;
  actions?: RecipeAction[];
  params?: RecipeParam[];
  anchor: RecipeAnchor;
  /**
   * Planner hints the recipe declares about the graph its SQL walks past the
   * anchor (`plan_scope`, `plan_depth_param`, `plan_prefix`). Omitted when it
   * declares none — the planner's one-hop default then applies.
   */
  plan?: RecipePlanHints;
  source: "bundled" | "project";
  shadows?: boolean;
}

/**
 * Bundled `.sql` + `.md` recipe directory. Derived off
 * `resolveAgentsTemplateDir()` (which already handles the source-vs-dist
 * depth difference — the bundler flattens every chunk into `dist/`, so a
 * file deeper in `src/` has different hop-count to repo-root in each
 * mode). Same shape as `resolveAgentContentDir()`.
 */
export function resolveBundledRecipesDir(): string {
  return join(resolveAgentsTemplateDir(), "..", "recipes");
}

/**
 * Returns `<state-dir>/recipes/` if it exists as a directory, else
 * `undefined`. Per plan §9 Q-C, root-only — no walk-up; same root the
 * CLI's `--root` / `CODEMAP_ROOT` resolves to. Honors `--state-dir` /
 * `CODEMAP_STATE_DIR` via {@link resolveStateDir} when `stateDir` is
 * passed (relative flag) or when the runtime config is initialised.
 */
export function resolveProjectRecipesDir(
  projectRoot: string,
  stateDir?: string | undefined,
): string | undefined {
  const stateRoot =
    stateDir !== undefined
      ? resolveStateDir({ root: projectRoot, cliFlag: stateDir })
      : resolveStateDir({ root: projectRoot });
  const dir = join(stateRoot, "recipes");
  if (!existsSync(dir)) return undefined;
  if (!statSync(dir).isDirectory()) return undefined;
  return dir;
}

/**
 * Module-cached registry — populated lazily on first access (loader is pure;
 * the cache means we pay the filesystem read once per process lifetime per
 * plan §9 Q-B). Cache key includes `projectDir` so that a process running
 * against multiple roots (test fixtures, multi-root MCP sessions later)
 * re-resolves when the root changes.
 *
 * Per Tracer 5: `actions` come from YAML frontmatter on each `<id>.md` for
 * BOTH bundled and project recipes — uniform shape, no special-casing.
 */
let cachedRegistry: LoadedRecipe[] | undefined;
let cachedRegistryProjectDir: string | undefined;
let projectRootOverride: string | undefined;
let stateDirOverride: string | undefined;

/**
 * Resolve the project root for project-recipe discovery without requiring
 * `initCodemap()`. The CLI parser validates `--recipe <id>` / `recipes --json`
 * via `getQueryRecipeSql` / `listQueryRecipeCatalog` BEFORE `bootstrapCodemap`
 * runs, so `getProjectRoot()` throws and the loader silently falls back to
 * bundled-only. `main.ts` plumbs the already-resolved `--root` (or
 * `CODEMAP_ROOT` / `cwd` default from `parseBootstrapArgs`) here right after
 * argv parse, giving the loader a project root before bootstrap.
 *
 * Single source of truth: same `root` value `bootstrapCodemap` resolves to
 * — no parallel walk-up heuristic. Cache invalidates when root or
 * `stateDir` changes.
 */
export function setQueryRecipesProjectRoot(
  root: string | undefined,
  stateDir?: string | undefined,
): void {
  if (projectRootOverride === root && stateDirOverride === stateDir) return;
  projectRootOverride = root;
  stateDirOverride = stateDir;
  cachedRegistry = undefined;
  cachedRegistryProjectDir = undefined;
}

function resolveRecipesProjectDir(root: string): string | undefined {
  if (stateDirOverride !== undefined) {
    return resolveProjectRecipesDir(root, stateDirOverride);
  }
  try {
    if (getProjectRoot() === root) {
      const dir = join(getStateDir(), "recipes");
      if (!existsSync(dir)) return undefined;
      if (!statSync(dir).isDirectory()) return undefined;
      return dir;
    }
  } catch {
    // Runtime not initialised — fall back to default `.codemap`.
  }
  return resolveProjectRecipesDir(root);
}

function resolveCurrentProjectRoot(): string | undefined {
  if (projectRootOverride !== undefined) return projectRootOverride;
  try {
    return getProjectRoot();
  } catch {
    return undefined;
  }
}

function getRegistry(): LoadedRecipe[] {
  const root = resolveCurrentProjectRoot();
  const projectDir =
    root !== undefined ? resolveRecipesProjectDir(root) : undefined;

  if (cachedRegistry !== undefined && cachedRegistryProjectDir === projectDir) {
    return cachedRegistry;
  }

  cachedRegistry = loadAllRecipes({
    bundledDir: resolveBundledRecipesDir(),
    projectDir,
  });
  cachedRegistryProjectDir = projectDir;
  return cachedRegistry;
}

/**
 * Reset the module cache — test-only escape hatch for fixture swaps.
 */
export function _resetRecipesCacheForTests(): void {
  cachedRegistry = undefined;
  cachedRegistryProjectDir = undefined;
  projectRootOverride = undefined;
  stateDirOverride = undefined;
}

/**
 * Bundled read-only SQL for `codemap query --recipe <id>`. Backwards-compat
 * shim — derives from the registry; new callers should use the loader's
 * {@link LoadedRecipe} shape via `listQueryRecipeCatalog()` (richer fields:
 * `body`, `source`, `shadows`).
 */
export const QUERY_RECIPES: Record<
  string,
  { sql: string; description: string; actions?: RecipeAction[] }
> = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      const recipe = getRegistry().find((r) => r.id === prop);
      if (recipe === undefined) return undefined;
      return {
        sql: recipe.sql,
        description: recipe.description ?? recipe.id,
        ...(recipe.actions !== undefined ? { actions: recipe.actions } : {}),
      };
    },
    ownKeys() {
      return getRegistry().map((r) => r.id);
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== "string") return undefined;
      const recipe = getRegistry().find((r) => r.id === prop);
      if (recipe === undefined) return undefined;
      return {
        enumerable: true,
        configurable: true,
        value: {
          sql: recipe.sql,
          description: recipe.description ?? recipe.id,
          ...(recipe.actions !== undefined ? { actions: recipe.actions } : {}),
        },
      };
    },
  },
);

/**
 * Sorted recipe ids (same set as {@link QUERY_RECIPES}).
 */
export function listQueryRecipeIds(): string[] {
  return getRegistry().map((r) => r.id);
}

/**
 * Full catalog for **`codemap recipes --json`** and the
 * `codemap://recipes` MCP resource. Per Tracer 4, includes `body`,
 * `source`, and `shadows` fields on each entry.
 */
export function listQueryRecipeCatalog(): QueryRecipeCatalogEntry[] {
  return getRegistry().map((r) => buildCatalogEntry(r));
}

/**
 * Single-entry lookup for the `codemap://recipes/{id}` MCP resource and any
 * future `--recipe-json <id>` CLI shape. Returns `undefined` for unknown
 * ids; otherwise the same {@link QueryRecipeCatalogEntry} shape as the
 * full-catalog listing.
 */
export function getQueryRecipeCatalogEntry(
  id: string,
): QueryRecipeCatalogEntry | undefined {
  const recipe = getRegistry().find((r) => r.id === id);
  return recipe === undefined ? undefined : buildCatalogEntry(recipe);
}

function buildCatalogEntry(r: LoadedRecipe): QueryRecipeCatalogEntry {
  const entry: QueryRecipeCatalogEntry = {
    id: r.id,
    description: r.description ?? r.id,
    category:
      r.category ?? (r.source === "project" ? "Project recipes" : "Other"),
    example: recipeExample(r),
    sql: r.sql,
    anchor: resolveRecipeAnchor(r),
    source: r.source,
  };
  if (r.body !== undefined) entry.body = r.body;
  if (r.actions !== undefined) entry.actions = r.actions;
  if (r.params !== undefined) entry.params = r.params;
  if (r.plan !== undefined) entry.plan = r.plan;
  if (r.shadows) entry.shadows = true;
  return entry;
}

function quoteRecipeArg(arg: string): string {
  if (/^[a-zA-Z0-9_=.%-]+$/.test(arg)) return arg;
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

const EXAMPLE_VALUES = { string: "example", number: "1", boolean: "true" };

function recipeExample(recipe: LoadedRecipe): string {
  const args = ["codemap", "query", "--recipe", quoteRecipeArg(recipe.id)];
  for (const param of recipe.params ?? []) {
    if (param.required && param.default === undefined) {
      args.push(
        "--params",
        quoteRecipeArg(`${param.name}=${EXAMPLE_VALUES[param.type]}`),
      );
    }
  }
  return args.join(" ");
}

/**
 * Returns the SQL string for a recipe id, or `undefined` if unknown.
 */
export function getQueryRecipeSql(id: string): string | undefined {
  return getRegistry().find((r) => r.id === id)?.sql;
}

/**
 * Returns the per-row {@link RecipeAction} template for a recipe id, or
 * `undefined` if the recipe is unknown OR carries no actions. Recipe-only:
 * ad-hoc SQL never gets actions.
 */
export function getQueryRecipeActions(id: string): RecipeAction[] | undefined {
  return getRegistry().find((r) => r.id === id)?.actions;
}

/** {@link getQueryRecipeActions} with `{{param}}` command templates rendered. */
export function getQueryRecipeActionsRendered(
  id: string,
  params: RecipeParamValues | undefined,
): RecipeAction[] | undefined {
  const actions = getQueryRecipeActions(id);
  if (actions === undefined) return undefined;
  const resolved = resolveRecipeParams({
    recipeId: id,
    declared: getQueryRecipeParams(id),
    provided: params,
  });
  if (!resolved.ok) return actions;
  return renderRecipeActionCommands(
    actions,
    recipeParamValuesFromResolved(getQueryRecipeParams(id), resolved.values),
  );
}

/**
 * Returns the declared parameter list for a recipe id (in bind order), or
 * `undefined` if the recipe is unknown OR declares no params. Used by the
 * CLI / MCP / HTTP layers to validate caller-supplied params via
 * `application/recipe-params.ts` before SQL binding.
 */
export function getQueryRecipeParams(id: string): RecipeParam[] | undefined {
  return getRegistry().find((r) => r.id === id)?.params;
}

export function unknownQueryRecipeMessage(
  id: string,
  command = "codemap",
): string {
  const matches = closestQueryNames(id, listQueryRecipeIds());
  const hint = matches.length
    ? ` Did you mean ${matches.map((name) => `\`${name}\``).join(", ")}?`
    : "";
  return `${command}: unknown recipe "${id}".${hint} Run \`codemap recipes <term>\` to search the catalog.`;
}

/**
 * The planner scope of one recipe run: its anchor, the params the run binds
 * (defaults applied), the SQL the plan scopes by-name tables from, and the
 * graph walk it declares. `undefined` for an unknown recipe or invalid params —
 * the run itself reports those; the scope is only an indexing hint.
 */
export function buildRecipeScope(
  id: string,
  provided: RecipeParamValues | undefined,
): PreparedQueryScope | undefined {
  const entry = getQueryRecipeCatalogEntry(id);
  if (entry === undefined) return undefined;
  const resolved = resolveRecipeParams({
    recipeId: id,
    declared: entry.params,
    provided,
  });
  if (!resolved.ok) return undefined;
  const params = recipeParamValuesFromResolved(entry.params, resolved.values);
  return {
    anchor: entry.anchor,
    params,
    sql: entry.sql,
    plan: entry.plan,
    mentionsOnly: isMentionsOnlyRecipe(entry, params),
  };
}

/**
 * Bundled recipes whose rows each come from parsing one file, matched by
 * `<name> = ?`. No import, alias or re-export in another file can change them.
 * A recipe that reads `bindings`, `dependencies`, `type_heritage` or
 * `imports.resolved_path`, or that walks calls, does not belong here, unless it
 * reads them only for a param in {@link CROSS_FILE_PARAMS}.
 */
const MENTIONS_ONLY_RECIPES: ReadonlySet<string> = new Set([
  "add-jsdoc-deprecated",
  "deprecated-usages",
  "find-call-sites",
  "find-import-sites",
  "find-jsx-usages",
  "find-references",
  "find-symbol-definitions",
  "find-write-sites",
]);

/** The param that makes a recipe listed above follow imports to other files. */
const CROSS_FILE_PARAMS: Readonly<Record<string, string>> = {
  "find-import-sites": "module",
};

/** A project recipe has its own SQL, also when it reuses a bundled id. */
export function isMentionsOnlyRecipe(
  entry: Pick<QueryRecipeCatalogEntry, "id" | "source">,
  params: RecipeParamValues | undefined,
): boolean {
  if (entry.source !== "bundled" || !MENTIONS_ONLY_RECIPES.has(entry.id)) {
    return false;
  }
  const crossFile = CROSS_FILE_PARAMS[entry.id];
  return crossFile === undefined || !params?.[crossFile];
}

export function getQueryRecipeIdentity(
  id: string,
): readonly string[] | undefined {
  return getRegistry().find((recipe) => recipe.id === id)?.identity;
}
