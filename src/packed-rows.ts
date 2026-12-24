import type { CallRow, ReferenceRow } from "./db";
import type { ParsedFile } from "./parsed-types";
import type { BindValues } from "./sqlite-db";

/**
 * The rows of one file as the values to store, one row after the other and
 * without the path. A worker hands its largest tables over like this: objects
 * with a name for every field take four times as long to pass on and to read.
 */
export interface PackedRows {
  /** Values of one row. */
  width: number;
  values: BindValues;
}

/** What a worker sends: its largest tables take the place of the objects. */
export interface PackedFile extends ParsedFile {
  packedReferences?: PackedRows;
  packedCalls?: PackedRows;
}

function packRows<T>(
  rows: readonly T[],
  extract: (row: T, out: BindValues) => void,
): PackedRows {
  const values: BindValues = [];
  for (const row of rows) extract(row, values);
  return { width: rows.length === 0 ? 0 : values.length / rows.length, values };
}

export function pushReference(r: ReferenceRow, v: BindValues): void {
  v.push(
    r.name,
    r.line_start,
    r.column_start,
    r.column_end,
    r.kind,
    r.scope_local_id,
    r.is_write,
    r.is_optional_member ?? 0,
    r.is_shorthand ?? 0,
    r.unindexed_scope_local_id ?? null,
    r.is_qualifier ?? 0,
  );
}

/** The last value is the place of the caller in the file's `symbols[]`. */
export function pushCall(c: CallRow, v: BindValues): void {
  v.push(
    c.caller_name,
    c.caller_scope,
    c.callee_name,
    c.line_start,
    c.column_start,
    c.column_end,
    c.args_count ?? null,
    c.is_method_call ?? 0,
    c.is_constructor_call ?? 0,
    c.is_optional_chain ?? 0,
    c.is_optional_member ?? 0,
    c.provenance ?? null,
    c.this_class?.scopeId ?? null,
    c.this_class?.isStatic ? 1 : 0,
    c.caller_symbol_index ?? null,
  );
}

/** Ids of the file's `symbols[]`; the first one, when they follow each other. */
export type SymbolIds = number | readonly number[];

/** Turns the last value, a place in `symbols[]`, into the id. */
export function setCaller(
  values: BindValues,
  symbolIds: SymbolIds | undefined,
): void {
  const last = values.length - 1;
  const index = values[last];
  if (typeof index !== "number") return;
  values[last] =
    typeof symbolIds === "number"
      ? symbolIds + index
      : (symbolIds?.[index] ?? null);
}

/** Replaces the largest tables of the files, which a worker hands over. */
export function packLargestTables(files: readonly PackedFile[]): void {
  for (const file of files) {
    if (file.references) {
      file.packedReferences = packRows(file.references, pushReference);
      file.references = undefined;
    }
    if (file.calls) {
      file.packedCalls = packRows(file.calls, pushCall);
      file.calls = undefined;
    }
  }
}
