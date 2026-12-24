import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { readUtf8WithinProjectRoot } from "../path-containment";

export interface SymbolMatch {
  name: string;
  kind: string;
  file_path: string;
  line_start: number;
  line_end: number;
  signature: string;
  /** Line of the name, which can be below `line_start`. */
  name_line: number;
  /** Offsets of the name from the start of `name_line`; the end is exclusive. */
  name_column_start: number;
  name_column_end: number;
  is_exported: number;
  parent_name: string | null;
  visibility: string | null;
}

export interface FindSymbolsOpts {
  name: string;
  kind?: string | undefined;
  inPath?: string | undefined;
}

export function findSymbolsByName(
  db: CodemapDatabase,
  opts: FindSymbolsOpts,
): SymbolMatch[] {
  const clauses: string[] = ["name = ?"];
  const params: (string | number)[] = [opts.name];

  if (opts.kind !== undefined && opts.kind.length > 0) {
    clauses.push("kind = ?");
    params.push(opts.kind);
  }

  if (opts.inPath !== undefined && opts.inPath.length > 0) {
    if (looksLikeDirectory(opts.inPath)) {
      const prefix = opts.inPath.endsWith("/")
        ? opts.inPath
        : `${opts.inPath}/`;
      clauses.push("file_path LIKE ? ESCAPE '\\'");
      params.push(`${escapeLikeLiteral(prefix)}%`);
    } else {
      clauses.push("file_path = ?");
      params.push(opts.inPath);
    }
  }

  const sql = `SELECT name, kind, file_path, line_start, line_end, signature,
                      name_line, name_column_start, name_column_end, is_exported, parent_name,
                      visibility
               FROM symbols
               WHERE ${clauses.join(" AND ")}
               ORDER BY file_path ASC, line_start ASC`;
  return db.query(sql).all(...params) as SymbolMatch[];
}

export function escapeLikeLiteral(s: string): string {
  return s.replace(/[\\_%]/g, (c) => `\\${c}`);
}

export function looksLikeDirectory(p: string): boolean {
  if (p.endsWith("/")) return true;
  const lastSlash = p.lastIndexOf("/");
  const tail = lastSlash === -1 ? p : p.slice(lastSlash + 1);
  return !tail.includes(".");
}

export interface ReadSourceResult {
  source: string | undefined;
  stale: boolean;
  missing: boolean;
}

export interface ReadSymbolSourceOpts {
  match: Pick<SymbolMatch, "file_path" | "line_start" | "line_end">;
  projectRoot: string;
  indexedContentHash?: string | undefined;
}

export function readSymbolSource(opts: ReadSymbolSourceOpts): ReadSourceResult {
  const read = readUtf8WithinProjectRoot(
    opts.projectRoot,
    opts.match.file_path,
  );
  if (!read.ok) {
    return { source: undefined, stale: true, missing: true };
  }
  const content = read.content;
  const stale =
    opts.indexedContentHash !== undefined &&
    hashContent(content) !== opts.indexedContentHash;
  const lines = content.split("\n");
  const start = Math.max(0, opts.match.line_start - 1);
  const end = Math.min(lines.length, opts.match.line_end);
  const source = lines.slice(start, end).join("\n");
  return { source, stale, missing: false };
}

export function getIndexedContentHash(
  db: CodemapDatabase,
  filePath: string,
): string | undefined {
  const row = db
    .query("SELECT content_hash FROM files WHERE path = ?")
    .get(filePath) as { content_hash: string } | null;
  return row?.content_hash;
}

export interface ShowResult {
  matches: SymbolMatch[];
  disambiguation?: {
    n: number;
    by_kind: Record<string, number>;
    files: string[];
    hint: string;
  };
  warning?: string;
}

export function buildShowResult(matches: SymbolMatch[]): ShowResult {
  if (matches.length <= 1) return { matches };
  const byKind: Record<string, number> = {};
  for (const m of matches) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
  const files = Array.from(new Set(matches.map((m) => m.file_path))).sort();
  return {
    matches,
    disambiguation: {
      n: matches.length,
      by_kind: byKind,
      files,
      hint: "Multiple matches. Narrow with --kind <kind>, --in <path>, or --query 'kind:… name:… path:…'.",
    },
  };
}

export interface SnippetMatch extends SymbolMatch {
  source_truncated?: boolean;
  source: string | undefined;
  stale: boolean;
  missing: boolean;
}

export interface SnippetResult {
  matches: SnippetMatch[];
  disambiguation?: {
    n: number;
    by_kind: Record<string, number>;
    files: string[];
    hint: string;
  };
  warning?: string;
}

export function buildSnippetResult(opts: {
  db: CodemapDatabase;
  matches: SymbolMatch[];
  projectRoot: string;
}): SnippetResult {
  const enriched: SnippetMatch[] = opts.matches.map((m) => {
    const indexedHash = getIndexedContentHash(opts.db, m.file_path);
    const read = readSymbolSource({
      match: m,
      projectRoot: opts.projectRoot,
      indexedContentHash: indexedHash,
    });
    return {
      ...m,
      source: read.source,
      stale: read.stale,
      missing: read.missing,
    };
  });

  if (enriched.length <= 1) return { matches: enriched };
  const byKind: Record<string, number> = {};
  for (const m of enriched) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
  const files = Array.from(new Set(enriched.map((m) => m.file_path))).sort();
  return {
    matches: enriched,
    disambiguation: {
      n: enriched.length,
      by_kind: byKind,
      files,
      hint: "Multiple matches. Narrow with --kind <kind>, --in <path>, or --query 'kind:… name:… path:…'.",
    },
  };
}
