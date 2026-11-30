import type { CodemapDatabase } from "../sqlite-db";

/**
 * Run a multi-statement read inside one read transaction, so every frontier
 * hop sees the same database snapshot.
 *
 * The planner's graph walks issue one query per hop. Without a transaction an
 * incremental index commit can land between two hops, and the closure then
 * mixes revisions: a name reached under the old snapshot resolves against the
 * new one's declarations. A read transaction pins the snapshot for the whole
 * walk. A missing handle (no usable index) just runs the reader.
 */
export function readSnapshot<T>(
  db: CodemapDatabase | undefined,
  read: () => T,
): T {
  if (db === undefined) return read();
  return db.transaction(read)();
}
