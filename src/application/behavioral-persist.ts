import type { CodemapDatabase } from "../db";
import type { ParsedDecorator, ParsedJsdocTag } from "../extractors/behavioral";

/** `symbols.kind` values a decorator's `target_kind` can land on. */
const TARGET_SYMBOL_KINDS: Record<ParsedDecorator["target_kind"], string[]> = {
  class: ["class"],
  method: ["method"],
  // A field that holds a function is a `method` row.
  property: ["property", "method"],
  accessor: ["getter", "setter"],
  parameter: ["param"],
};

/**
 * `symbolIdFloor` is the highest `symbols.id` before this file's symbols went
 * in. A full rebuild inserts before any index exists, so without the floor
 * every row here would scan the symbols of all files inserted so far.
 */
export function insertDecorators(
  db: CodemapDatabase,
  filePath: string,
  rows: ParsedDecorator[],
  symbolIdFloor = 0,
): void {
  for (const d of rows) {
    // Match name and kind first: a one-line `namespace C { @dec class C {} }`
    // puts both `C` rows on the decorator's target line.
    // A null `target_name` means the extractor knows the target has no
    // plain name (a computed key), so leave it unresolved rather than
    // risk binding a sibling that happens to share the line and kind.
    // Only legacy adapters that omit `target_name` (`undefined`) fall back
    // to the kind-restricted line lookup.
    const kinds = TARGET_SYMBOL_KINDS[d.target_kind];
    const targetName = d.target_name;
    const sym =
      typeof targetName === "string"
        ? db
            .query<{ id: number }>(
              `SELECT id FROM symbols
               WHERE id > ? AND file_path = ? AND line_start = ? AND name = ?
                 AND kind IN (${kinds.map(() => "?").join(",")})
               ORDER BY id ASC LIMIT 1`,
            )
            .get(
              symbolIdFloor,
              filePath,
              d.target_line_start,
              targetName,
              ...kinds,
            )
        : targetName === null
          ? null
          : db
              .query<{ id: number }>(
                `SELECT id FROM symbols
           WHERE id > ? AND file_path = ? AND line_start = ?
             AND kind IN (${kinds.map(() => "?").join(",")})
           ORDER BY id ASC LIMIT 1`,
              )
              .get(symbolIdFloor, filePath, d.target_line_start, ...kinds);
    db.run(
      `INSERT INTO decorators (
        file_path, target_symbol_id, target_kind, name, line, column_start, args_text
      ) VALUES (?,?,?,?,?,?,?)`,
      [
        d.file_path,
        sym?.id ?? null,
        d.target_kind,
        d.name,
        d.line,
        d.column_start,
        d.args_text,
      ],
    );
  }
}

/** See {@link insertDecorators} for `symbolIdFloor`. */
export function insertJsdocTags(
  db: CodemapDatabase,
  filePath: string,
  rows: ParsedJsdocTag[],
  symbolIdFloor = 0,
): void {
  for (const t of rows) {
    const sym = db
      .query<{ id: number }>(
        `SELECT id FROM symbols
         WHERE id > ? AND file_path = ? AND name = ? AND line_start = ?
         ORDER BY id ASC LIMIT 1`,
      )
      .get(symbolIdFloor, filePath, t.symbol_name, t.symbol_line_start);
    if (!sym) continue;
    db.run(
      `INSERT INTO jsdoc_tags (symbol_id, tag, name, type_text, description)
       VALUES (?,?,?,?,?)`,
      [sym.id, t.tag, t.name, t.type_text, t.description],
    );
  }
}
