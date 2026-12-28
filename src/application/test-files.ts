import type { CodemapDatabase } from "../db";

export const findTestFiles = (
  db: CodemapDatabase,
  files: Iterable<string>,
): Set<string> =>
  new Set(
    db
      .query<{ path: string }>(
        "SELECT path FROM test_files WHERE path IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify([...new Set(files)]))
      .map(({ path }) => path),
  );
