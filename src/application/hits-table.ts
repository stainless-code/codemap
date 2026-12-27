import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { HITS_DDL, shareReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { getCodemapConfig } from "../runtime";
import { runGit } from "./git-tree";
import type { QueryBindValue } from "./query-engine";
import type { RecipeParam } from "./recipes-loader";
import { sqlSources } from "./sql-sources";
import type { SearchHit, SearchRequest } from "./text-search";

const TABLE = "hits";

export interface Hits {
  places: SearchHit[];
  gaps: string[];
}

const PLACES_PER_INSERT = 1_000;

const INSERT_PLACES = `INSERT INTO temp.${TABLE}
  SELECT
    place ->> 0, place ->> 1, place ->> 2, place ->> 3,
    CASE WHEN EXISTS (SELECT 1 FROM test_files WHERE path = place ->> 0)
      THEN 'tests' ELSE place ->> 4 END,
    place ->> 5,
    (SELECT MIN(id) FROM symbols
     WHERE name = place ->> 5 AND kind = place ->> 6 AND file_path = place ->> 0
       AND line_start = place ->> 7 AND line_end = place ->> 8)
  FROM (SELECT value AS place FROM json_each(?))`;

const readsHits = (sql: string): boolean =>
  sqlSources(sql).some(({ table }) => table === TABLE);

async function findHits(
  request: SearchRequest,
  config = getCodemapConfig(),
): Promise<Hits> {
  const { searchText } = await import("./text-search-process");
  const { describeGaps } = await import("./text-search-format");
  const result = await searchText(config, {
    ...request,
    limit: -1,
    asRows: true,
  });
  return { places: result.hits, gaps: describeGaps(result) };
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
): Promise<Hits | undefined> {
  const request = searchOfRecipe(run);
  return request && findHits(request);
}

export interface UnpackedCommit {
  sha: string;
  userConfig: CodemapUserConfig;
  root: string;
  databasePath: string;
  db: CodemapDatabase;
}

export async function fillHitsOfCommit(
  run: RecipeRun,
  { sha, userConfig, root, databasePath, db }: UnpackedCommit,
): Promise<Hits["gaps"]> {
  const request = searchOfRecipe(run);
  if (request === undefined) return [];
  const hits = await findHits(
    { ...request, files: listCommitFiles(sha) },
    { ...resolveCodemapConfig(root, userConfig), databasePath },
  );
  fillHits(db, hits);
  return hits.gaps;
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

function fillHits(db: CodemapDatabase, { places }: Hits): void {
  db.run("PRAGMA query_only = 0");
  try {
    db.run(`DROP TABLE IF EXISTS temp.${TABLE}`);
    db.run(HITS_DDL);
    for (let from = 0; from < places.length; from += PLACES_PER_INSERT) {
      const rows = places
        .slice(from, from + PLACES_PER_INSERT)
        .map(({ symbol, ...hit }) => [
          hit.file_path,
          hit.line_start,
          hit.column_start,
          hit.text,
          hit.section,
          symbol?.name,
          symbol?.kind,
          symbol?.line_start,
          symbol?.line_end,
        ]);
      db.run(INSERT_PLACES, [JSON.stringify(rows)]);
    }
  } finally {
    db.run("PRAGMA query_only = 1");
  }
}

export function withHits<T>(hits: Hits | undefined, readSync: () => T): T {
  if (hits === undefined) return readSync();
  return shareReadonlyDb((db) => {
    fillHits(db, hits);
    try {
      return readSync();
    } finally {
      db.run("PRAGMA query_only = 0");
      db.run(`DROP TABLE temp.${TABLE}`);
    }
  });
}
