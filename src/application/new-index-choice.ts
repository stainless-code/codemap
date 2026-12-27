import type { CodemapDatabase } from "../db";

const ALWAYS_UPDATE_BELOW_FILES = 50;
const MAX_CHANGED_SHARE = 0.4;

const breakEvenShare = (files: number): number =>
  Math.min(MAX_CHANGED_SHARE, 20 / Math.sqrt(files));

export function isNewIndexFaster(
  db: CodemapDatabase,
  changedPaths: readonly string[],
): boolean {
  if (changedPaths.length < ALWAYS_UPDATE_BELOW_FILES) return false;
  const sizeOf = (where: string, params: string[] = []) =>
    db
      .query<{ files: number; bytes: number }>(
        `SELECT COUNT(*) AS files, TOTAL(size) AS bytes FROM files ${where}`,
      )
      .get(...params)!;
  const all = sizeOf("");
  const changed = sizeOf("WHERE path IN (SELECT value FROM json_each(?))", [
    JSON.stringify(changedPaths),
  ]);
  const newFiles = changedPaths.length - changed.files;
  const newBytes = newFiles * (all.bytes / Math.max(all.files, 1));
  return changed.bytes + newBytes >= all.bytes * breakEvenShare(all.files);
}
