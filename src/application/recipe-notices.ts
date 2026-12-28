import { join, posix, relative } from "node:path";

import { closeDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { formatCount } from "../format-count";
import { filterRowsByChangedFiles } from "../git-changed";
import { isStylesheet } from "../import-paths";
import { createOwnPackages, isDeclarationFile } from "../own-packages";
import type { NamedImport, OwnPackage } from "../own-packages";
import { RENAMED_RECIPES } from "../renames";
import { getTsconfigPath } from "../runtime";
import { createTsconfigReader } from "../tsconfig";
import { memberCallNotices } from "./member-call-notice";
import { findMissingData } from "./missing-data";
import { createUnfollowedImports, indexedGraph } from "./package-fallback";
import type { ImportGraph } from "./package-fallback";
import type { QueryBindValue } from "./query-engine";
import { enrichQueryError } from "./query-errors";
import {
  getQueryRecipeCatalogEntry,
  getQueryRecipeGroup,
  getQueryRecipeParams,
} from "./query-recipes";
import { isListLimit } from "./recipe-params";
import type { RecipeGroup, RecipeParam } from "./recipes-loader";
import { checkRenameRecipe } from "./rename-recipe";
import { topSpecifiers } from "./resolution-coverage";
import { countFindings, countFindingsSql } from "./row-groups";
import { unclearExportsNotice } from "./unclear-exports";
import { findUnfollowedAliases } from "./unfollowed-aliases";
import {
  findCodeNotCheckedOut,
  findFilesLeftOutByInclude,
  leftOutFilesNotice,
  notCheckedOutNotice,
} from "./unread-files";
import { untiedUsesNotice } from "./untied-uses";
import { readUserSql } from "./user-sql";

const UNREACHED_FILES = "unreached-files";

const DEAD_CODE_RECIPES: ReadonlySet<string> = new Set([
  "unimported-exports",
  "exported-functions-without-callers",
  UNREACHED_FILES,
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

export interface AnsweredQuery {
  sql: string;
  recipeId: string | undefined;
  bindValues: readonly QueryBindValue[];
  changedFiles: Set<string> | undefined;
  gaps?: readonly string[] | undefined;
}

interface RecipeQuery extends AnsweredQuery {
  params: readonly RecipeParam[] | undefined;
}

interface ListQuery extends RecipeQuery {
  recipeId: string;
  group: RecipeGroup | undefined;
}

export interface AnswerNotices {
  messages: string[];
  notMeasured: string | undefined;
}

export function readAnswerNotices(
  { sql, recipeId, bindValues, changedFiles, gaps }: AnsweredQuery,
  root: string,
): AnswerNotices {
  const db = openReadonlyDb();
  try {
    const params =
      recipeId === undefined ? undefined : getQueryRecipeParams(recipeId);
    const group = getQueryRecipeGroup(recipeId);
    const query = { sql, recipeId, params, bindValues, gaps };
    const { messages, notMeasured } = findAnswerNotices(
      db,
      query,
      createUnsafeListNotices(root),
    );
    const cut =
      recipeId !== undefined &&
      (CUT_RECIPES.has(recipeId) || group !== undefined)
        ? cutNotice(db, { ...query, recipeId, group, changedFiles })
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
      ...unreachedFolderNotice(db, query),
      ...unclearExportsNotice(db, query),
      ...(query.recipeId !== undefined &&
      getQueryRecipeCatalogEntry(query.recipeId)?.source === "bundled"
        ? untiedUsesNotice(db, query)
        : []),
      ...(query.recipeId === undefined ? memberCallNotices(db, query.sql) : []),
      ...(query.gaps ?? []),
    ],
    notMeasured: missing.find(({ isBlind }) => isBlind)?.message,
  };
}

const FEWEST_IN_FOLDER = 10;

function unreachedFolderNotice(
  db: CodemapDatabase,
  { sql, recipeId, params = [], bindValues }: Omit<RecipeQuery, "changedFiles">,
): string[] {
  const limit = params.findIndex(({ name }) => name === "row_limit");
  const prefix = params.findIndex(({ name }) => name === "path_prefix");
  if (recipeId !== UNREACHED_FILES || limit === -1) return [];
  if (bindValues[prefix]) return [];
  const rows = readUserSql<{ file_path?: unknown }>(
    db,
    sql,
    bindValues.with(limit, -1),
  ).map(({ file_path }) => String(file_path));
  const rowsIn = (folder: string): number =>
    rows.filter((path) => path.startsWith(folder)).length;
  const count = db.query<{ files: number }>(
    "SELECT COUNT(*) AS files FROM files WHERE substr(path, 1, length(?)) = ?",
  );
  const filesIn = (folder: string): number => count.get(folder, folder)!.files;
  const crowded = [...new Set(rows.flatMap(foldersOf))]
    .filter((folder) => rowsIn(folder) * 2 > rows.length)
    .filter((folder) => rowsIn(folder) * 2 > filesIn(folder))
    .filter((folder) => filesIn(folder) * 2 < filesIn(""))
    .sort((a, b) => a.length - b.length);
  const folder = crowded.findLast(
    (one) => rowsIn(one) >= rowsIn(crowded[0]!) * 0.9,
  );
  if (folder === undefined || rowsIn(folder) < FEWEST_IN_FOLDER) return [];
  return [
    `${formatCount(rowsIn(folder))} of ${formatCount(rows.length)} rows are in ${folder}. If something loads the files there by their folder, add "${folder}**" to \`entryFiles\` in the Codemap config. Then they and what they import count as reached.`,
  ];
}

const foldersOf = (path: string): string[] =>
  [...path.matchAll(/\//g)].map(({ index }) => path.slice(0, index + 1));

export type UnsafeListNotices = (
  db: CodemapDatabase,
  recipeId: string | undefined,
) => string[];

export function createUnsafeListNotices(root: string): UnsafeListNotices {
  let unfollowed: UnfollowedImports | undefined;
  let leftOut: string[] | undefined;
  let notCheckedOut: string[] | undefined;
  return (db, recipeId) => {
    if (recipeId === "package-mismatches") {
      leftOut ??= findFilesLeftOutByInclude(db);
      const notice = leftOutFilesNotice(
        leftOut,
        "so a package that only they import is listed as not imported",
      );
      return notice === undefined ? [] : [notice];
    }
    if (recipeId === undefined || !DEAD_CODE_RECIPES.has(recipeId)) return [];
    unfollowed ??= findUnfollowedImports(db, root);
    leftOut ??= findFilesLeftOutByInclude(db);
    notCheckedOut ??= findCodeNotCheckedOut();
    return [
      unfollowedImportsNotice(unfollowed, recipeId),
      leftOutFilesNotice(
        leftOut,
        "so code that only they use is listed as unused",
      ),
      notCheckedOutNotice(notCheckedOut, recipeId === UNREACHED_FILES),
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

export function cutNotice(
  db: CodemapDatabase,
  {
    sql,
    recipeId,
    params = [],
    bindValues,
    changedFiles,
    group: rowGroup,
  }: ListQuery,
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
    ? rowGroup
    : undefined;
  const countOf = (found: readonly unknown[]): number => {
    const counted =
      changedFiles === undefined
        ? found
        : filterRowsByChangedFiles([...found], changedFiles);
    return countFindings(counted, group).count;
  };
  const list = `(${sql.replace(/;\s*$/, "")}\n)`;
  const countWithout = (lifted: typeof limits): number => {
    const values = lifted.reduce(
      (all, { index, noLimit }) => all.with(index, noLimit),
      bindValues,
    );
    if (changedFiles !== undefined) {
      return countOf(readUserSql(db, `SELECT * FROM ${list}`, values));
    }
    const [counted] = readUserSql<{ n: number }>(
      db,
      `SELECT ${countFindingsSql("listed", group)} AS n FROM ${list} listed`,
      values,
    );
    return counted?.n ?? 0;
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
  const unit = group === undefined ? "rows" : `${group.noun}s`;
  const where = changedFiles === undefined ? "" : " in changed files";
  const names = cutting
    .map(({ name, noLimit }) => `${name} (${noLimit} for all)`)
    .join(" and ");
  const folderHint = params.some(({ name }) => name === "path_prefix")
    ? " or pass a folder as path_prefix"
    : "";
  return `${recipeId} shows ${formatCount(shown)} of ${formatCount(total)} ${unit}${where}. For the rest, raise the parameter${cutting.length > 1 ? "s" : ""} ${names}${folderHint}.`;
}

interface UnfollowedImports {
  ofPackages: readonly NamedImport[];
  throughAliases: readonly NamedImport[];
  missingTsconfigs: readonly string[];
}

function findUnfollowedImports(
  db: CodemapDatabase,
  root: string,
): UnfollowedImports {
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
  const tsconfigs = createTsconfigReader(getTsconfigPath());
  const throughAliases = findUnfollowedAliases(
    db,
    root,
    graph.unresolvedImports(),
    tsconfigs,
  );
  return {
    ofPackages: [...packages.values()]
      .flatMap(unfollowedImports)
      .filter((entry) => canUseCode(entry, graph)),
    throughAliases,
    missingTsconfigs: tsconfigs
      .missingInputsFor(throughAliases.map(({ file }) => join(root, file)))
      .map((path) => relative(root, path).replaceAll("\\", "/"))
      .sort(),
  };
}

function unfollowedImportsNotice(
  { ofPackages, throughAliases, missingTsconfigs }: UnfollowedImports,
  recipeId: string,
): string | undefined {
  const isAsked = ({ isTypeOnly }: NamedImport): boolean =>
    !isTypeOnly || recipeId !== "exported-functions-without-callers";
  const packages = new Map(ofPackages.filter(isAsked).map(byPlace));
  const aliases = new Map(
    throughAliases
      .filter(isAsked)
      .map(byPlace)
      .filter(([place]) => !packages.has(place)),
  );
  const reasons: string[] = [];
  const steps: string[] = [];
  if (packages.size > 0) {
    reasons.push(
      `${countImports(packages.size)} of the project's own packages`,
    );
    steps.push("If the dependencies aren't installed, install them.");
  }
  if (aliases.size > 0) {
    const names = aliases.size === 1 ? "an alias" : "aliases";
    reasons.push(`${countImports(aliases.size)} through ${names}`);
    steps.push(aliasStep(missingTsconfigs));
  }
  if (reasons.length === 0) return undefined;
  const top = topSpecifiers([...packages.values(), ...aliases.values()])
    .map(({ specifier, count }) => `${specifier} (${count})`)
    .join(", ");
  return `This list is unsafe: ${reasons.join(" and ")} can't be followed to the source, so code that only they use is listed as unused. Top: ${top}. ${steps.join(" ")} Then run \`codemap --full\`.`;
}

const byPlace = ({ file, specifier }: NamedImport): [string, string] => [
  `${file}\0${specifier}`,
  specifier,
];

const countImports = (count: number): string =>
  `${formatCount(count)} ${count === 1 ? "import" : "imports"}`;

function aliasStep([first, ...others]: readonly string[]): string {
  if (first === undefined) {
    return "Say in `paths` of the tsconfig or `imports` of the package.json where the aliases lead.";
  }
  return others.length === 0
    ? `The tsconfig needs \`${first}\`, which doesn't exist. Installing the dependencies usually creates it.`
    : `The tsconfig needs \`${first}\` and ${others.length} more, which don't exist. Installing the dependencies usually creates them.`;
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
