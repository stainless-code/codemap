import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { readUtf8WithinProjectRoot } from "../path-containment";
import { splitMemberName } from "./member-name";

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
  const found = selectSymbols(db, opts, ["name = ?"], [opts.name]);
  const member = found.length === 0 ? splitMemberName(opts.name) : undefined;
  return member === undefined
    ? found
    : selectSymbols(
        db,
        opts,
        ["name = ?", "parent_name = ?"],
        [member.name, member.holder],
      );
}

function selectSymbols(
  db: CodemapDatabase,
  opts: FindSymbolsOpts,
  clauses: string[],
  params: string[],
): SymbolMatch[] {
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

interface SymbolSource {
  source: string | undefined;
  stale: boolean;
  missing: boolean;
}

export function createSourceReader(
  db: CodemapDatabase,
  projectRoot: string,
): (
  match: Pick<SymbolMatch, "file_path" | "line_start" | "line_end">,
) => SymbolSource {
  const files = new Map<string, { lines: string[]; stale: boolean } | null>();
  const readFile = (path: string) => {
    const read = readUtf8WithinProjectRoot(projectRoot, path);
    if (!read.ok) return null;
    const indexedHash = getIndexedContentHash(db, path);
    return {
      lines: read.content.split("\n"),
      stale:
        indexedHash !== undefined && hashContent(read.content) !== indexedHash,
    };
  };
  return ({ file_path, line_start, line_end }) => {
    let file = files.get(file_path);
    if (file === undefined) {
      file = readFile(file_path);
      files.set(file_path, file);
    }
    if (file === null) return { source: undefined, stale: true, missing: true };
    return {
      source: file.lines.slice(line_start - 1, line_end).join("\n"),
      stale: file.stale,
      missing: false,
    };
  };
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

export interface SnippetMatch extends SymbolMatch, SymbolSource {
  source_truncated?: boolean;
}

export function withSource(
  db: CodemapDatabase,
  matches: SymbolMatch[],
  projectRoot: string,
): SnippetMatch[] {
  const readSource = createSourceReader(db, projectRoot);
  return matches.map((match) => ({ ...match, ...readSource(match) }));
}

export interface ShowResult {
  matches: (SymbolMatch & Partial<SymbolSource>)[];
  note?: string;
  disambiguation?: {
    n: number;
    by_kind: Record<string, number>;
    files: string[];
    hint: string;
  };
}

export function buildShowResult(matches: ShowResult["matches"]): ShowResult {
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
