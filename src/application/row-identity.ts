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

export function withRowKey(
  row: unknown,
  identity: readonly string[] | undefined,
): unknown {
  if (typeof row !== "object" || row === null) return row;
  const columns =
    identity ??
    Object.keys(row)
      .filter((column) => !POSITION_COLUMN.test(column))
      .sort();
  for (const column of columns) {
    if (!Object.hasOwn(row, column)) {
      throw new Error(
        `Identity column "${column}" is missing from the query result.`,
      );
    }
  }
  return { ...row, row_key: rowKey(row, columns) };
}
