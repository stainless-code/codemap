import type { CodemapDatabase } from "../db";
import type { QueryBindValue } from "./query-engine";
import { checkRename } from "./rename-check";
import type { RenameRow } from "./rename-check";
import { createModuleLookup } from "./rename-modules";
import { brokenFilesWithName } from "./rename-skipped";
import { createSourceReader } from "./rename-source";

export function checkRenameRecipe(
  db: CodemapDatabase,
  values: readonly QueryBindValue[],
  rows: readonly RenameRow[],
  projectRoot: string,
) {
  const [oldName, newName, kind, , tests, , defineIn, defineLine] = values;
  const reader = createSourceReader(projectRoot);
  const context = {
    db,
    oldName: String(oldName),
    reader,
    lookup: createModuleLookup(db, projectRoot),
    brokenFiles: brokenFilesWithName(db, String(oldName), reader),
  };
  const check = checkRename(
    db,
    {
      oldName: context.oldName,
      newName: String(newName),
      kind: kind == null ? null : String(kind),
      includeTests: tests == null || Boolean(tests),
      defineIn: defineIn == null ? null : String(defineIn),
      defineLine: defineLine == null ? null : Number(defineLine),
    },
    rows,
    { ...context, sourceOf: reader.sourceOf },
  );
  return { check, context };
}
