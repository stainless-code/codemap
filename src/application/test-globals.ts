import type { CodemapDatabase } from "../db";
import { getMeta, setMeta } from "../db";
import { TEST_GLOBALS } from "../extractors/tests";

/** The test globals that the project declares itself, for all its files. */
const META_DECLARED_TEST_GLOBALS = "declared_test_globals";

/**
 * A script file declares its top-level names for every file, and so do
 * `declare global` and a declaration file. A `var` of a module counts too:
 * its row doesn't say whether it stands in `declare global`.
 */
function readDeclared(db: CodemapDatabase): string[] {
  return db
    .query<{ name: string }>(
      `SELECT DISTINCT s.name
       FROM json_each(?) wanted
       CROSS JOIN symbols s ON s.name = wanted.value
       WHERE s.scope_local_id = 0 AND s.is_exported = 0
         AND s.kind IN ('function', 'class', 'const', 'let', 'var')
         AND (s.signature LIKE 'global %' OR s.kind = 'var'
           OR s.file_path GLOB '*.d.*ts'
           OR NOT EXISTS (SELECT 1 FROM imports i WHERE i.file_path = s.file_path)
             AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.file_path = s.file_path)
             AND NOT EXISTS (
               SELECT 1 FROM "references" r
               WHERE r.file_path = s.file_path
                 AND r.name IN ('module', 'exports') AND r.kind = 'value'))
       ORDER BY s.name`,
    )
    .all(JSON.stringify([...TEST_GLOBALS]))
    .map(({ name }) => name);
}

/**
 * Whether another set of test globals is declared than when all calls were last
 * resolved, so that calls in files that didn't change have another target.
 */
export function haveTestGlobalsChanged(db: CodemapDatabase): boolean {
  return (
    getMeta(db, META_DECLARED_TEST_GLOBALS) !== JSON.stringify(readDeclared(db))
  );
}

/**
 * Tells whether a name that a file neither imports nor declares is a function
 * of the test framework. Outside test files it can come from an auto-import.
 */
export function createTestGlobalCheck(db: CodemapDatabase) {
  const declared = readDeclared(db);
  setMeta(db, META_DECLARED_TEST_GLOBALS, JSON.stringify(declared));
  const names = new Set([...TEST_GLOBALS].filter((n) => !declared.includes(n)));
  const isTestFile = db.query("SELECT 1 FROM test_files WHERE path = ?");
  const known = new Map<string, boolean>();
  return (filePath: string, name: string): boolean => {
    if (!names.has(name)) return false;
    let found = known.get(filePath);
    if (found === undefined) {
      found = isTestFile.get(filePath) != null;
      known.set(filePath, found);
    }
    return found;
  };
}
