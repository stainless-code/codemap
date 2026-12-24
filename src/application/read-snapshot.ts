import { isEphemeralDatabase } from "../db";
import type { CodemapDatabase } from "../sqlite-db";

export function readSnapshot<T>(
  db: CodemapDatabase | undefined,
  read: () => T,
): T {
  if (db === undefined || isEphemeralDatabase(db)) return read();
  return db.transaction(read)();
}
