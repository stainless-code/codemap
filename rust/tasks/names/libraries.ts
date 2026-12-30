#!/usr/bin/env bun
import { createExternalImportCheck } from "../../../src/application/resolution-coverage";
import { NEAREST_TSCONFIG } from "../../../src/constants";
import { openCodemapDatabase } from "../../../src/sqlite-db";

const USAGE = `usage: bun rust/tasks/names/libraries.ts <index.db> <project>

Prints the imports of libraries, one JSON pair of file and source per line. The
task "names" takes them, until the lane "modules" can answer that in Rust.`;

const [index, root] = process.argv.slice(2);
if (index === undefined || root === undefined) {
  console.error(USAGE);
  process.exit(2);
}
const isLibrary = createExternalImportCheck({
  root,
  tsconfigPath: NEAREST_TSCONFIG,
});
const db = openCodemapDatabase(index, true);
const imports = db
  .query<{ file_path: string; source: string }>(
    `SELECT file_path, source FROM imports
     UNION SELECT file_path, source FROM import_specifiers`,
  )
  .all();
db.close();
for (const { file_path, source } of imports) {
  if (isLibrary({ file_path, source, resolved_path: null })) {
    console.log(JSON.stringify([file_path, source]));
  }
}
