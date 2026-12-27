import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { HITS_DDL, shareReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { getCodemapConfig, isPathExcluded } from "../runtime";
import {
  dropFileMentions,
  fillFileMentions,
  readsFileMentions,
} from "./file-mentions";
import { includeMatcher, runGit } from "./git-tree";
import { count, namePaths } from "./name-paths";
import type { QueryBindValue } from "./query-engine";
import type { RecipeParam } from "./recipes-loader";
import { searchForCaller } from "./server-call";
import { sqlSources } from "./sql-sources";
import type { SearchHit, SearchRequest } from "./text-search";

const TABLE = "hits";

export interface Hits {
  places: SearchHit[];
  gaps: string[];
  hashes: ReadonlyMap<string, string>;
  belongsInIndex: (path: string) => boolean;
}

const PLACES_PER_INSERT = 1_000;

const INSERT_PLACES = `INSERT INTO temp.${TABLE}
  SELECT
    place ->> 0, place ->> 1, place ->> 2, place ->> 3,
    CASE WHEN EXISTS (SELECT 1 FROM test_files WHERE path = place ->> 0)
      THEN 'tests' ELSE place ->> 4 END,
    place ->> 5,
    (SELECT MIN(id) FROM symbols
     WHERE name = place ->> 6 AND kind = place ->> 7 AND file_path = place ->> 0
       AND line_start = place ->> 8 AND line_end = place ->> 9)
  FROM (SELECT value AS place FROM json_each(?))`;

const readsHits = (sql: string): boolean =>
  sqlSources(sql).some(({ table }) => table === TABLE);

async function findHits(
  request: SearchRequest,
  config = getCodemapConfig(),
): Promise<Hits> {
  const { inPath, allowNoFiles } = request;
  const { describeGaps } = await import("./text-search-format");
  const result = await searchForCaller(config, {
    ...request,
    limit: -1,
    asRows: true,
  });
  const isIncluded = includeMatcher(config.include);
  return {
    places: result.hits,
    gaps: [
      ...(allowNoFiles && inPath && result.searched_files === 0
        ? [`No text file in "${inPath}".`]
        : []),
      ...describeGaps(result),
    ],
    hashes: result.hashes ?? new Map(),
    belongsInIndex: (path) =>
      isIncluded?.(path) === true &&
      !isPathExcluded(path, config.excludeDirNames),
  };
}

export async function findHitsForSql(
  sql: string,
  request: SearchRequest | undefined,
): Promise<Hits | undefined> {
  if (request === undefined) return undefined;
  if (!readsHits(sql)) {
    throw new Error(
      `The places of the text are in the table \`${TABLE}\`, and this SQL doesn't read it. Add \`FROM ${TABLE}\`, or leave the text out.`,
    );
  }
  return findHits(request);
}

export interface RecipeRun {
  sql: string;
  params: readonly RecipeParam[] | undefined;
  bindValues: readonly QueryBindValue[] | undefined;
}

function searchOfRecipe({
  sql,
  params = [],
  bindValues = [],
}: RecipeRun): SearchRequest | undefined {
  const valueOf = (name: string) =>
    bindValues[params.findIndex((param) => param.name === name)];
  const text = valueOf("text");
  if (text == null || !readsHits(sql)) return undefined;
  const inPath = valueOf("in");
  return {
    texts: [String(text)],
    regex: Boolean(valueOf("regex")),
    ignoreCase: Boolean(valueOf("ignore_case")),
    wholeWord: Boolean(valueOf("whole_word")),
    inPath: inPath ? String(inPath) : undefined,
  };
}

export async function findHitsOfRecipe(
  run: RecipeRun,
  options?: Pick<SearchRequest, "allowNoFiles">,
): Promise<Hits | undefined> {
  const request = searchOfRecipe(run);
  return request && findHits({ ...request, ...options });
}

export interface UnpackedCommit {
  sha: string;
  userConfig: CodemapUserConfig;
  root: string;
  databasePath: string;
  db: CodemapDatabase;
}

export async function fillTablesOfCommit(
  run: RecipeRun,
  { sha, userConfig, root, databasePath, db }: UnpackedCommit,
): Promise<Hits["gaps"]> {
  const request = searchOfRecipe(run);
  const needsMentions = readsFileMentions(run.sql);
  if (request === undefined && !needsMentions) return [];
  const config = { ...resolveCodemapConfig(root, userConfig), databasePath };
  const files = listCommitFiles(sha);
  if (needsMentions) {
    changeTempTables(db, () => fillFileMentions(db, config, files));
  }
  if (request === undefined) return [];
  const hits = await findHits(
    { ...request, files, allowNoFiles: true },
    config,
  );
  return changeTempTables(db, () => fillHits(db, hits));
}

function listCommitFiles(sha: string): string[] {
  const { status, stdout, stderr } = runGit(getCodemapConfig().root, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    sha,
  ]);
  if (status !== 0) throw new Error(`git ls-tree failed: ${stderr.trim()}`);
  return stdout.split("\0").filter(Boolean);
}

function changeTempTables<T>(db: CodemapDatabase, change: () => T): T {
  const before = db
    .query<{ query_only: number }>("PRAGMA query_only")
    .get()?.query_only;
  db.run("PRAGMA query_only = 0");
  try {
    return change();
  } finally {
    db.run(`PRAGMA query_only = ${before}`);
  }
}

function fillHits(db: CodemapDatabase, hits: Hits): Hits["gaps"] {
  dropHits(db);
  db.run(HITS_DDL);
  const outdated = findOutdatedFiles(db, hits);
  const { places } = hits;
  for (let from = 0; from < places.length; from += PLACES_PER_INSERT) {
    const rows = places
      .slice(from, from + PLACES_PER_INSERT)
      .map(({ symbol, ...hit }) => {
        const indexed = symbol?.indexed_as ?? symbol;
        return [
          hit.file_path,
          hit.line_start,
          hit.column_start,
          hit.text,
          hit.section,
          symbol?.name,
          indexed?.name,
          outdated.has(hit.file_path) ? null : indexed?.kind,
          indexed?.line_start,
          indexed?.line_end,
        ];
      });
    db.run(INSERT_PLACES, [JSON.stringify(rows)]);
  }
  const newer = [...outdated].filter(
    ([path, isIndexed]) => isIndexed || hits.belongsInIndex(path),
  );
  if (newer.length === 0) return hits.gaps;
  const paths = newer.map(([path]) => path);
  return [
    ...hits.gaps,
    `${count(newer.length, "file")} ${newer.length === 1 ? "is" : "are"} newer than the index, so \`symbol_id\` is NULL there (${namePaths(paths)}). \`codemap\` updates the index.`,
  ];
}

function findOutdatedFiles(
  db: CodemapDatabase,
  { hashes }: Hits,
): Map<string, boolean> {
  const rows = db
    .query<{ path: string; isIndexed: number }>(
      `SELECT one.value ->> 0 AS path, f.path IS NOT NULL AS isIndexed
       FROM json_each(?) one LEFT JOIN files f ON f.path = one.value ->> 0
       WHERE f.content_hash IS NOT one.value ->> 1
       ORDER BY 1`,
    )
    .all(JSON.stringify([...hashes]));
  return new Map(rows.map(({ path, isIndexed }) => [path, isIndexed === 1]));
}

export function withQueryTables<T>(
  sql: string,
  hits: Hits | undefined,
  readSync: (gaps: readonly string[]) => T,
): T {
  const needsMentions = readsFileMentions(sql);
  if (hits === undefined && !needsMentions) return readSync([]);
  return shareReadonlyDb((db) => {
    try {
      const gaps = changeTempTables(db, () => {
        if (needsMentions) fillFileMentions(db, getCodemapConfig());
        return hits === undefined ? [] : fillHits(db, hits);
      });
      return readSync(gaps);
    } finally {
      changeTempTables(db, () => {
        dropHits(db);
        dropFileMentions(db);
      });
    }
  });
}

function dropHits(db: CodemapDatabase): void {
  db.run(`DROP TABLE IF EXISTS temp.${TABLE}`);
}
