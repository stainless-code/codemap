import { posix } from "node:path";

import { closeDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { filterRowsByChangedFiles } from "../git-changed";
import { createOwnPackages, isDeclarationFile } from "../own-packages";
import type { NamedImport, OwnPackage } from "../own-packages";
import { RENAMED_RECIPES } from "../renames";
import { isStylesheet } from "../resolver";
import { findMissingData } from "./missing-data";
import { createUnfollowedImports, indexedGraph } from "./package-fallback";
import type { ImportGraph } from "./package-fallback";
import type { QueryBindValue } from "./query-engine";
import { enrichQueryError } from "./query-errors";
import {
  getQueryRecipeCatalogEntry,
  getQueryRecipeParams,
} from "./query-recipes";
import { isListLimit } from "./recipe-params";
import type { RecipeParam } from "./recipes-loader";
import { checkRenameRecipe } from "./rename-recipe";
import { topSpecifiers } from "./resolution-coverage";
import { findUnreadFiles, UNREAD_KINDS } from "./unread-files";

const DEAD_CODE_RECIPES: ReadonlySet<string> = new Set([
  "unimported-exports",
  "exported-functions-without-callers",
]);

const CUT_RECIPES: ReadonlySet<string> = new Set([
  ...DEAD_CODE_RECIPES,
  "public-api",
  "package-usage",
  "package-mismatches",
  "importers-of-file",
  "copies-of-file",
  "find-call-sites",
  "find-symbol-references",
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
    const refusal =
      recipeId === undefined
        ? undefined
        : renameRefusal(db, recipeId, bindValues, root);
    return {
      messages: [...messages, cut, refusal].filter(
        (message) => message !== undefined,
      ),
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

function renameRefusal(
  db: CodemapDatabase,
  recipeId: string,
  values: readonly QueryBindValue[],
  root: string,
): string | undefined {
  if (
    recipeId !== "rename-preview" ||
    getQueryRecipeCatalogEntry(recipeId)?.source !== "bundled"
  ) {
    return undefined;
  }
  const { check } = checkRenameRecipe(db, values, [], root);
  return "refusal" in check ? check.refusal : undefined;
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
  let unread: string[] | undefined;
  return (db, recipeId) => {
    if (recipeId === "package-mismatches") {
      unread ??= findUnreadFiles();
      const notice = unreadFilesNotice(
        unread,
        "so a package that only they import is listed as not imported",
      );
      return notice === undefined ? [] : [notice];
    }
    if (recipeId === undefined || !DEAD_CODE_RECIPES.has(recipeId)) return [];
    unfollowed ??= findUnfollowedImports(db, root);
    unread ??= findUnreadFiles();
    return [
      unfollowedImportsNotice(unfollowed, recipeId),
      unreadFilesNotice(
        unread,
        "so code that only they use is listed as unused",
      ),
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

function unreadFilesNotice(
  files: readonly string[],
  effect: string,
): string | undefined {
  const counts = UNREAD_KINDS.flatMap((kind) => {
    const n = files.filter((path) => path.endsWith(`.${kind}`)).length;
    return n === 0
      ? []
      : [`${n.toLocaleString("en-US")} .${kind} ${n === 1 ? "file" : "files"}`];
  });
  if (counts.length === 0) return undefined;
  const verb = files.length === 1 ? "isn't" : "aren't";
  return `This list is unsafe: ${new Intl.ListFormat("en-GB").format(counts)} ${verb} read, ${effect}.`;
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
  rows?: readonly unknown[],
): string | undefined {
  const limits = params.flatMap(({ name, no_limit = -1 }, index) => {
    const limit = bindValues[index];
    const noLimit = Number(no_limit);
    return isListLimit(name) &&
      typeof limit === "number" &&
      limit >= 0 &&
      limit !== noLimit
      ? [{ name, index, limit, noLimit }]
      : [];
  });
  const [first] = limits;
  if (first === undefined) return undefined;
  const group = limits.every(({ name }) => name === "group_limit")
    ? GROUP_COLUMNS.get(recipeId)
    : undefined;
  const countOf = (found: readonly unknown[]): number => {
    const counted =
      changedFiles === undefined
        ? found
        : filterRowsByChangedFiles([...found], changedFiles);
    return group === undefined
      ? counted.length
      : new Set(counted.map((row) => (row as Record<string, unknown>)[group]))
          .size;
  };
  const list = `(${sql.replace(/;\s*$/, "")}\n)`;
  const countWithout = (lifted: typeof limits): number => {
    const values = lifted.reduce(
      (all, { index, noLimit }) => all.with(index, noLimit),
      bindValues,
    );
    if (changedFiles !== undefined) {
      return countOf(db.query(`SELECT * FROM ${list}`).all(...values));
    }
    const counted = group === undefined ? "*" : `DISTINCT ${group}`;
    return (
      db
        .query<{ n: number }>(`SELECT COUNT(${counted}) AS n FROM ${list}`)
        .get(...values)?.n ?? 0
    );
  };
  const isLimitOfCount =
    limits.length === 1 &&
    changedFiles === undefined &&
    (group !== undefined || first.name === "row_limit");
  let total: number;
  let shown: number;
  let cutting = limits;
  try {
    total = countWithout(limits);
    if (rows !== undefined) shown = countOf(rows);
    else shown = isLimitOfCount ? first.limit : countWithout([]);
    if (total <= shown) return undefined;
    if (limits.length > 1) {
      const alone = limits.filter(
        (limit) => countWithout(limits.filter((one) => one !== limit)) < total,
      );
      if (alone.length > 0) cutting = alone;
    }
  } catch {
    return undefined;
  }
  const unit = group === undefined ? "rows" : "groups";
  const where = changedFiles === undefined ? "" : " in changed files";
  const names = cutting
    .map(({ name, noLimit }) => `${name} (${noLimit} for all)`)
    .join(" and ");
  const folderHint = params.some(({ name }) => name === "path_prefix")
    ? " or pass a folder as path_prefix"
    : "";
  return `${recipeId} shows ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${unit}${where}. For the rest, raise the parameter${cutting.length > 1 ? "s" : ""} ${names}${folderHint}.`;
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
