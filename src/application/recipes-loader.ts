import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * One agent-facing follow-up for the rows of a recipe's result. An answer
 * carries it once: `{{row.name}}` in a command names the column that the caller
 * fills in. Ad-hoc SQL never carries actions.
 */
export interface RecipeAction {
  /** Stable kebab-case verb the agent can key off (`delete-file`, `flag-caller`, …). */
  type: string;
  /** Defaults to `false` when omitted. */
  auto_fixable?: boolean;
  /** Human prose for the agent to surface. */
  description?: string;
  /** `{{param}}` placeholders are filled from the recipe params. */
  command?: string;
}

export type RecipeParamType = "string" | "number" | "boolean";

export interface RecipeParam {
  name: string;
  type: RecipeParamType;
  required?: boolean;
  default?: string | number | boolean;
  description?: string;
}

export type RecipeAnchor = "symbol" | "file" | "global";

export const RECIPE_ANCHORS: readonly RecipeAnchor[] = [
  "symbol",
  "file",
  "global",
];

export const SYMBOL_ANCHOR_PARAMS: ReadonlySet<string> = new Set([
  "name",
  "symbol",
  "symbol_name",
  "callee",
  "component_name",
  "imported_name",
]);

export const FILE_ANCHOR_PARAMS: ReadonlySet<string> = new Set([
  "file",
  "file_path",
  "path",
  "in_file",
  "changed_files",
]);

export type RecipePlanScope =
  | "neighbours"
  | "importers"
  | "calls"
  | "ancestors"
  | "descendants";

export const RECIPE_PLAN_SCOPES: readonly RecipePlanScope[] = [
  "neighbours",
  "importers",
  "calls",
  "ancestors",
  "descendants",
];

export interface RecipePlanHints {
  scope: RecipePlanScope;
  depthParam?: string;
  prefixParams: readonly string[];
}

// Undeclared recipes fall back to `global` — a partial index must never answer a whole-repo question.
// Symbol params win over file params.
export function deriveRecipeAnchor(
  params: readonly RecipeParam[] | undefined,
): RecipeAnchor {
  const names = (params ?? []).map((p) => p.name);
  if (names.some((n) => SYMBOL_ANCHOR_PARAMS.has(n))) return "symbol";
  if (names.some((n) => FILE_ANCHOR_PARAMS.has(n))) return "file";
  return "global";
}

export function resolveRecipeAnchor(
  recipe: Pick<LoadedRecipe, "anchor" | "params">,
): RecipeAnchor {
  return recipe.anchor ?? deriveRecipeAnchor(recipe.params);
}

export interface LoadedRecipe {
  id: string;
  sql: string;
  description: string | undefined;
  body: string | undefined;
  actions: RecipeAction[] | undefined;
  params: RecipeParam[] | undefined;
  category?: string;
  identity?: string[];
  anchor?: RecipeAnchor;
  plan?: RecipePlanHints;
  source: "bundled" | "project";
  shadows: boolean;
}

export interface LoadRecipesOpts {
  bundledDir: string;
  projectDir: string | undefined;
}

export function loadAllRecipes(opts: LoadRecipesOpts): LoadedRecipe[] {
  const bundled = readRecipesFromDir(opts.bundledDir, "bundled");
  const project =
    opts.projectDir !== undefined
      ? readRecipesFromDir(opts.projectDir, "project")
      : [];
  return mergeRecipes(bundled, project);
}

export function mergeRecipes(
  bundled: LoadedRecipe[],
  project: LoadedRecipe[],
): LoadedRecipe[] {
  const projectIds = new Set(project.map((r) => r.id));
  const flaggedProject = project.map((r) => ({
    ...r,
    shadows: projectIds.has(r.id) && bundled.some((b) => b.id === r.id),
  }));
  const filteredBundled = bundled.filter((r) => !projectIds.has(r.id));
  return [...flaggedProject, ...filteredBundled].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
}

export function readRecipesFromDir(
  dir: string,
  source: "bundled" | "project",
): LoadedRecipe[] {
  if (!existsSync(dir)) return [];
  const stat = statSync(dir);
  if (!stat.isDirectory()) return [];

  const entries = readdirSync(dir);
  const recipes: LoadedRecipe[] = [];

  for (const entry of entries) {
    if (!entry.endsWith(".sql")) continue;
    const id = entry.slice(0, -".sql".length);
    if (id.length === 0) continue;
    const sqlPath = join(dir, entry);
    const sql = readFileSync(sqlPath, "utf8");
    validateRecipeSql(id, sqlPath, sql);

    const mdPath = join(dir, `${id}.md`);
    const md = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : undefined;
    const { actions, params, category, identity, anchor, plan, body } =
      md !== undefined
        ? extractFrontmatterAndBody(md, { id, path: mdPath })
        : {
            actions: undefined,
            params: undefined,
            category: undefined,
            identity: undefined,
            anchor: undefined,
            plan: undefined,
            body: undefined,
          };
    const description =
      body !== undefined ? firstNonEmptyLine(body) : undefined;

    recipes.push({
      id,
      sql,
      description,
      body,
      actions,
      params,
      ...(category !== undefined && { category }),
      ...(identity !== undefined && { identity }),
      ...(anchor !== undefined && { anchor }),
      ...(plan !== undefined && { plan }),
      source,
      shadows: false,
    });
  }

  return recipes.sort((a, b) => a.id.localeCompare(b.id));
}

// The runtime `PRAGMA query_only=1` backstop in `executeQuery` stays as the
// safety net for anything this lexical scan can't catch.
export function validateRecipeSql(
  id: string,
  sqlPath: string,
  sql: string,
): void {
  if (isEffectivelyEmpty(sql)) {
    throw new Error(
      `Recipe "${id}" at ${sqlPath} is empty (no SQL after stripping -- comments and whitespace).`,
    );
  }
  const firstKeyword = firstSqlKeyword(sql);
  if (firstKeyword !== undefined && DML_DDL_DENY.has(firstKeyword)) {
    throw new Error(
      `Recipe "${id}" at ${sqlPath} starts with "${firstKeyword}" — recipes must be read-only. Use \`codemap query --save-baseline\` for capturing rows; the runtime PRAGMA query_only=1 guard would also reject this at execution time.`,
    );
  }
}

const DML_DDL_DENY = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "CREATE",
  "ALTER",
  "ATTACH",
  "DETACH",
  "REPLACE",
  "TRUNCATE",
  "VACUUM",
  "PRAGMA",
]);

/**
 * Ad-hoc SQL (CLI, MCP, HTTP) must start with a read statement. An allow-list
 * fails closed: statements that touch the filesystem even on a read-only,
 * `query_only` connection (ATTACH, DETACH, `VACUUM INTO`) are rejected, and so
 * is anything the keyword scanner cannot classify.
 */
const AD_HOC_READ_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "VALUES",
  "EXPLAIN",
  // Writing pragmas reach execution and fail on the read-only connection.
  "PRAGMA",
]);

export function assertAdHocSqlAllowed(sql: string): void {
  const keyword = firstSqlKeyword(sql);
  if (keyword === undefined || !AD_HOC_READ_KEYWORDS.has(keyword)) {
    throw new Error(
      `${keyword ?? "This statement"} is not allowed in queries (ad-hoc SQL must start with SELECT, WITH, VALUES, EXPLAIN or PRAGMA)`,
    );
  }
}

// Scans in lexical order the way SQLite does, so a `/*` inside a `--` line
// comment cannot hide the statement that follows it.
export function firstSqlKeyword(sql: string): string | undefined {
  let i = 0;
  while (i < sql.length) {
    // `;` separates statements; a leading empty statement still runs the next one.
    if (/\s/.test(sql[i]!) || sql[i] === ";") {
      i++;
    } else if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      if (end === -1) return undefined;
      i = end + 1;
    } else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) return undefined;
      i = end + 2;
    } else {
      const match = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
      return match === null ? undefined : match[0].toUpperCase();
    }
  }
  return undefined;
}

function stripLineComments(sql: string): string {
  // Strip block comments first so that pure-comment recipes trip the empty-recipe check.
  const noBlock = sql.replace(/\/\*[\s\S]*?\*\//g, "");
  return noBlock
    .split("\n")
    .map((line) => {
      const idx = line.indexOf("--");
      return idx === -1 ? line : line.slice(0, idx);
    })
    .join("\n");
}

function isEffectivelyEmpty(sql: string): boolean {
  return stripLineComments(sql).trim().length === 0;
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    return trimmed.replace(/^#+\s+/, "");
  }
  return undefined;
}

export function extractFrontmatterAndBody(
  md: string,
  source?: { id: string; path: string } | undefined,
): {
  actions: RecipeAction[] | undefined;
  params: RecipeParam[] | undefined;
  category: string | undefined;
  identity: string[] | undefined;
  anchor: RecipeAnchor | undefined;
  plan: RecipePlanHints | undefined;
  body: string;
} {
  const startMatch = md.match(/^---\r?\n/);
  if (startMatch === null) {
    return {
      actions: undefined,
      params: undefined,
      category: undefined,
      identity: undefined,
      anchor: undefined,
      plan: undefined,
      body: md,
    };
  }
  const afterStart = md.slice(startMatch[0].length);
  const endMatch = afterStart.match(/\n---\r?\n/);
  if (endMatch === null) {
    return {
      actions: undefined,
      params: undefined,
      category: undefined,
      identity: undefined,
      anchor: undefined,
      plan: undefined,
      body: md,
    };
  }
  const fmText = afterStart.slice(0, endMatch.index);
  const body = afterStart.slice(endMatch.index! + endMatch[0].length);
  const actions = parseActionsFromFrontmatter(fmText);
  const params = parseParamsFromFrontmatter(fmText);
  const identity = scanFrontmatterBlock(fmText, "identity", parseIdentityList);
  const rawCategory = fmText.match(/^category:[ \t]*([^\r\n]*)/m)?.[1];
  const category =
    rawCategory === undefined ? undefined : parseScalar(rawCategory);
  const anchor = parseAnchorFromFrontmatter(fmText, source);
  return {
    actions,
    params,
    category:
      typeof category === "string" && category.trim()
        ? category.trim()
        : undefined,
    identity,
    anchor,
    plan: parsePlanHintsFromFrontmatter(fmText, params, anchor, source),
    body,
  };
}

function parseAnchorFromFrontmatter(
  fm: string,
  source?: { id: string; path: string } | undefined,
): RecipeAnchor | undefined {
  const raw = fm.match(/^anchor:[ \t]*([^\r\n]*)/m)?.[1];
  if (raw === undefined) return undefined;
  const value = parseScalar(stripYamlComment(raw));
  if (typeof value === "string") {
    const anchor = RECIPE_ANCHORS.find((candidate) => candidate === value);
    if (anchor !== undefined) return anchor;
  }
  const where =
    source === undefined ? "" : `Recipe "${source.id}" at ${source.path}: `;
  throw new Error(
    `${where}anchor ${JSON.stringify(value)} is not valid; expected one of: ${RECIPE_ANCHORS.join(", ")}.`,
  );
}

function parsePlanHintsFromFrontmatter(
  fm: string,
  params: readonly RecipeParam[] | undefined,
  anchor: RecipeAnchor | undefined,
  source?: { id: string; path: string } | undefined,
): RecipePlanHints | undefined {
  const scope = parsePlanScope(fm, source);
  const depthParam = parsePlanParamRef(fm, "plan_depth_param", source);
  const prefixParam = parsePlanParamRef(fm, "plan_prefix", source);
  if (
    scope === undefined &&
    depthParam === undefined &&
    prefixParam === undefined
  ) {
    return undefined;
  }
  const where =
    source === undefined ? "" : `Recipe "${source.id}" at ${source.path}: `;
  const declared = new Set((params ?? []).map((param) => param.name));
  for (const [key, name] of [
    ["plan_depth_param", depthParam],
    ["plan_prefix", prefixParam],
  ] as const) {
    if (name !== undefined && !declared.has(name)) {
      throw new Error(
        `${where}${key} ${JSON.stringify(name)} is not a declared param; declare it under \`params:\` or drop the key.`,
      );
    }
  }
  const resolvedScope = scope ?? "neighbours";
  // Check against the effective anchor, declared or derived, so a recipe that
  // anchors by param still cannot declare a walk its anchor cannot start.
  const effectiveAnchor = anchor ?? deriveRecipeAnchor(params);
  assertPlanScopeMatchesAnchor(resolvedScope, effectiveAnchor, where);
  // A hint the planner cannot honour under-covers silently: `plan_prefix` is only
  // expanded for file anchors, and a depth cap only bounds a multi-hop walk.
  if (prefixParam !== undefined && effectiveAnchor !== "file") {
    throw new Error(
      `${where}plan_prefix ${JSON.stringify(prefixParam)} is only planned for a file anchor, but this recipe is anchored on ${JSON.stringify(effectiveAnchor)}.`,
    );
  }
  if (depthParam !== undefined && resolvedScope === "neighbours") {
    throw new Error(
      `${where}plan_depth_param ${JSON.stringify(depthParam)} needs a multi-hop plan_scope (${RECIPE_PLAN_SCOPES.filter((candidate) => candidate !== "neighbours").join(", ")}), but this recipe plans the default ${JSON.stringify("neighbours")} scope.`,
    );
  }
  return {
    scope: resolvedScope,
    ...(depthParam !== undefined && { depthParam }),
    prefixParams: prefixParam === undefined ? [] : [prefixParam],
  };
}

function parsePlanScope(
  fm: string,
  source?: { id: string; path: string } | undefined,
): RecipePlanScope | undefined {
  const raw = fm.match(/^plan_scope:[ \t]*([^\r\n]*)/m)?.[1];
  if (raw === undefined) return undefined;
  const value = parseScalar(stripYamlComment(raw));
  if (typeof value === "string") {
    const scope = RECIPE_PLAN_SCOPES.find((candidate) => candidate === value);
    if (scope !== undefined) return scope;
  }
  const where =
    source === undefined ? "" : `Recipe "${source.id}" at ${source.path}: `;
  throw new Error(
    `${where}plan_scope ${JSON.stringify(value)} is not valid; expected one of: ${RECIPE_PLAN_SCOPES.join(", ")}.`,
  );
}

function parsePlanParamRef(
  fm: string,
  key: "plan_depth_param" | "plan_prefix",
  source?: { id: string; path: string } | undefined,
): string | undefined {
  const raw = fm.match(new RegExp(`^${key}:[ \\t]*([^\\r\\n]*)`, "m"))?.[1];
  if (raw === undefined) return undefined;
  const value = parseScalar(stripYamlComment(raw));
  if (typeof value === "string" && value.length > 0) return value;
  const where =
    source === undefined ? "" : `Recipe "${source.id}" at ${source.path}: `;
  throw new Error(`${where}${key} must name a declared param.`);
}

function assertPlanScopeMatchesAnchor(
  scope: RecipePlanScope,
  anchor: RecipeAnchor,
  where: string,
): void {
  const wants =
    scope === "importers"
      ? (["file"] as const)
      : scope === "calls" || scope === "ancestors" || scope === "descendants"
        ? (["symbol"] as const)
        : undefined;
  if (wants === undefined) return;
  if (!wants.some((candidate) => candidate === anchor)) {
    throw new Error(
      `${where}plan_scope ${JSON.stringify(scope)} needs a ${wants.join("/")} anchor, but this recipe is anchored on ${JSON.stringify(anchor)}.`,
    );
  }
}

function parseActionsFromFrontmatter(fm: string): RecipeAction[] | undefined {
  return scanFrontmatterBlock(fm, "actions", parseActionList);
}

function parseParamsFromFrontmatter(fm: string): RecipeParam[] | undefined {
  return scanFrontmatterBlock(fm, "params", parseParamList);
}

function scanFrontmatterBlock<T>(
  fm: string,
  key: string,
  parseList: (lines: string[], startIdx: number) => T[],
): T[] | undefined {
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*$/.test(line)) continue;
    const keyMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*$/);
    if (keyMatch !== null && keyMatch[1] === key) {
      return parseList(lines, i + 1);
    }
  }
  return undefined;
}

function parseIdentityList(lines: string[], startIdx: number): string[] {
  const columns: string[] = [];
  for (const line of lines.slice(startIdx)) {
    if (/^[A-Za-z_]/.test(line)) break;
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const item = line.match(/^\s*-\s+(.+)$/);
    const column = item && parseScalar(item[1]!);
    if (
      typeof column !== "string" ||
      column.trim() === "" ||
      columns.includes(column)
    ) {
      throw new Error(
        "Recipe identity must be a block list of distinct column names.",
      );
    }
    columns.push(column);
  }
  if (columns.length === 0) {
    throw new Error("Recipe identity must declare at least one column.");
  }
  return columns;
}

function parseActionList(lines: string[], startIdx: number): RecipeAction[] {
  const out: RecipeAction[] = [];
  let i = startIdx;
  let current: RecipeAction | undefined;

  while (i < lines.length) {
    const line = lines[i]!;
    if (/^[A-Za-z_]/.test(line)) break;

    const itemMatch = line.match(/^\s*-\s+(\w+)\s*:\s*(.*)$/);
    if (itemMatch !== null) {
      if (current !== undefined) out.push(current);
      const [, key, raw] = itemMatch;
      const value = parseScalar(raw!);
      current = applyKey({ type: "" }, key!, value);
      i++;
      continue;
    }

    const contMatch = line.match(/^\s+(\w+)\s*:\s*(.*)$/);
    if (contMatch !== null && current !== undefined) {
      const [, key, raw] = contMatch;
      current = applyKey(current, key!, parseScalar(raw!));
      i++;
      continue;
    }

    break;
  }

  if (current !== undefined) out.push(current);
  return out.filter((a) => a.type.length > 0);
}

function parseParamList(lines: string[], startIdx: number): RecipeParam[] {
  const out: RecipeParam[] = [];
  let i = startIdx;
  let current: Partial<RecipeParam> | undefined;

  while (i < lines.length) {
    const line = lines[i]!;
    if (/^[A-Za-z_]/.test(line)) break;

    const itemMatch = line.match(/^\s*-\s+(\w+)\s*:\s*(.*)$/);
    if (itemMatch !== null) {
      if (current !== undefined) pushParam(out, current);
      const [, key, raw] = itemMatch;
      current = applyParamKey({}, key!, parseScalar(raw!));
      i++;
      continue;
    }

    const contMatch = line.match(/^\s+(\w+)\s*:\s*(.*)$/);
    if (contMatch !== null && current !== undefined) {
      const [, key, raw] = contMatch;
      current = applyParamKey(current, key!, parseScalar(raw!));
      i++;
      continue;
    }

    break;
  }

  if (current !== undefined) pushParam(out, current);
  return out.length === 0 ? [] : out;
}

function pushParam(out: RecipeParam[], param: Partial<RecipeParam>): void {
  if (param.name === undefined || param.type === undefined) return;
  out.push({
    name: param.name,
    type: param.type,
    ...(param.required !== undefined ? { required: param.required } : {}),
    ...(param.default !== undefined ? { default: param.default } : {}),
    ...(param.description !== undefined
      ? { description: param.description }
      : {}),
  });
}

function parseScalar(raw: string): string | boolean | number {
  // No comment stripping here: a `#` belongs to the value, so
  // `description: Fix #123` keeps its text.
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  const unquoted = stripSurroundingQuotes(trimmed);
  if (unquoted !== trimmed) return unquoted;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

export function stripSurroundingQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

// A quoted scalar is cut at its closing quote first, so `#` inside quotes survives.
function stripYamlComment(raw: string): string {
  const text = raw.trim();
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    const end = closingQuoteIndex(text, quote);
    if (end !== -1) return text.slice(0, end + 1);
  }
  const comment = /(?:^|\s)#/.exec(text);
  return comment === null ? text : text.slice(0, comment.index).trimEnd();
}

function closingQuoteIndex(text: string, quote: string): number {
  for (let i = 1; i < text.length; i++) {
    if (quote === '"' && text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === quote) return i;
  }
  return -1;
}

function applyKey(
  action: RecipeAction,
  key: string,
  value: string | boolean | number,
): RecipeAction {
  const next = { ...action };
  if (key === "type" && typeof value === "string") next.type = value;
  else if (key === "auto_fixable" && typeof value === "boolean")
    next.auto_fixable = value;
  else if (key === "description" && typeof value === "string")
    next.description = value;
  else if (key === "command" && typeof value === "string") next.command = value;
  // Unknown keys silently ignored (forward-compat).
  return next;
}

function applyParamKey(
  param: Partial<RecipeParam>,
  key: string,
  value: string | boolean | number,
): Partial<RecipeParam> {
  const next = { ...param };
  if (key === "name" && typeof value === "string") next.name = value;
  else if (
    key === "type" &&
    (value === "string" || value === "number" || value === "boolean")
  )
    next.type = value;
  else if (key === "required" && typeof value === "boolean")
    next.required = value;
  else if (key === "default") next.default = value;
  else if (key === "description" && typeof value === "string")
    next.description = value;
  return next;
}
