import { isEphemeralDatabase } from "../db";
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
 *
 * So does the in-memory index of an ephemeral run: no other connection can
 * write to it, and its `query_only` guard refuses the transaction.
 */
export function readSnapshot<T>(
  db: CodemapDatabase | undefined,
  read: () => T,
): T {
  if (db === undefined || isEphemeralDatabase(db)) return read();
  return db.transaction(read)();
}
