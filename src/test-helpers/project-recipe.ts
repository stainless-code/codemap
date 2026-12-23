import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeProjectRecipe(
  root: string,
  id: string,
  sql: string,
  markdown: string,
): void {
  const dir = join(root, ".codemap", "recipes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.sql`), sql);
  writeFileSync(join(dir, `${id}.md`), markdown);
}

/** An apply recipe that renames a marker word on its line. */
export function writeRenameMarkerRecipe(root: string): void {
  writeProjectRecipe(
    root,
    "rename-marker",
    `WITH p(from_kind, to_kind) AS (SELECT ?, ?)
SELECT m.file_path, m.line_number AS line_start,
  p.from_kind AS before_pattern, p.to_kind AS after_pattern
FROM markers m, p
WHERE m.kind = p.from_kind
ORDER BY m.file_path, m.line_number
`,
    `---
params:
  - name: from_kind
    type: string
    required: true
  - name: to_kind
    type: string
    required: true
actions:
  - type: rename-marker
    auto_fixable: true
---

Renames a marker word.
`,
  );
}

/** A query recipe with two required params and an action. */
export function writeSymbolsByKindRecipe(root: string): void {
  writeProjectRecipe(
    root,
    "symbols-by-kind",
    `SELECT name, kind, file_path, line_start, signature
FROM symbols
WHERE kind = ? AND name LIKE ?
ORDER BY file_path, line_start
`,
    `---
params:
  - name: kind
    type: string
    required: true
  - name: name_pattern
    type: string
    required: true
actions:
  - type: inspect-symbols
    description: Review matching symbols and narrow with kind / name_pattern if needed.
---

Symbols of one kind whose name matches.
`,
  );
}
