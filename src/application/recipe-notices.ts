import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { closeDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { filterRowsByChangedFiles } from "../git-changed";
import { createOwnPackages, isDeclarationFile } from "../own-packages";
import type { NamedImport, OwnPackage } from "../own-packages";
import { RENAMED_RECIPES } from "../renames";
import { isStylesheet } from "../resolver";
import { getCodemapConfig } from "../runtime";
import { collectFiles } from "./index-engine";
import { findMissingData } from "./missing-data";
import { createUnfollowedImports, indexedGraph } from "./package-fallback";
import type { ImportGraph } from "./package-fallback";
import type { QueryBindValue } from "./query-engine";
import { enrichQueryError } from "./query-errors";
import { getQueryRecipeParams } from "./query-recipes";
import { isListLimit } from "./recipe-params";
import type { RecipeParam } from "./recipes-loader";
import { topSpecifiers } from "./resolution-coverage";

const DEAD_CODE_RECIPES: ReadonlySet<string> = new Set([
  "unimported-exports",
  "exported-functions-without-callers",
]);

const CUT_RECIPES: ReadonlySet<string> = new Set([
  ...DEAD_CODE_RECIPES,
  "public-api",
  "package-usage",
  "importers-of-file",
  "copies-of-file",
]);

const GROUP_COLUMNS: ReadonlyMap<string, string> = new Map([
  ["clones", "group_id"],
  ["duplicates", "body_hash"],
]);

export interface AnsweredQuery {
  sql: string;
  recipeId: string | undefined;
  bindValues: readonly QueryBindValue[];
  changedFiles: Set<string> | undefined;
}

interface RecipeQuery extends AnsweredQuery {
  params: readonly RecipeParam[] | undefined;
}

export interface AnswerNotices {
  messages: string[];
  notMeasured: string | undefined;
}

export function readAnswerNotices(
  { sql, recipeId, bindValues, changedFiles }: AnsweredQuery,
  root: string,
): AnswerNotices {
  const db = openReadonlyDb();
  try {
    const params =
      recipeId === undefined ? undefined : getQueryRecipeParams(recipeId);
    const query = { sql, recipeId, params, bindValues };
    const { messages, notMeasured } = findAnswerNotices(
      db,
      query,
      createUnsafeListNotices(root),
    );
    const cut =
      recipeId !== undefined &&
      (CUT_RECIPES.has(recipeId) || GROUP_COLUMNS.has(recipeId))
        ? cutNotice(db, { ...query, recipeId, changedFiles })
        : undefined;
    return {
      messages: cut === undefined ? messages : [...messages, cut],
      notMeasured,
    };
  } catch (error) {
    throw new Error(
      enrichQueryError(
        error instanceof Error ? error.message : String(error),
        db,
        sql,
        { adHoc: recipeId === undefined },
      ),
    );
  } finally {
    closeDb(db, { readonly: true });
  }
}

export function findAnswerNotices(
  db: CodemapDatabase,
  query: Omit<RecipeQuery, "changedFiles">,
  unsafeListNotices: UnsafeListNotices,
): AnswerNotices {
  const missing = findMissingData(db, query);
  return {
    messages: [
      ...missing.map(({ message }) => message),
      ...unsafeListNotices(db, query.recipeId),
    ],
    notMeasured: missing.find(({ isBlind }) => isBlind)?.message,
  };
}

export type UnsafeListNotices = (
  db: CodemapDatabase,
  recipeId: string | undefined,
) => string[];

export function createUnsafeListNotices(root: string): UnsafeListNotices {
  let unfollowed: NamedImport[] | undefined;
  let unread: { notice: string | undefined } | undefined;
  return (db, recipeId) => {
    if (recipeId === undefined || !DEAD_CODE_RECIPES.has(recipeId)) return [];
    unfollowed ??= findUnfollowedImports(db, root);
    unread ??= { notice: unreadFilesNotice() };
    return [
      unfollowedImportsNotice(unfollowed, recipeId),
      unread.notice,
      oldIgnoreCommentsNotice(db, recipeId),
    ].filter((notice) => notice !== undefined);
  };
}

function oldIgnoreCommentsNotice(
  db: CodemapDatabase,
  recipeId: string,
): string | undefined {
  const old = [...RENAMED_RECIPES].find(([, now]) => now === recipeId)?.[0];
  if (old === undefined) return undefined;
  const files = db
    .query<{ file_path: string }>(
      "SELECT DISTINCT file_path FROM suppressions WHERE recipe_id = ? ORDER BY 1",
    )
    .all(old);
  const [first] = files;
  if (first === undefined) return undefined;
  const others = files.length > 1 ? ` and ${files.length - 1} more` : "";
  return `Ignore comments with the old name "${old}" have no effect. Write "${recipeId}" in ${first.file_path}${others}.`;
}

const UNREAD_KINDS = ["astro", "mdx", "svelte", "vue"] as const;

function unreadFilesNotice(): string | undefined {
  const config = getCodemapConfig();
  const files = collectFiles({
    config: { ...config, include: [`**/*.{${UNREAD_KINDS.join(",")}}`] },
  }).filter(
    (path) => !path.endsWith(".mdx") || hasImport(join(config.root, path)),
  );
  const counts = UNREAD_KINDS.flatMap((kind) => {
    const n = files.filter((path) => path.endsWith(`.${kind}`)).length;
    return n === 0
      ? []
      : [`${n.toLocaleString("en-US")} .${kind} ${n === 1 ? "file" : "files"}`];
  });
  if (counts.length === 0) return undefined;
  const verb = files.length === 1 ? "isn't" : "aren't";
  return `This list is unsafe: ${new Intl.ListFormat("en-GB").format(counts)} ${verb} read, so code that only they use is listed as unused.`;
}

function hasImport(file: string): boolean {
  try {
    return /^import\s/m.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

export function cutNotice(
  db: CodemapDatabase,
  {
    sql,
    recipeId,
    params = [],
    bindValues,
    changedFiles,
  }: RecipeQuery & { recipeId: string },
): string | undefined {
  const position = params.findIndex(({ name }) => isListLimit(name));
  const { name: param, no_limit = -1 } = params[position] ?? {};
  const group =
    param === "group_limit" ? GROUP_COLUMNS.get(recipeId) : undefined;
  const unit = group === undefined ? "rows" : "groups";
  const noLimit = Number(no_limit);
  const isLimitOfCount =
    changedFiles === undefined &&
    (group !== undefined || param === "row_limit");
  const folderHint = params.some(({ name }) => name === "path_prefix")
    ? " or pass a folder as path_prefix"
    : "";
  const limit = bindValues[position];
  if (typeof limit !== "number" || limit < 0 || limit === noLimit) {
    return undefined;
  }
  const rows = `(${sql.replace(/;\s*$/, "")}\n)`;
  const countRows = (rowLimit: number): number => {
    const values = bindValues.with(position, rowLimit);
    if (changedFiles === undefined) {
      const counted = group === undefined ? "*" : `DISTINCT ${group}`;
      return (
        db
          .query<{ n: number }>(`SELECT COUNT(${counted}) AS n FROM ${rows}`)
          .get(...values)?.n ?? 0
      );
    }
    const found = filterRowsByChangedFiles(
      db.query(`SELECT * FROM ${rows}`).all(...values),
      changedFiles,
    );
    return group === undefined
      ? found.length
      : new Set(found.map((row) => (row as Record<string, unknown>)[group]))
          .size;
  };
  let total: number;
  let shown: number;
  try {
    total = countRows(noLimit);
    shown = isLimitOfCount ? limit : countRows(limit);
  } catch {
    return undefined;
  }
  return total > shown
    ? `${recipeId} shows ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${unit}${changedFiles === undefined ? "" : " in changed files"}. For the rest, raise the parameter ${param} (${noLimit} for all)${folderHint}.`
    : undefined;
}

function findUnfollowedImports(
  db: CodemapDatabase,
  root: string,
): NamedImport[] {
  const graph = indexedGraph(db, root);
  const ownPackages = createOwnPackages(root);
  const unfollowedImports = createUnfollowedImports(root, ownPackages, graph);
  const packages = new Map<string, OwnPackage>();
  for (const { path } of db
    .query<{ path: string }>("SELECT path FROM files")
    .all()) {
    for (const own of ownPackages.packagesAround(posix.dirname(path))) {
      packages.set(own.directory, own);
    }
  }
  return [...packages.values()]
    .flatMap(unfollowedImports)
    .filter((entry) => canUseCode(entry, graph));
}

function unfollowedImportsNotice(
  unfollowed: readonly NamedImport[],
  recipeId: string,
): string | undefined {
  const specifiers = new Map<string, string>();
  for (const { file, specifier, isTypeOnly } of unfollowed) {
    if (isTypeOnly && recipeId === "exported-functions-without-callers")
      continue;
    specifiers.set(`${file}\0${specifier}`, specifier);
  }
  if (specifiers.size === 0) return undefined;
  const top = topSpecifiers([...specifiers.values()])
    .map(({ specifier, count }) => `${specifier} (${count})`)
    .join(", ");
  const imports = specifiers.size === 1 ? "import" : "imports";
  return `This list is unsafe: ${specifiers.size} ${imports} of the project's own packages can't be followed to the source, so code that only they use is listed as unused. Top: ${top}. If the dependencies aren't installed, install them and run \`codemap --full\`.`;
}

function canUseCode(
  { specifier, resolvedPath }: NamedImport,
  { isProjectFile }: ImportGraph,
): boolean {
  if (isStylesheet(specifier) || specifier.endsWith(".json")) return false;
  return !(
    resolvedPath !== null &&
    isDeclarationFile(resolvedPath) &&
    isProjectFile(resolvedPath)
  );
}
