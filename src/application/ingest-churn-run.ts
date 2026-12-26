import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import {
  META_CHURN_CONFIG_FINGERPRINT,
  META_CHURN_INDEXED_COMMIT,
  pruneFileChurnOrphans,
  replaceFileChurn,
  replaceIngestedFileChurn,
  setMeta,
} from "../db";
import type { FileChurnRow } from "../db";
import { gitSpawnEnv } from "../git-env";
import { toProjectPath } from "../repo-paths";
import type { CodemapDatabase } from "../sqlite-db";
import { readIndexCoverage } from "./index-coverage";
import { collectFiles, runtimeIndexContext } from "./index-engine";
import { resolveConfinedPayloadPath } from "./ingest-payload-path";

function namesIncludedFile(rows: readonly { file_path: string }[]): boolean {
  const included = new Set(collectFiles(runtimeIndexContext()));
  return rows.some((row) => included.has(row.file_path));
}

export interface IngestChurnRunOk {
  ok: true;
  ingested: number;
  preserved_unindexed: number;
  shadowed: number;
  dropped_paths: number;
  sourcePath: string;
}

export interface IngestChurnRunError {
  ok: false;
  error: string;
  cause?: "no-indexed-rows";
}

export type IngestChurnRunResult = IngestChurnRunOk | IngestChurnRunError;

const CHURN_TREND_VALUES = new Set(["accelerating", "stable", "cooling"]);

function parseChurnTrendField(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new TypeError(
      "churn_trend must be accelerating, stable, cooling, or null",
    );
  }
  if (!CHURN_TREND_VALUES.has(value)) {
    throw new TypeError(
      `churn_trend must be accelerating, stable, or cooling (got ${value})`,
    );
  }
  return value;
}

function normalizeChurnFilePath(
  projectRoot: string,
  filePath: string,
): string | null {
  const posix = filePath.split("\\").join("/");
  const rel = toProjectPath(projectRoot, posix);
  const stripped = rel.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/");
  if (stripped === "" || stripped === ".") return null;
  if (stripped === ".." || stripped.startsWith("../")) return null;
  return stripped;
}

function normalizeChurnRows(
  projectRoot: string,
  rows: FileChurnRow[],
): FileChurnRow[] {
  const byPath = new Map<string, FileChurnRow>();
  for (const row of rows) {
    const file_path = normalizeChurnFilePath(projectRoot, row.file_path);
    if (file_path === null || byPath.has(file_path)) continue;
    byPath.set(
      file_path,
      file_path === row.file_path ? row : { ...row, file_path },
    );
  }
  return [...byPath.values()];
}

function parseLines(value: unknown): number | null {
  const lines = Number(value ?? NaN);
  return Number.isFinite(lines) ? lines : null;
}

export function parseChurnJsonPayload(raw: unknown): FileChurnRow[] {
  if (!Array.isArray(raw)) {
    throw new TypeError("churn JSON must be an array of file_churn rows");
  }
  const rows: FileChurnRow[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      throw new TypeError("each churn row must be an object");
    }
    const r = item as Record<string, unknown>;
    const file_path = r.file_path;
    if (typeof file_path !== "string" || file_path.length === 0) {
      throw new TypeError("file_path must be a non-empty string");
    }
    if (rows.some((existing) => existing.file_path === file_path)) {
      throw new TypeError(`duplicate file_path in churn JSON: ${file_path}`);
    }
    rows.push({
      file_path,
      commit_count: Number(r.commit_count) || 0,
      weighted_commits: Number(r.weighted_commits) || 0,
      lines_added: parseLines(r.lines_added),
      lines_removed: parseLines(r.lines_removed),
      last_commit_at:
        r.last_commit_at === null || r.last_commit_at === undefined
          ? null
          : String(r.last_commit_at),
      churn_trend: parseChurnTrendField(r.churn_trend),
      computed_at:
        typeof r.computed_at === "string"
          ? r.computed_at
          : new Date().toISOString(),
    });
  }
  return rows;
}

function loadChurnPayload(
  projectRoot: string,
  path: string,
  confineToRoot = false,
):
  | {
      ok: true;
      absPath: string;
      rows: FileChurnRow[];
      normalized: FileChurnRow[];
    }
  | { ok: false; error: string } {
  let absPath: string;
  if (confineToRoot) {
    const confined = resolveConfinedPayloadPath(projectRoot, path);
    if (!confined.ok) {
      return {
        ok: false,
        error: `codemap ingest-churn: payload path "${path}" refused — ${confined.reason}. Server transports only read payloads inside the project root; run \`codemap ingest-churn\` locally for files elsewhere.`,
      };
    }
    absPath = confined.absPath;
  } else {
    absPath = isAbsolute(path) ? path : resolve(projectRoot, path);
  }
  if (!existsSync(absPath)) {
    return { ok: false, error: `churn file not found: ${absPath}` };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(absPath, "utf-8")) as unknown;
  } catch {
    return {
      ok: false,
      error: `codemap ingest-churn: ${absPath} is not valid JSON.`,
    };
  }
  let rows: FileChurnRow[];
  try {
    rows = parseChurnJsonPayload(payload);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (rows.length === 0) {
    return { ok: false, error: "churn JSON must contain at least one row" };
  }
  return {
    ok: true,
    absPath,
    rows,
    normalized: normalizeChurnRows(projectRoot, rows),
  };
}

export function ingestChurnFromJsonFile(
  db: CodemapDatabase,
  options: {
    projectRoot: string;
    path: string;
    manual?: boolean;
    confineToRoot?: boolean;
  },
): IngestChurnRunResult {
  const loaded = loadChurnPayload(
    options.projectRoot,
    options.path,
    options.confineToRoot === true,
  );
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const { rows, normalized, absPath } = loaded;
  const indexed = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((r) => r.path),
  );
  const unindexed = normalized.filter((r) => !indexed.has(r.file_path)).length;
  let ingested: number;

  if (options.manual) {
    if (normalized.length === 0) {
      return {
        ok: false,
        error: `churn JSON has no usable file_path: all ${rows.length} row${rows.length === 1 ? "" : "s"} point outside the project root (${options.projectRoot}). Nothing was replaced — check the paths are project-relative.`,
      };
    }
    const namesProjectFile =
      unindexed < normalized.length ||
      (readIndexCoverage(db).coverage === "partial" &&
        namesIncludedFile(normalized));
    if (indexed.size > 0 && !namesProjectFile) {
      return {
        ok: false,
        cause: "no-indexed-rows",
        error: `churn JSON has no row matching an indexed file (${normalized.length} checked). Nothing was replaced — check the paths are project-relative (${options.projectRoot} is the project root).`,
      };
    }
    replaceIngestedFileChurn(db, normalized);
    ingested = normalized.length;
  } else {
    const kept = normalized.filter((r) => indexed.has(r.file_path));
    if (kept.length === 0) {
      if (normalized.length === 0) {
        return {
          ok: false,
          error: `churn JSON has no usable file_path: all ${rows.length} row${rows.length === 1 ? "" : "s"} point outside the project root (${options.projectRoot})`,
        };
      }
      return {
        ok: false,
        cause: "no-indexed-rows",
        error: `churn JSON has no rows for indexed files (${unindexed} skipped)`,
      };
    }
    replaceFileChurn(db, kept, "config");
    ingested = kept.length;
    const headResult = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: options.projectRoot,
      env: gitSpawnEnv(options.projectRoot),
    });
    if (headResult.status === 0) {
      const head = headResult.stdout.toString().trim();
      if (head) {
        setMeta(db, META_CHURN_INDEXED_COMMIT, head);
        setMeta(db, META_CHURN_CONFIG_FINGERPRINT, "json|");
      }
    }
  }
  pruneFileChurnOrphans(db);
  const shadowed =
    db
      .query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM file_churn_ingest i WHERE EXISTS (SELECT 1 FROM file_churn f WHERE f.file_path = i.file_path AND f.source <> 'manual')",
      )
      .get()?.n ?? 0;

  return {
    ok: true,
    ingested,
    preserved_unindexed: unindexed,
    shadowed,
    dropped_paths: rows.length - normalized.length,
    sourcePath: absPath,
  };
}

export function ingestChurnFromConfigPath(
  db: CodemapDatabase,
  options: { projectRoot: string; churnFile: string | null },
): IngestChurnRunResult | null {
  if (!options.churnFile) return null;
  return ingestChurnFromJsonFile(db, {
    projectRoot: options.projectRoot,
    path: options.churnFile,
  });
}
