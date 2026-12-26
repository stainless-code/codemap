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

interface ListedQuery extends AnsweredQuery {
  recipeId: string;
  params: readonly RecipeParam[] | undefined;
}

type CutNotice = (rows: readonly unknown[]) => string | undefined;

export interface AnswerNotices {
  messages: (rows: readonly unknown[]) => string[];
  notMeasured: string | undefined;
}

export function readAnswerNotices(
  { sql, recipeId, bindValues, changedFiles }: AnsweredQuery,
  root: string,
): AnswerNotices {
  const db = openReadonlyDb();
  try {
    const missing = findMissingData(db, { sql, recipeId, bindValues });
    const notices = missing.map(({ message }) => message);
    let cut: CutNotice = () => undefined;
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
          isDeadCode ? oldIgnoreCommentsNotice(db, recipeId) : undefined,
        ].filter((notice) => notice !== undefined),
      );
      cut = cutNotice(db, {
        sql,
        recipeId,
        params: getQueryRecipeParams(recipeId),
        bindValues,
        changedFiles,
      });
    }
    return {
      messages: (rows) => [...notices, cut(rows) ?? []].flat(),
      notMeasured: missing.find(({ isBlind }) => isBlind)?.message,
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
  { sql, recipeId, params = [], bindValues, changedFiles }: ListedQuery,
): CutNotice {
  const limits = params.flatMap(({ name, no_limit = -1 }, index) => {
    const limit = bindValues[index];
    const noLimit = Number(no_limit);
    return isListLimit(name) &&
      typeof limit === "number" &&
      limit >= 0 &&
      limit !== noLimit
      ? [{ name, index, noLimit }]
      : [];
  });
  if (limits.length === 0) return () => undefined;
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
  let total: number;
  let cutting = limits;
  try {
    total = countWithout(limits);
    if (limits.length > 1) {
      const alone = limits.filter(
        (limit) => countWithout(limits.filter((one) => one !== limit)) < total,
      );
      if (alone.length > 0) cutting = alone;
    }
  } catch {
    return () => undefined;
  }
  const unit = group === undefined ? "rows" : "groups";
  const where = changedFiles === undefined ? "" : " in changed files";
  const names = cutting
    .map(({ name, noLimit }) => `${name} (${noLimit} for all)`)
    .join(" and ");
  const folderHint = params.some(({ name }) => name === "path_prefix")
    ? " or pass a folder as path_prefix"
    : "";
  return (rows) => {
    const shown = countOf(rows);
    return total > shown
      ? `${recipeId} shows ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${unit}${where}. For the rest, raise the parameter${cutting.length > 1 ? "s" : ""} ${names}${folderHint}.`
      : undefined;
  };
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
      if (isTypeOnly && recipeId === "exported-functions-without-callers")
        continue;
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
