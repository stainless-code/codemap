import type { Row } from "./wanted";

const COLUMNS = new Set([
  "child_class_scope_id",
  "child_scope_local_id",
  "class_scope_id",
  "containing_scope_local_id",
  "scope_local_id",
  "this_class_scope_id",
  "unindexed_scope_local_id",
]);

/**
 * A scope is a number in its file, and one more moves all that follow. Here it
 * has a name instead: `arrow 3-9`, and `arrow 3-9 2` for the next one there.
 */
export class ScopeNames {
  readonly #byFile = new Map<unknown, Map<unknown, string>>();

  /** `scopes` in the order of their numbers. */
  constructor(scopes: readonly Row[]) {
    const counts = new Map<string, number>();
    for (const row of scopes) {
      const file = row["file_path"];
      const place = `${row["kind"]} ${row["line_start"]}-${row["line_end"]}`;
      const count = (counts.get(`${file} ${place}`) ?? 0) + 1;
      counts.set(`${file} ${place}`, count);
      const names = this.#byFile.get(file) ?? new Map<unknown, string>();
      this.#byFile.set(file, names);
      names.set(row["local_id"], count === 1 ? place : `${place} ${count}`);
    }
  }

  /** The row with names in place of the numbers. */
  put(table: string, row: Row): Row {
    const file = row["file_path"] ?? row["child_file_path"];
    const names = this.#byFile.get(file);
    const nameOf = (id: unknown) => names?.get(id) ?? `MISSING ${id}`;
    const named = Object.entries(row).map(([column, value]) => {
      const isScope =
        COLUMNS.has(column) ||
        (table === "scopes" && column.endsWith("local_id"));
      if (value == null) return [column, value];
      if (isScope) return [column, nameOf(value)];
      if (column === "caller_scope") {
        return [column, withNames(String(value), nameOf)];
      }
      if (column === "value_type" || column === "receiver_type") {
        const text = String(value).replace(
          /\{"this":(\d+)/g,
          (_, id: string) => `{"this":"${nameOf(Number(id))}"`,
        );
        return [column, text];
      }
      if (column === "this_class") {
        const { scopeId, ...others } = value as Row;
        return [column, { ...others, scopeId: nameOf(scopeId) }];
      }
      return [column, value];
    });
    return Object.fromEntries(named) as Row;
  }
}

/** `Shop.$anon_7` */
const withNames = (path: string, nameOf: (id: number) => string) =>
  path.replace(
    /(\$(?:anon|member)_)(\d+)/g,
    (_, start: string, id: string) => `${start}(${nameOf(Number(id))})`,
  );
