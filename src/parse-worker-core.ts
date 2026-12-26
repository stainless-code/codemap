import { readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { getAdapterForExtension } from "./adapters/builtin";
import type { ParseContext } from "./adapters/types";
import { LANG_MAP } from "./constants";
import type { FileRow } from "./db";
import { countLines } from "./extractors/offsets";
import { hashContent } from "./hash";
import { PackageLoadError } from "./lazy-packages";
import { extractMarkers, extractSuppressions } from "./markers";
import type { PackedFile } from "./packed-rows";
import type { ParsedFile } from "./parsed-types";

export type { ParsedFile } from "./parsed-types";

export interface WorkerInput {
  files: string[];
  projectRoot: string;
  fts5Enabled?: boolean;
  clonesEnabled?: boolean;
  textOnly?: boolean;
}

export interface WorkerOutput {
  results: PackedFile[];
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

const ONLY_PACKAGE_NAMES =
  /^(?:\..*rc|Dockerfile.*|Makefile|pre-commit|pre-push|commit-msg)$/i;

function isOnlyReadForPackageNames(relPath: string, language: string): boolean {
  return (
    language === "toml" ||
    language === "prisma" ||
    (language === "text" && ONLY_PACKAGE_NAMES.test(basename(relPath)))
  );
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
        fileRow: {} as FileRow,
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
        fileRow: {} as FileRow,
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
      captureEditPositions: true,
      ...(clonesEnabled === true ? { collectCloneTokens: true } : {}),
    };

    if (isOnlyReadForPackageNames(relPath, language)) {
      results.push(parsed);
      continue;
    }

    const parseStart = performance.now();
    try {
      const adapter = textOnly ? undefined : getAdapterForExtension(ext);
      const payload = adapter
        ? adapter.parse(ctx)
        : parseAsTextFallback(source, relPath);
      Object.assign(parsed, payload);
    } catch (err) {
      if (err instanceof PackageLoadError) throw err;
      parsed.parseError = err instanceof Error ? err.message : String(err);
    }
    parsed.parseMs = performance.now() - parseStart;

    results.push(parsed);
  }

  return { results };
}
