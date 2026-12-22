import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * One agent-facing follow-up suggested for every row of a recipe's result.
 * Recipe authors hand-write this alongside the SQL (predictable: every row gets
 * the same template). Ad-hoc SQL never carries actions — recipe-only feature.
 *
 * `auto_fixable` defaults to `false` when omitted. `description` is human prose
 * for the agent to surface; `type` is a stable kebab-case verb the agent can
 * key off (`delete-file`, `split-barrel`, `flag-caller`, …).
 */
export interface RecipeAction {
  type: string;
  auto_fixable?: boolean;
  description?: string;
  /** Rendered with `{{param}}` placeholders via {@link renderRecipeActionCommands}. */
  command?: string;
}

/**
 * Declared type of a recipe parameter as it appears in `<id>.md` frontmatter.
 * Validated and coerced by `application/recipe-params.ts` before SQL binding.
 */
export type RecipeParamType = "string" | "number" | "boolean";

/**
 * One entry in a recipe's `params:` block-list frontmatter. `default` is
 * applied when the caller omits the param; `required: true` rejects missing
 * values. The hand-rolled YAML loader below recognises only this shape — no
 * inline-flow lists / nested objects.
 */
export interface RecipeParam {
  name: string;
  type: RecipeParamType;
  required?: boolean;
  default?: string | number | boolean;
  description?: string;
}

/**
 * What a recipe is anchored on — the planner's smallest useful file set.
 *
 * - `symbol` — a named symbol; the files declaring it plus the recipe's
 *   declared walk (`plan_scope`), one import hop out by default.
 * - `file` — a path (or a `plan_prefix` path prefix); the files themselves
 *   plus their imports and importers, or the reverse dependency closure.
 * - `global` — whole-repo answer (dead code, cycles, duplicates, rankings);
 *   requires a full index.
 *
 * Declared in `<id>.md` frontmatter as `anchor: symbol`. Undeclared recipes
 * derive one from their params ({@link deriveRecipeAnchor}) and fall back to
 * `global` — a partial index must never answer a whole-repo question.
 */
export type RecipeAnchor = "symbol" | "file" | "global";

export const RECIPE_ANCHORS: readonly RecipeAnchor[] = [
  "symbol",
  "file",
  "global",
];

/**
 * Params that name a symbol the recipe looks up by exact identifier. Kept in
 * sync with {@link deriveRecipeAnchor} and the planner's anchor-value picker.
 */
export const SYMBOL_ANCHOR_PARAMS: ReadonlySet<string> = new Set([
  "name",
  "symbol",
  "symbol_name",
  "callee",
  "component_name",
  "imported_name",
]);

/**
 * Params that name a project file (or file list). `changed_files` carries an
 * ASCII-RS-joined path list (`codemap affected` shape).
 */
export const FILE_ANCHOR_PARAMS: ReadonlySet<string> = new Set([
  "file",
  "file_path",
  "path",
  "in_file",
  "changed_files",
]);

/**
 * How a recipe's SQL moves through the graph past the anchor's one hop —
 * declared as `plan_scope:` frontmatter so the planner can plan the same
 * closure the run reads instead of guessing from the anchor alone.
 *
 * - `neighbours` (default) — the anchor's immediate neighbours: `dependencies`
 *   both ways from a file, or from the declaring files of a symbol.
 * - `importers` — reverse closure on `dependencies` (who transitively imports
 *   the anchor), capped by {@link RecipePlanHints.depthParam}.
 * - `calls` — bidirectional closure on the `calls` graph, capped by
 *   {@link RecipePlanHints.depthParam}.
 * - `ancestors` / `descendants` — `type_heritage` base/subtype chain, capped by
 *   {@link RecipePlanHints.depthParam}.
 *
 * A scope past one hop needs the persisted graph: with no usable index the
 * planner reports `mode: "full"` instead of printing an under-covered scope.
 */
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

/**
 * Planner hints from `<id>.md` frontmatter. Absent keys fall back to the
 * planner's one-hop default, so an unannotated recipe plans exactly as before.
 */
export interface RecipePlanHints {
  scope: RecipePlanScope;
  /**
   * Recipe param whose value caps the walk (`max_depth`, `depth`, …). Unset
   * means one hop — the same default the planner used for every anchor.
   */
  depthParam?: string;
  /**
   * File params whose value is a SQL `LIKE value || '%'` path PREFIX rather
   * than one exact path (`stale-imports` `in_file`), so the plan expands the
   * prefix to every included file under it.
   */
  prefixParams: readonly string[];
}

/**
 * Anchor derived from a recipe's declared params, or `global` when nothing
 * scopes it. Symbol params win over file params: `find-symbol-references`
 * (`name`, `file_path`) is anchored on the symbol, with the path as a
 * disambiguator. Authors override ambiguity with explicit frontmatter.
 */
export function deriveRecipeAnchor(
  params: readonly RecipeParam[] | undefined,
): RecipeAnchor {
  const names = (params ?? []).map((p) => p.name);
  if (names.some((n) => SYMBOL_ANCHOR_PARAMS.has(n))) return "symbol";
  if (names.some((n) => FILE_ANCHOR_PARAMS.has(n))) return "file";
  return "global";
}

/** Explicit `anchor:` frontmatter when present, else the derived anchor. */
export function resolveRecipeAnchor(
  recipe: Pick<LoadedRecipe, "anchor" | "params">,
): RecipeAnchor {
  return recipe.anchor ?? deriveRecipeAnchor(recipe.params);
}

/**
 * One loaded recipe — the canonical shape the loader returns. Bundled and
 * project recipes share this shape; `source` discriminates them. `shadows`
 * is true when a project recipe overrides a bundled recipe of the same id
 * (see plan §9 Q-E — agents read this at session start to know when a
 * recipe behaves differently from the documented bundled version).
 */
export interface LoadedRecipe {
  id: string;
  sql: string;
  description: string | undefined;
  body: string | undefined;
  actions: RecipeAction[] | undefined;
  params: RecipeParam[] | undefined;
  category?: string;
  identity?: string[];
  /** Declared anchor from frontmatter; unset means "derive from params". */
  anchor?: RecipeAnchor;
  /** Declared planner hints; unset means the planner's one-hop default. */
  plan?: RecipePlanHints;
  source: "bundled" | "project";
  shadows: boolean;
}

export interface LoadRecipesOpts {
  /**
   * Absolute path to the directory containing bundled recipe `.sql` files.
   * Resolved by the caller via `resolveBundledRecipesDir()` (npm package
   * layout — `templates/recipes/` next to `templates/agents/`).
   */
  bundledDir: string;
  /**
   * Absolute path to the project's `<state-dir>/recipes/` directory, or
   * `undefined` if it doesn't exist. Tracer 3 wires this; Tracer 1
   * accepts but doesn't read it.
   */
  projectDir: string | undefined;
}

/**
 * Eager loader — reads every `<id>.sql` from `bundledDir` (and `projectDir`
 * once Tracer 3 lands), pairs each with optional `<id>.md`, applies
 * load-time validation (non-empty SQL after stripping comments;
 * lexical DML/DDL deny-list — Tracer 5), and returns the merged list.
 *
 * Project recipes win on id collision (`shadows: true` flag; see plan
 * §9 Q-E). Per plan §9 Q-B (eager startup load), this is called once
 * at module init in `cli/query-recipes.ts`'s shim layer; the result
 * is module-cached for the process lifetime.
 */
export function loadAllRecipes(opts: LoadRecipesOpts): LoadedRecipe[] {
  const bundled = readRecipesFromDir(opts.bundledDir, "bundled");
  const project =
    opts.projectDir !== undefined
      ? readRecipesFromDir(opts.projectDir, "project")
      : [];
  return mergeRecipes(bundled, project);
}

/**
 * Project recipes win on id collision; matching bundled entries are filtered
 * out and the project entry's `shadows` flag is flipped to `true`. Order:
 * project first (in id order), then bundled (in id order) — the catalog
 * surface stays deterministic per directory listing.
 */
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

/**
 * Read every `<id>.sql` from `dir`, pair with optional `<id>.md`. Returns
 * `[]` if the directory doesn't exist (project-recipes case — absence of
 * `<state-dir>/recipes/` is not an error). Throws with recipe-aware error
 * messages if a `<id>.sql` fails load-time validation (empty after
 * comment-stripping, or starts with a DML / DDL keyword).
 *
 * The runtime `PRAGMA query_only=1` backstop in `executeQuery` (PR #35)
 * stays as the parser-proof safety net for anything this lexical scan
 * can't catch (multi-statement payloads, `WITH foo AS (DELETE …) SELECT`
 * sub-queries, attached databases). Different jobs: lexical = good UX
 * for common mistakes; backstop = correctness no matter what.
 */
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

/**
 * Throws with a recipe-aware message if `sql` is empty (after stripping
 * `--` line comments) or starts with a DML / DDL keyword. Caller keeps
 * the path for the error message; the parser-proof runtime backstop in
 * `executeQuery` is the safety net beyond this.
 */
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
  // Only read pragmas reach execution; assigning forms are rejected below.
  "PRAGMA",
]);

export function assertAdHocSqlAllowed(sql: string): void {
  const keyword = firstSqlKeyword(sql);
  if (keyword === undefined || !AD_HOC_READ_KEYWORDS.has(keyword)) {
    throw new Error(
      `${keyword ?? "This statement"} is not allowed in queries (ad-hoc SQL must start with SELECT, WITH, VALUES, EXPLAIN or PRAGMA)`,
    );
  }
  if (keyword === "WITH") {
    const main = withMainKeyword(sql);
    if (
      main === "INSERT" ||
      main === "UPDATE" ||
      main === "DELETE" ||
      main === "REPLACE"
    ) {
      throw new Error(
        `Ad-hoc SQL is read-only: WITH ... ${main} is not allowed (use WITH ... SELECT)`,
      );
    }
  }
  if (keyword === "PRAGMA" && pragmaWriteName(sql) !== undefined) {
    throw new Error(
      `Ad-hoc SQL is read-only: PRAGMA ${pragmaWriteName(sql)} with a value is not allowed (use a read-only PRAGMA)`,
    );
  }
}

/** Main verb after a WITH clause, or undefined when none is recognisable. */
function withMainKeyword(sql: string): string | undefined {
  let depth = 0;
  let closedParen = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i++;
    } else if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(sql, i, ch);
    } else if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      i = end === -1 ? sql.length : end + 1;
    } else if (ch === "(") {
      depth++;
      i++;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) closedParen = true;
      i++;
    } else if (/[A-Za-z_]/.test(ch)) {
      const match = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/)!;
      const word = match[0].toUpperCase();
      i += match[0].length;
      if (
        closedParen &&
        depth === 0 &&
        (word === "INSERT" ||
          word === "UPDATE" ||
          word === "DELETE" ||
          word === "REPLACE" ||
          word === "SELECT" ||
          word === "VALUES")
      ) {
        return word;
      }
    } else {
      i++;
    }
  }
  return undefined;
}

function skipQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return sql.length;
}

const ASSIGNING_PRAGMAS = new Set([
  "APPLICATION_ID",
  "ENCODING",
  "JOURNAL_MODE",
  "SCHEMA_VERSION",
  "USER_VERSION",
]);

/** Pragma name when the statement assigns a value (`name = v` or a setter form), else undefined. */
function pragmaWriteName(sql: string): string | undefined {
  let i = 0;
  const skipTrivia = (): boolean => {
    for (;;) {
      while (i < sql.length && /\s/.test(sql[i]!)) i++;
      if (sql.startsWith("--", i)) {
        const end = sql.indexOf("\n", i);
        i = end === -1 ? sql.length : end + 1;
      } else if (sql.startsWith("/*", i)) {
        const end = sql.indexOf("*/", i + 2);
        i = end === -1 ? sql.length : end + 2;
      } else {
        return i < sql.length;
      }
    }
  };
  if (!skipTrivia()) return undefined;
  const kw = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
  if (kw === null || kw[0].toUpperCase() !== "PRAGMA") return undefined;
  i += kw[0].length;
  if (!skipTrivia()) return undefined;
  const nameMatch = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
  if (nameMatch === null) return undefined;
  const name = nameMatch[0];
  i += name.length;
  if (!skipTrivia()) return undefined;
  const next = sql[i]!;
  if (next === "=") return name;
  if (next === "(" && ASSIGNING_PRAGMAS.has(name.toUpperCase())) return name;
  return undefined;
}

/**
 * First keyword of `sql`, upper-cased (SQLite keywords are case-insensitive),
 * or `undefined` when the text holds only whitespace and comments. Scans in
 * lexical order the way SQLite does, so a `/*` inside a `--` line comment
 * cannot hide the statement that follows it.
 */
function firstSqlKeyword(sql: string): string | undefined {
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
  // Strip block comments first so that a leading `/* DELETE FROM x */` doesn't
  // smuggle a deny-listed keyword past the lexer, and so that pure-comment
  // recipes (block-comment only, no actual SQL) trip the empty-recipe check.
  // Greedy-but-non-overlapping match; doesn't try to track nested comments
  // (SQLite doesn't support them) or escape sequences inside strings (recipes
  // mixing block comments with string literals are vanishingly rare and the
  // runtime PRAGMA query_only=1 backstop catches anything that slips by).
  const noBlock = sql.replace(/\/\*[\s\S]*?\*\//g, "");
  return noBlock
    .split("\n")
    .map((line) => {
      const idx = line.indexOf("--");
      return idx === -1 ? line : line.slice(0, idx);
    })
    .join("\n");
}

/**
 * Strip `--` line comments and trailing whitespace; return true if nothing
 * meaningful remains.
 */
function isEffectivelyEmpty(sql: string): boolean {
  return stripLineComments(sql).trim().length === 0;
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    // Strip leading Markdown header markers so "# Fan-out" → "Fan-out".
    return trimmed.replace(/^#+\s+/, "");
  }
  return undefined;
}

/**
 * Hand-rolled YAML frontmatter parser scoped to codemap's recipe needs.
 * Reads optional `actions` and `params` block-lists between `---` delimiters
 * at the top of the file. Per plan §9 Q-D: recipe-specific shallow shape
 * only; reject anything weirder so authors get clear errors instead of
 * half-parsed YAML edge cases.
 *
 * Returns the parsed `actions` (per-row hint templates), `params` (recipe
 * parameter declarations validated by `application/recipe-params.ts`),
 * `anchor` (the planner's file-set scope), `plan` (how far past that scope the
 * SQL walks), and the `body` — file content with the frontmatter block
 * stripped, used as the description body downstream.
 * Any field is `undefined` when the recipe's `.md` has no frontmatter or
 * omits that key.
 *
 * `source` names the recipe and its file so a malformed value reports
 * something to fix — a bad anchor aborts the whole catalog load, and the
 * value alone does not say which of several project recipes is wrong.
 */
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
  // Frontmatter must start at byte 0 with three dashes + newline (LF or
  // CRLF); anything else is treated as plain Markdown.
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

/**
 * Top-level `anchor: symbol|file|global` scalar. Absent → `undefined` so the
 * caller can derive; any other value fails loudly instead of planning wrong.
 * A trailing YAML comment (`anchor: symbol # symbol | file | global`) is not
 * part of the value. This is the ONE key that strips a YAML comment: prose
 * values such as `description: Fix #123` keep their `#`.
 */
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

/**
 * Planner hints: `plan_scope: <scope>`, `plan_depth_param: <param name>`, and
 * `plan_prefix: <param name>`. Absent → `undefined` (the planner's one-hop
 * default). An unknown scope, or a depth/prefix naming a param the recipe does
 * not declare, fails the catalog load: silently planning a narrower set than
 * the SQL reads is the one failure mode this feature exists to prevent.
 */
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
  // A hint the planner cannot honour under-covers silently, which is the one
  // failure mode this feature exists to prevent: `plan_prefix` is only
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

/**
 * A graph scope is only meaningful for the anchor it walks from: `importers`
 * walks file paths, while `calls` and the `type_heritage` chain walk symbol
 * names. Anything else would plan a set the walk never reads.
 */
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

// Parses the actions block from the frontmatter text. Strict shape — one
// top-level "actions" key whose value is a list of items with a required
// "type" field plus optional "auto_fixable" (boolean) and "description"
// (string). Returns undefined when no actions key is found. Other top-level
// keys are tolerated (forward-compat for future recipe metadata).
function parseActionsFromFrontmatter(fm: string): RecipeAction[] | undefined {
  return scanFrontmatterBlock(fm, "actions", parseActionList);
}

function parseParamsFromFrontmatter(fm: string): RecipeParam[] | undefined {
  return scanFrontmatterBlock(fm, "params", parseParamList);
}

/**
 * Find the top-level YAML key `key` in `fm` and delegate the value-list
 * parsing to `parseList`. Skips blank lines; ignores other top-level keys
 * (forward-compat for future recipe metadata). Returns `undefined` when
 * the key is absent.
 */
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
    // Stop at the next top-level YAML key (no leading whitespace + colon).
    if (/^[A-Za-z_]/.test(line)) break;

    // List-item start (e.g. "  - type: foo").
    const itemMatch = line.match(/^\s*-\s+(\w+)\s*:\s*(.*)$/);
    if (itemMatch !== null) {
      if (current !== undefined) out.push(current);
      const [, key, raw] = itemMatch;
      const value = parseScalar(raw!);
      current = applyKey({ type: "" }, key!, value);
      i++;
      continue;
    }

    // Continuation key on the same item (e.g. "    description: foo").
    const contMatch = line.match(/^\s+(\w+)\s*:\s*(.*)$/);
    if (contMatch !== null && current !== undefined) {
      const [, key, raw] = contMatch;
      current = applyKey(current, key!, parseScalar(raw!));
      i++;
      continue;
    }

    // Anything else is unrecognised — stop parsing this list and let
    // downstream surface it as "actions block had unexpected content"
    // if we ever need stricter errors. For now, terminate cleanly.
    break;
  }

  if (current !== undefined) out.push(current);
  // Filter out items missing required `type` field (defensive — strict
  // YAML would error here, but we fail open on malformed entries).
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
  // No comment stripping here: a `#` belongs to the value of every key except
  // `anchor:` (see `parseAnchorFromFrontmatter`), so `description: Fix #123`
  // keeps its text instead of being truncated at the `#`.
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  const unquoted = stripSurroundingQuotes(trimmed);
  if (unquoted !== trimmed) return unquoted;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

export function stripSurroundingQuotes(value: string): string {
  // Strip surrounding quotes (single or double).
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Drop a trailing YAML comment from a plain scalar. A quoted scalar is cut at
 * its closing quote first, so `#` inside quotes survives (and anything after
 * the closing quote is the comment). This loader handles no multi-line flow
 * scalars, so an unquoted `#` preceded by whitespace can only be a comment.
 *
 * Applied to the `anchor:` value only: prose keys (`description:`, `category:`)
 * keep their `#`, so `description: Fix #123` renders whole.
 */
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

/** Index of the quote closing a quoted scalar starting at `text[0]`. */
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
