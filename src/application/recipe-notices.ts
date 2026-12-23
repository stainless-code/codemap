import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { closeDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { filterRowsByChangedFiles } from "../git-changed";
import { createOwnPackages, isDeclarationFile } from "../own-packages";
import type { NamedImport, OwnPackage } from "../own-packages";
import { isStylesheet } from "../resolver";
import { getCodemapConfig } from "../runtime";
import { collectFiles } from "./index-engine";
import { findMissingData } from "./missing-data";
import { createUnfollowedImports, indexedGraph } from "./package-fallback";
import type { ImportGraph } from "./package-fallback";
import type { QueryBindValue } from "./query-engine";
import { getQueryRecipeParams } from "./query-recipes";
import { topSpecifiers } from "./resolution-coverage";

/** Recipes that call code unused because the index knows no import of it. */
const DEAD_CODE_RECIPES: ReadonlySet<string> = new Set([
  "unimported-exports",
  "untested-and-dead",
]);

/** Recipes that say so when `row_limit` cuts their list. */
const CUT_RECIPES: ReadonlySet<string> = new Set([
  ...DEAD_CODE_RECIPES,
  "public-api",
  "package-usage",
  "importers-of-file",
  "copies-of-file",
]);

/** Recipes that limit groups of rows, with the column that names a group. */
const GROUP_COLUMNS: ReadonlyMap<string, string> = new Map([
  ["clones", "group_id"],
  ["duplicates", "body_hash"],
]);

/** A query that was answered. */
export interface AnsweredQuery {
  sql: string;
  recipeId: string | undefined;
  bindValues: readonly QueryBindValue[];
  /** The files that the answer was filtered by. */
  changedFiles: Set<string> | undefined;
}

export interface AnswerNotices {
  messages: string[];
  /** The rows prove nothing, so CI must not pass on them. */
  isBlind: boolean;
}

/**
 * What a reader of an answer has to know and its rows can't say. The index of
 * the answer must be readable.
 */
export function readAnswerNotices(
  { sql, recipeId, bindValues, changedFiles }: AnsweredQuery,
  root: string,
): AnswerNotices {
  const db = openReadonlyDb();
  try {
    const missing = findMissingData(db, { sql, recipeId, bindValues });
    const notices = missing.map(({ message }) => message);
    const isDeadCode =
      recipeId !== undefined && DEAD_CODE_RECIPES.has(recipeId);
    if (
      recipeId !== undefined &&
      (CUT_RECIPES.has(recipeId) || GROUP_COLUMNS.has(recipeId))
    ) {
      notices.push(
        ...[
          isDeadCode ? unfollowedImportsNotice(db, root, recipeId) : undefined,
          isDeadCode ? unreadFilesNotice() : undefined,
          cutNotice(db, sql, recipeId, bindValues, changedFiles),
        ].filter((notice) => notice !== undefined),
      );
    }
    return {
      messages: notices,
      isBlind: missing.some(({ isBlind }) => isBlind),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}

/** Kinds of files that can import code and whose imports are not read. */
const UNREAD_KINDS = ["astro", "mdx", "svelte", "vue"] as const;

function unreadFilesNotice(): string | undefined {
  const config = getCodemapConfig();
  const files = collectFiles({
    config: { ...config, include: [`**/*.{${UNREAD_KINDS.join(",")}}`] },
  }).filter(
    (path) =>
      // Most MDX pages are prose and import nothing.
      !path.endsWith(".mdx") || hasImport(join(config.root, path)),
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

function cutNotice(
  db: CodemapDatabase,
  sql: string,
  recipeId: string,
  bindValues: readonly QueryBindValue[],
  changedFiles: Set<string> | undefined,
): string | undefined {
  const group = GROUP_COLUMNS.get(recipeId);
  const param = group === undefined ? "row_limit" : "group_limit";
  const unit = group === undefined ? "rows" : "groups";
  const params = getQueryRecipeParams(recipeId) ?? [];
  const position = params.findIndex(({ name }) => name === param);
  const folderHint = params.some(({ name }) => name === "path_prefix")
    ? " or pass a folder as path_prefix"
    : "";
  const limit = bindValues[position];
  // A project can replace the recipe by one without this parameter.
  if (typeof limit !== "number" || limit < 0) {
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
    total = countRows(-1);
    // The limit cuts the list before the filter sees it.
    shown = changedFiles === undefined ? limit : countRows(limit);
  } catch {
    // Nor one with these columns. The answer matters more than this message.
    return undefined;
  }
  return total > shown
    ? `${recipeId} shows ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${unit}${changedFiles === undefined ? "" : " in changed files"}. For the rest, raise the parameter ${param} (-1 for all)${folderHint}.`
    : undefined;
}

function unfollowedImportsNotice(
  db: CodemapDatabase,
  root: string,
  recipeId: string,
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
      const { file, specifier, isTypeOnly } = entry;
      if (isTypeOnly && recipeId === "untested-and-dead") continue;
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
