import { readFileSync, statSync } from "node:fs";
import { join, extname } from "node:path";

import { getAdapterForExtension } from "./adapters/builtin";
import type { ParseContext } from "./adapters/types";
import { LANG_MAP } from "./constants";
import type { FileRow } from "./db";
import { countLines } from "./extractors/offsets";
import { hashContent } from "./hash";
import { extractMarkers, extractSuppressions } from "./markers";
import type { ParsedFile } from "./parsed-types";

export type { ParsedFile } from "./parsed-types";

export interface WorkerInput {
  files: string[];
  projectRoot: string;
  /** Tees `source` into `parsed.content` for the indexer's `source_fts` write. */
  fts5Enabled?: boolean;
  /** Emits the normalised token stream for `clones.enabled` (default off). */
  clonesEnabled?: boolean;
  /** Reads markers only, for a file whose own parser failed. */
  textOnly?: boolean;
}

export interface WorkerOutput {
  results: ParsedFile[];
}

/** Placeholder row so the file's parse-error row has a parent (FK) until it can be read. */
function unreadableFileRow(relPath: string): FileRow {
  return {
    path: relPath,
    content_hash: "",
    size: 0,
    line_count: 0,
    language: LANG_MAP[extname(relPath).toLowerCase()] ?? "text",
    last_modified: 0,
    indexed_at: Date.now(),
  };
}

function parseAsTextFallback(
  source: string,
  relPath: string,
): Pick<ParsedFile, "category" | "markers" | "suppressions"> {
  return {
    category: "text",
    markers: extractMarkers(source, relPath),
    suppressions: extractSuppressions(source, relPath),
  };
}

export function parseWorkerInput(input: WorkerInput): WorkerOutput {
  const { files, projectRoot, fts5Enabled, clonesEnabled, textOnly } = input;
  const results: ParsedFile[] = [];

  for (const relPath of files) {
    const absPath = join(projectRoot, relPath);
    let source: string;
    try {
      source = readFileSync(absPath, "utf-8");
    } catch (err) {
      results.push({
        relPath,
        error: true,
        readError: err instanceof Error ? err.message : String(err),
        fileRow: unreadableFileRow(relPath),
        category: "text",
      });
      continue;
    }

    const hash = hashContent(source);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(absPath);
    } catch (err) {
      results.push({
        relPath,
        error: true,
        readError: err instanceof Error ? err.message : String(err),
        fileRow: unreadableFileRow(relPath),
        category: "text",
      });
      continue;
    }
    const lineCount = countLines(source);

    const ext = extname(relPath).toLowerCase();
    const language = LANG_MAP[ext] ?? "text";

    const parsed: ParsedFile = {
      relPath,
      fileRow: {
        path: relPath,
        content_hash: hash,
        size: stat.size,
        line_count: lineCount,
        language,
        last_modified: Math.floor(stat.mtimeMs),
        indexed_at: Date.now(),
      },
      category: "text",
    };

    if (fts5Enabled === true) parsed.content = source;

    const ctx: ParseContext = {
      absPath,
      relPath,
      source,
      ...(clonesEnabled === true ? { collectCloneTokens: true } : {}),
    };

    const parseStart = performance.now();
    try {
      const adapter = textOnly ? undefined : getAdapterForExtension(ext);
      const payload = adapter
        ? adapter.parse(ctx)
        : parseAsTextFallback(source, relPath);
      Object.assign(parsed, payload);
    } catch (err) {
      parsed.parseError = err instanceof Error ? err.message : String(err);
    }
    parsed.parseMs = performance.now() - parseStart;

    results.push(parsed);
  }

  return { results };
}
