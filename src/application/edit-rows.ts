import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { getProjectRoot } from "../runtime";

export interface HydrateEditRowsOpts {
  /** Keep rows whose source changed since indexing (apply engine reports the conflict). */
  preserveChanged?: boolean;
  root?: string;
}

/** Fill recipe edit rows' patterns from the source file on disk, using only indexed positions. */
export function hydrateEditRows<T>(
  rows: T[],
  db: CodemapDatabase,
  opts: HydrateEditRowsOpts = {},
): T[] {
  const hasEditRows = rows.some(
    (row) =>
      row !== null &&
      typeof row === "object" &&
      typeof (row as Record<string, unknown>).edit_kind === "string",
  );
  if (!hasEditRows) return rows;
  const root = opts.root ?? getProjectRoot();
  const cache = new Map<string, string[] | null>();
  const out: T[] = [];
  for (const entry of rows) {
    if (entry === null || typeof entry !== "object") {
      out.push(entry);
      continue;
    }
    const row = entry as Record<string, unknown>;
    const kind = row.edit_kind;
    if (typeof kind !== "string") {
      out.push(entry);
      continue;
    }
    const filePath = String(row.file_path ?? "");
    let lines = cache.get(filePath);
    if (lines === undefined) {
      lines = null;
      try {
        const source = readFileSync(join(root, filePath), "utf8");
        if (opts.preserveChanged === true) {
          lines = source.split(/\r?\n/);
        } else {
          const indexed = (
            db
              .query("SELECT content_hash FROM files WHERE path = ?")
              .get(filePath) as { content_hash?: string } | null
          )?.content_hash;
          if (indexed === undefined || indexed === hashContent(source)) {
            lines = source.split(/\r?\n/);
          }
        }
      } catch {
        lines = null;
      }
      cache.set(filePath, lines);
    }
    if (lines === null) continue;
    const line = lines[Number(row.line_start) - 1];
    if (line === undefined || line.length === 0) continue;
    let after: string;
    if (kind === "line") {
      after = "";
    } else if (kind === "jsdoc") {
      const beforeName = line.slice(0, Number(row.edit_column_start)).trimEnd();
      if (
        !/^(?:function|async|export|declare)\b/.test(line.trimStart()) ||
        !/(?:^|\s)function\*?$/.test(beforeName)
      ) {
        continue;
      }
      const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
      after = `${indent}${String(row.edit_prefix ?? "")}\n${line}`;
    } else if (kind === "import") {
      let start = Number(row.edit_column_start);
      let end = Number(row.edit_column_end);
      if (row.edit_which === "default") {
        const open = line.indexOf("{", end);
        if (open === -1) continue;
        end = open;
      } else if (row.edit_prev_end != null) {
        start = Number(row.edit_prev_end);
      } else if (row.edit_next_start != null) {
        end = Number(row.edit_next_start);
      } else if (row.edit_default_end != null) {
        start = Number(row.edit_default_end);
        const close = line.indexOf("}", end);
        if (close === -1) continue;
        end = close + 1;
      }
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end < start ||
        end > line.length
      ) {
        continue;
      }
      after = line.slice(0, start) + line.slice(end);
    } else {
      out.push(entry);
      continue;
    }
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (!key.startsWith("edit_")) next[key] = value;
    }
    next.before_pattern = line;
    next.after_pattern = after;
    out.push(next as T);
  }
  return out;
}
