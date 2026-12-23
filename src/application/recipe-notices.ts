import { posix } from "node:path";

import { closeDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { isDeclarationFile, isStylesheet } from "../resolver";
import { createOwnPackages } from "./own-packages";
import type { NamedImport, OwnPackage } from "./own-packages";
import { createUnfollowedImports, indexedGraph } from "./package-fallback";
import type { ImportGraph } from "./package-fallback";
import type { QueryBindValue } from "./query-engine";
import { getQueryRecipeParams, getQueryRecipeSql } from "./query-recipes";
import { topSpecifiers } from "./resolution-coverage";

/** Recipes that call code unused because the index knows no import of it. */
const DEAD_CODE_RECIPES: ReadonlySet<string> = new Set([
  "unimported-exports",
  "untested-and-dead",
]);

/**
 * What a reader of a recipe's rows has to know and the rows can't say. The
 * index of the answer must be readable.
 */
export function readRecipeNotices(
  recipeId: string | null | undefined,
  bindValues: readonly QueryBindValue[],
  root: string,
): string[] {
  if (recipeId == null || !DEAD_CODE_RECIPES.has(recipeId)) return [];
  const db = openReadonlyDb();
  try {
    return [
      unfollowedImportsNotice(db, root),
      cutNotice(db, recipeId, bindValues),
    ].filter((notice) => notice !== undefined);
  } finally {
    closeDb(db, { readonly: true });
  }
}

function cutNotice(
  db: CodemapDatabase,
  recipeId: string,
  bindValues: readonly QueryBindValue[],
): string | undefined {
  const sql = getQueryRecipeSql(recipeId);
  const position = (getQueryRecipeParams(recipeId) ?? []).findIndex(
    ({ name }) => name === "row_limit",
  );
  const limit = bindValues[position];
  // A project can replace the recipe by one without this parameter.
  if (sql === undefined || typeof limit !== "number" || limit < 0) {
    return undefined;
  }
  const total =
    db
      .query<{ total: number }>(
        `SELECT COUNT(*) AS total FROM (${sql.replace(/;\s*$/, "")}\n)`,
      )
      .get(...bindValues.with(position, -1))?.total ?? 0;
  return total > limit
    ? `${recipeId} shows ${limit} of ${total} rows. For the rest, raise the parameter row_limit (-1 for all) or pass a folder as path_prefix.`
    : undefined;
}

function unfollowedImportsNotice(
  db: CodemapDatabase,
  root: string,
): string | undefined {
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
  const specifiers = new Map<string, string>();
  for (const own of packages.values()) {
    for (const entry of unfollowedImports(own)) {
      const { file, specifier } = entry;
      if (canUseCode(entry, graph)) {
        specifiers.set(`${file}\0${specifier}`, specifier);
      }
    }
  }
  if (specifiers.size === 0) return undefined;
  const top = topSpecifiers([...specifiers.values()])
    .map(({ specifier, count }) => `${specifier} (${count})`)
    .join(", ");
  const imports = specifiers.size === 1 ? "import" : "imports";
  return `This list is unsafe: ${specifiers.size} ${imports} of the project's own packages can't be followed to the source, so code that only they use is listed as unused. Top: ${top}. If the dependencies aren't installed, install them and run \`codemap --full\`.`;
}

/** An import of a style, of data or of a hand-written `.d.ts` hides no use. */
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
