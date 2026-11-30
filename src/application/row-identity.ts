export function projectRow(row: unknown, columns: readonly string[]): unknown {
  if (typeof row !== "object" || row === null) return row;
  const source = row as Record<string, unknown>;
  return Object.fromEntries(columns.map((column) => [column, source[column]]));
}

export function rowKey(row: unknown, columns: readonly string[]): string {
  return JSON.stringify(projectRow(row, columns));
}

const POSITION_COLUMN =
  /^(?:.*_)?(?:line(?:_start|_end|_number|_no)?|column(?:_.*)?|col(?:_start|_end|_number|_no)?)$/i;

const ID_COLUMN = /^(?:id|.+_id)$/i;

/**
 * Line / column position column — moves when code moves, so it never
 * participates in a stable identity ({@link queryRowKey}) and never counts as
 * evidence for a decision surface (`application/decision-surface.ts`).
 */
export function isPositionColumn(column: string): boolean {
  return POSITION_COLUMN.test(column);
}

/**
 * Integer `id` / `<x>_id` column — an index-local surrogate that a rebuild may
 * renumber. Same rule {@link queryRowKey} uses to drop it from the projection.
 */
export function isIntegerIdColumn(column: string, value: unknown): boolean {
  return (
    ID_COLUMN.test(column) &&
    (Number.isInteger(value) || typeof value === "bigint")
  );
}

/** Columns {@link queryRowKey} projects when the recipe declares no identity. */
export function defaultIdentityColumns(row: unknown): string[] {
  if (typeof row !== "object" || row === null) return [];
  return Object.entries(row)
    .filter(
      ([column, value]) =>
        !isPositionColumn(column) && !isIntegerIdColumn(column, value),
    )
    .map(([column]) => column)
    .sort();
}

export function queryRowKey(
  row: unknown,
  identity: readonly string[] | undefined,
): string {
  if (typeof row !== "object" || row === null) return rowKey(row, []);
  const columns = identity ?? defaultIdentityColumns(row);
  for (const column of columns) {
    if (!Object.hasOwn(row, column)) {
      throw new Error(
        `Identity column "${column}" is missing from the query result.`,
      );
    }
  }
  return rowKey(row, columns);
}

export function withRowKey(
  row: unknown,
  identity: readonly string[] | undefined,
): unknown {
  if (typeof row !== "object" || row === null) return row;
  return { ...row, row_key: queryRowKey(row, identity) };
}
