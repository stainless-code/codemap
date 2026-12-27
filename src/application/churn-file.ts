import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import {
  META_CHURN_CONFIG_FINGERPRINT,
  META_CHURN_INDEXED_COMMIT,
  replaceFileChurn,
  setMeta,
} from "../db";
import type { FileChurnRow } from "../db";
import { gitSpawnEnv } from "../git-env";
import { toProjectPath } from "../repo-paths";
import type { CodemapDatabase } from "../sqlite-db";

export type ChurnFileResult =
  | { ok: true; loaded: number }
  | { ok: false; error: string; cause?: "no-indexed-rows" };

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

function readChurnFile(path: string): FileChurnRow[] {
  if (!existsSync(path)) throw new Error(`churn file not found: ${path}`);
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    throw new Error(`churn file is not valid JSON: ${path}`);
  }
  const rows = parseChurnJsonPayload(payload);
  if (rows.length === 0) {
    throw new Error("churn JSON must contain at least one row");
  }
  return rows;
}

export function loadChurnFile(
  db: CodemapDatabase,
  { projectRoot, path }: { projectRoot: string; path: string },
): ChurnFileResult {
  let rows: FileChurnRow[];
  try {
    rows = readChurnFile(path);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const normalized = normalizeChurnRows(projectRoot, rows);
  if (normalized.length === 0) {
    return {
      ok: false,
      error: `churn JSON has no usable file_path: all ${rows.length} row${rows.length === 1 ? "" : "s"} point outside the project root (${projectRoot})`,
    };
  }
  const indexed = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((r) => r.path),
  );
  const kept = normalized.filter((r) => indexed.has(r.file_path));
  if (kept.length === 0) {
    return {
      ok: false,
      cause: "no-indexed-rows",
      error: `churn JSON has no rows for indexed files (${normalized.length} skipped)`,
    };
  }
  replaceFileChurn(db, kept, "config");
  const head = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: projectRoot,
    env: gitSpawnEnv(projectRoot),
  });
  const commit = head.status === 0 ? head.stdout.toString().trim() : "";
  if (commit) {
    setMeta(db, META_CHURN_INDEXED_COMMIT, commit);
    setMeta(db, META_CHURN_CONFIG_FINGERPRINT, "json|");
  }
  return { ok: true, loaded: kept.length };
}
