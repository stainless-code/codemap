import type { CodemapDatabase } from "../db";
import { getCodemapConfig } from "../runtime";
import { ensureFileMentions } from "./file-mentions";
import { ensureModuleObjectUses } from "./module-object-uses";
import type { QueryBindValue } from "./query-engine";

export function readUserSql<T = unknown>(
  db: CodemapDatabase,
  sql: string,
  bindValues: readonly QueryBindValue[] = [],
): T[] {
  ensureFileMentions(db, sql, getCodemapConfig);
  ensureModuleObjectUses(db, sql);
  return db.query<T>(sql).all(...bindValues);
}
