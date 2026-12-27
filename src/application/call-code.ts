import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { indexablePathStat } from "../path-containment";
import { cutLine } from "./cut-line";

const CALL_CHARS = 100;

export interface CallPlace {
  file_path: string;
  line_start: number;
  column_start: number;
  callee_name: string;
}

export type LeftOut = "changed" | "gone";

export type CallCode = { code: string } | { leftOut: LeftOut };

interface IndexedFile {
  path: string;
  content_hash: string;
  size: number;
  last_modified: number;
}

interface OpenFile {
  latin1: string;
  hasIndexedTime: boolean;
  hasIndexedContent: () => boolean;
}

export function createCallReader(
  db: CodemapDatabase,
  root: string,
  paths: Iterable<string>,
): (place: CallPlace) => CallCode {
  const indexed = db
    .query<IndexedFile>(
      `SELECT path, content_hash, size, last_modified FROM files
       WHERE path IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify([...new Set(paths)]));
  const linkFreeFolders = new Set<string>();
  const files = new Map(
    indexed.map((file) => [file.path, openFile(root, file, linkFreeFolders)]),
  );
  return ({ file_path, line_start, column_start, callee_name }) => {
    const file = files.get(file_path);
    if (file === undefined) return { leftOut: "gone" };
    const line = lineAt(file.latin1, line_start);
    const isCallThere = line.startsWith(
      callee_name.slice(callee_name.lastIndexOf(".") + 1),
      column_start,
    );
    return (file.hasIndexedTime && isCallThere) || file.hasIndexedContent()
      ? { code: shorten(line, column_start) }
      : { leftOut: "changed" };
  };
}

function openFile(
  root: string,
  { path, content_hash, size, last_modified }: IndexedFile,
  linkFreeFolders: Set<string>,
): OpenFile | undefined {
  const stat = indexablePathStat(root, path, linkFreeFolders);
  if (!stat?.isFile()) return undefined;
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(root, path));
  } catch {
    return undefined;
  }
  let isSame: boolean | undefined;
  return {
    latin1: bytes.toString("latin1"),
    hasIndexedTime:
      stat.size === size && Math.floor(stat.mtimeMs) === last_modified,
    hasIndexedContent: () =>
      (isSame ??= hashContent(bytes.toString()) === content_hash),
  };
}

function lineAt(latin1: string, line: number): string {
  let start = 0;
  for (let at = 1; at < line; at++) {
    start = latin1.indexOf("\n", start) + 1;
    if (start === 0) return "";
  }
  const end = latin1.indexOf("\n", start);
  const bytes = latin1.slice(start, end === -1 ? undefined : end);
  return Buffer.from(bytes, "latin1").toString();
}

function shorten(source: string, column: number): string {
  const line = source.trimStart();
  const { text, cut } = cutLine(
    line.trimEnd(),
    column - (source.length - line.length),
    CALL_CHARS,
  );
  if (cut === undefined) return text;
  const isCutAtEnd = cut.column_start + text.length < cut.line_length;
  return `${cut.column_start > 0 ? "…" : ""}${text}${isCutAtEnd ? "…" : ""}`;
}
