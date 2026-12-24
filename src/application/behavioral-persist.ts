import type { CodemapDatabase } from "../db";
import type { ParsedDecorator, ParsedJsdocTag } from "../extractors/behavioral";

/** `symbols.kind` a decorator target of each kind lands on. */
const TARGET_SYMBOL_KIND: Record<ParsedDecorator["target_kind"], string> = {
  class: "class",
  method: "method",
  accessor: "getter",
  property: "property",
  parameter: "param",
};

/**
 * Symbol a decorator decorates. The line alone is not enough: a one-line
 * namespace body puts the namespace and the decorated declaration on the same
 * line, and the namespace row is emitted first, so the lowest id on the line is
 * the wrong target (#383). Match the recorded name and prefer the recorded kind
 * when the name repeats on the line.
 */
function decoratorTargetSymbolId(
  db: CodemapDatabase,
  filePath: string,
  d: ParsedDecorator,
): number | null {
  if (d.target_name !== null) {
    const named = db
      .query<{ id: number }>(
        `SELECT id FROM symbols
         WHERE file_path = ? AND line_start = ? AND name = ?
         ORDER BY CASE WHEN kind = ? THEN 0 ELSE 1 END, id ASC LIMIT 1`,
      )
      .get(
        filePath,
        d.target_line_start,
        d.target_name,
        TARGET_SYMBOL_KIND[d.target_kind],
      );
    if (named) return named.id;
  }
  const sym = db
    .query<{ id: number }>(
      `SELECT id FROM symbols
       WHERE file_path = ? AND line_start = ?
       ORDER BY id ASC LIMIT 1`,
    )
    .get(filePath, d.target_line_start);
  return sym?.id ?? null;
}

export function insertDecorators(
  db: CodemapDatabase,
  filePath: string,
  rows: ParsedDecorator[],
): void {
  for (const d of rows) {
    db.run(
      `INSERT INTO decorators (
        file_path, target_symbol_id, target_kind, name, line, column_start, args_text
      ) VALUES (?,?,?,?,?,?,?)`,
      [
        filePath,
        decoratorTargetSymbolId(db, filePath, d),
        d.target_kind,
        d.name,
        d.line,
        d.column_start,
        d.args_text,
      ],
    );
  }
}

export function insertJsdocTags(
  db: CodemapDatabase,
  filePath: string,
  rows: ParsedJsdocTag[],
): void {
  for (const t of rows) {
    const sym = db
      .query<{ id: number }>(
        `SELECT id FROM symbols
         WHERE file_path = ? AND name = ? AND line_start = ?
         ORDER BY id ASC LIMIT 1`,
      )
      .get(filePath, t.symbol_name, t.symbol_line_start);
    if (!sym) continue;
    db.run(
      `INSERT INTO jsdoc_tags (symbol_id, tag, name, type_text, description)
       VALUES (?,?,?,?,?)`,
      [sym.id, t.tag, t.name, t.type_text, t.description],
    );
  }
}
