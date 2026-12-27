import type { CodemapDatabase } from "../db";
import { getCodemapConfig } from "../runtime";
import { ensureFileMentions } from "./file-mentions";
import type { QueryBindValue } from "./query-engine";

export function readUserSql<T = unknown>(
  db: CodemapDatabase,
  sql: string,
  bindValues: readonly QueryBindValue[] = [],
): T[] {
  ensureFileMentions(db, sql, getCodemapConfig);
  return db.query<T>(sql).all(...bindValues);
}
