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
  LoadedRecipes,
  RecipeAnchor,
  RecipeMeasure,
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
  plan?: RecipePlanHints;
  measure?: RecipeMeasure;
  source: "bundled" | "project";
  shadows?: boolean;
}

export function resolveBundledRecipesDir(): string {
  return join(resolveAgentsTemplateDir(), "..", "recipes");
}

export function resolveProjectRecipesDir(
  projectRoot: string,
  stateDir?: string | undefined,
): string | undefined {
  const stateRoot =
    stateDir !== undefined
      ? resolveStateDir({ root: projectRoot, cliFlag: stateDir })
      : resolveStateDir({ root: projectRoot });
  return existingRecipesDir(stateRoot);
}

function existingRecipesDir(stateRoot: string): string | undefined {
  const dir = join(stateRoot, "recipes");
  if (!existsSync(dir)) return undefined;
  if (!statSync(dir).isDirectory()) return undefined;
  return dir;
}

let cachedRegistry: LoadedRecipes | undefined;
let cachedRegistryProjectDir: string | undefined;
let projectRootOverride: string | undefined;
let stateDirOverride: string | undefined;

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

function configuredStateDir(root: string): string | undefined {
  try {
    return getProjectRoot() === root ? getStateDir() : undefined;
  } catch {
    return undefined;
  }
}

function resolveRecipesProjectDir(root: string): string | undefined {
  if (stateDirOverride !== undefined) {
    return resolveProjectRecipesDir(root, stateDirOverride);
  }
  const stateDir = configuredStateDir(root);
  return stateDir === undefined
    ? resolveProjectRecipesDir(root)
    : existingRecipesDir(stateDir);
}

function resolveCurrentProjectRoot(): string | undefined {
  if (projectRootOverride !== undefined) return projectRootOverride;
  try {
    return getProjectRoot();
  } catch {
    return undefined;
  }
}

function loadRegistry(): LoadedRecipes {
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

const reportedErrors = new Set<string>();

function getRegistry(requestedId?: string): LoadedRecipe[] {
  const { recipes, brokenProjectRecipes } = loadRegistry();
  for (const [id, error] of brokenProjectRecipes) {
    const isAnswer = id === requestedId;
    if (isAnswer || reportedErrors.has(error)) continue;
    reportedErrors.add(error);
    console.error(`codemap: skipped a recipe. ${error}`);
  }
  return recipes;
}

function findRecipe(id: string): LoadedRecipe | undefined {
  return getRegistry(id).find((recipe) => recipe.id === id);
}

const RENAMED_RECIPES: ReadonlyMap<string, string> = new Map([
  ["churn-complexity-hotspots", "churn-complexity"],
  ["clone-hotspots", "files-by-duplicated-tokens"],
  ["find-leftover-console", "find-console-calls"],
  ["high-cognitive-complexity", "functions-by-cognitive-complexity"],
  ["high-crap-score", "symbols-by-crap-score"],
  ["stale-imports", "unused-imports"],
  ["untested-and-dead", "exported-functions-without-callers"],
  ["worst-covered-exports", "exports-by-coverage"],
]);

export function brokenRecipeError(id: string): string | undefined {
  return loadRegistry().brokenProjectRecipes.get(id) ?? renamedRecipeError(id);
}

export function renamedRecipeError(id: string): string | undefined {
  const renamed = RENAMED_RECIPES.get(id);
  return renamed && `"${id}" is now called "${renamed}".`;
}

export class RecipeError extends Error {}

export function _resetRecipesCacheForTests(): void {
  reportedErrors.clear();
  cachedRegistry = undefined;
  cachedRegistryProjectDir = undefined;
  projectRootOverride = undefined;
  stateDirOverride = undefined;
}

interface QueryRecipe {
  sql: string;
  description: string;
  actions?: RecipeAction[];
}

function findQueryRecipe(id: string): QueryRecipe | undefined {
  const recipe = findRecipe(id);
  if (recipe === undefined) return undefined;
  return {
    sql: recipe.sql,
    description: recipe.description ?? recipe.id,
    ...(recipe.actions !== undefined ? { actions: recipe.actions } : {}),
  };
}

export const QUERY_RECIPES: Record<string, QueryRecipe> = new Proxy(
  {},
  {
    get(_target, prop) {
      return typeof prop === "string" ? findQueryRecipe(prop) : undefined;
    },
    ownKeys() {
      return getRegistry().map((r) => r.id);
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== "string") return undefined;
      const value = findQueryRecipe(prop);
      if (value === undefined) return undefined;
      return { enumerable: true, configurable: true, value };
    },
  },
);

export function listQueryRecipeIds(): string[] {
  return getRegistry().map((r) => r.id);
}

export function listQueryRecipeCatalog(): QueryRecipeCatalogEntry[] {
  return getRegistry().map((r) => buildCatalogEntry(r));
}

export function getQueryRecipeCatalogEntry(
  id: string,
): QueryRecipeCatalogEntry | undefined {
  const recipe = findRecipe(id);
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
  if (r.measure !== undefined) entry.measure = r.measure;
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

export function getQueryRecipeSql(id: string): string | undefined {
  return findRecipe(id)?.sql;
}

export function getQueryRecipeActions(id: string): RecipeAction[] | undefined {
  return findRecipe(id)?.actions;
}

export function getQueryRecipeActionsRendered(
  id: string,
  params: RecipeParamValues | undefined,
): RecipeAction[] | undefined {
  const recipe = findRecipe(id);
  return recipe === undefined ? undefined : renderRecipeActions(recipe, params);
}

export function renderRecipeActions(
  { id, actions, params: declared }: LoadedRecipe,
  params: RecipeParamValues | undefined,
): RecipeAction[] | undefined {
  if (actions === undefined) return undefined;
  const resolved = resolveRecipeParams({
    recipeId: id,
    declared,
    provided: params,
  });
  if (!resolved.ok) return actions;
  return renderRecipeActionCommands(
    actions,
    recipeParamValuesFromResolved(declared, resolved.values),
  );
}

export function getQueryRecipeParams(id: string): RecipeParam[] | undefined {
  return findRecipe(id)?.params;
}

export function unknownQueryRecipeMessage(
  id: string,
  command = "codemap",
): string {
  const broken = brokenRecipeError(id);
  if (broken !== undefined) return `${command}: ${broken}`;
  const matches = closestQueryNames(id, listQueryRecipeIds());
  const hint = matches.length
    ? ` Did you mean ${matches.map((name) => `\`${name}\``).join(", ")}?`
    : "";
  return `${command}: unknown recipe "${id}".${hint} Run \`codemap recipes <term>\` to search the catalog.`;
}

export function buildRecipeScope(
  id: string,
  provided: RecipeParamValues | undefined,
  projectRoot?: string,
): PreparedQueryScope | undefined {
  const entry = getQueryRecipeCatalogEntry(id);
  if (entry === undefined) return undefined;
  const resolved = resolveRecipeParams({
    recipeId: id,
    declared: entry.params,
    provided,
    projectRoot,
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

const MENTIONS_ONLY_RECIPES: ReadonlySet<string> = new Set([
  "find-call-sites",
  "find-import-sites",
  "find-jsx-usages",
  "find-references",
]);

const PARAM_THAT_FOLLOWS_IMPORTS: Readonly<Record<string, string>> = {
  "find-import-sites": "module",
};

export function isMentionsOnlyRecipe(
  entry: Pick<QueryRecipeCatalogEntry, "id" | "source">,
  params: RecipeParamValues | undefined,
): boolean {
  if (entry.source !== "bundled" || !MENTIONS_ONLY_RECIPES.has(entry.id)) {
    return false;
  }
  const crossFile = PARAM_THAT_FOLLOWS_IMPORTS[entry.id];
  return crossFile === undefined || !params?.[crossFile];
}

export function getQueryRecipeIdentity(
  id: string,
): readonly string[] | undefined {
  return findRecipe(id)?.identity;
}
