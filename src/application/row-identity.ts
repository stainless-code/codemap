export type RowIdentity = readonly string[] | { except: string };

export function projectRow(row: unknown, columns: readonly string[]): unknown {
  if (typeof row !== "object" || row === null) return row;
  const source = row as Record<string, unknown>;
  return Object.fromEntries(columns.map((column) => [column, source[column]]));
}

const SCOPE_NUMBER = /(\$anon|\$member)_\d+/g;

export function rowKey(row: unknown, columns: readonly string[]): string {
  return JSON.stringify(projectRow(row, columns)).replace(SCOPE_NUMBER, "$1");
}

export function isRowIdentity(value: unknown): value is RowIdentity {
  if (typeof value !== "object" || value === null) return false;
  return Array.isArray(value)
    ? value.every((column) => typeof column === "string")
    : "except" in value && typeof value.except === "string";
}

const POSITION_COLUMN =
  /^(?:.*_)?(?:line(?:_start|_end|_number|_no)?|column(?:_.*)?|col(?:_start|_end|_number|_no)?)$/i;

const ID_COLUMN = /^(?:id|.+_id)$/i;

export function isPositionColumn(column: string): boolean {
  return POSITION_COLUMN.test(column);
}

export function isIntegerIdColumn(column: string, value: unknown): boolean {
  return (
    ID_COLUMN.test(column) &&
    (Number.isInteger(value) || typeof value === "bigint")
  );
}

function defaultIdentityColumns(row: object, except?: string): string[] {
  return Object.entries(row)
    .filter(
      ([column, value]) =>
        column !== except &&
        !isPositionColumn(column) &&
        !isIntegerIdColumn(column, value),
    )
    .map(([column]) => column)
    .sort();
}

export function queryRowKey(
  row: unknown,
  identity: RowIdentity | undefined,
): string {
  if (typeof row !== "object" || row === null) return rowKey(row, []);
  const columns =
    identity === undefined || "except" in identity
      ? defaultIdentityColumns(row, identity?.except)
      : identity;
  for (const column of columns) {
    if (!Object.hasOwn(row, column)) {
      throw new Error(
        `The query result has no column "${column}", but the recipe's \`identity:\` or \`measure:\` names it.`,
      );
    }
  }
  return rowKey(row, columns);
}

export function withRowKey(
  row: unknown,
  identity: RowIdentity | undefined,
): unknown {
  if (typeof row !== "object" || row === null) return row;
  return { ...row, row_key: queryRowKey(row, identity) };
}
