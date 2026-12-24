import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import type { UnsafeProjectPathReason } from "../path-containment";
import type { CodemapDatabase } from "../sqlite-db";
import { ingestIstanbul, ingestLcov, ingestV8 } from "./coverage-engine";
import type {
  CoverageFormat,
  IngestResult,
  IstanbulPayload,
  V8CoveragePayload,
  V8ScriptCoverage,
} from "./coverage-engine";
import { resolveConfinedPayloadPath } from "./ingest-payload-path";

const ISTANBUL_FILENAME = "coverage-final.json";
const LCOV_FILENAME = "lcov.info";
const V8_FILENAME_RE = /^coverage-.*\.json$/;

export interface IngestCoverageRunOpts {
  projectRoot: string;
  path: string;
  runtime?: boolean;
  confineToRoot?: boolean;
}

export interface IngestCoverageRunOk {
  ok: true;
  result: IngestResult;
  sourcePath: string;
}

export interface IngestCoverageRunError {
  ok: false;
  error: string;
}

export function resolveCoverageArtifact(
  inputPath: string,
  cwd: string,
): { format: CoverageFormat; absPath: string } {
  const abs = isAbsolute(inputPath) ? inputPath : resolve(cwd, inputPath);
  if (!existsSync(abs)) {
    throw new Error(`codemap ingest-coverage: path not found: ${abs}`);
  }
  const stat = statSync(abs);
  if (stat.isDirectory()) {
    const istanbul = join(abs, ISTANBUL_FILENAME);
    const lcov = join(abs, LCOV_FILENAME);
    const hasIstanbul = existsSync(istanbul);
    const hasLcov = existsSync(lcov);
    if (hasIstanbul && hasLcov) {
      throw new Error(
        `codemap ingest-coverage: directory ${abs} contains both ${ISTANBUL_FILENAME} and ${LCOV_FILENAME}. Pass the file path explicitly.`,
      );
    }
    if (hasIstanbul) return { format: "istanbul", absPath: istanbul };
    if (hasLcov) return { format: "lcov", absPath: lcov };
    throw new Error(
      `codemap ingest-coverage: directory ${abs} contains neither ${ISTANBUL_FILENAME} nor ${LCOV_FILENAME}.`,
    );
  }
  if (abs.endsWith(".json")) return { format: "istanbul", absPath: abs };
  if (abs.endsWith(".info")) return { format: "lcov", absPath: abs };
  throw new Error(
    `codemap ingest-coverage: cannot auto-detect format from "${abs}". Expected a .json (Istanbul) or .info (LCOV) file, or a directory containing one.`,
  );
}

export function resolveV8CoverageDirectory(
  inputPath: string,
  cwd: string,
): { absDir: string; jsonFiles: string[] } {
  const abs = isAbsolute(inputPath) ? inputPath : resolve(cwd, inputPath);
  if (!existsSync(abs)) {
    throw new Error(`codemap ingest-coverage: path not found: ${abs}`);
  }
  const stat = statSync(abs);
  if (!stat.isDirectory()) {
    throw new Error(
      `codemap ingest-coverage --runtime: expected a directory (NODE_V8_COVERAGE-style), got file ${abs}`,
    );
  }
  const jsonFiles = readdirSync(abs)
    .filter((f) => V8_FILENAME_RE.test(f))
    .map((f) => join(abs, f));
  if (jsonFiles.length === 0) {
    throw new Error(
      `codemap ingest-coverage --runtime: directory ${abs} contains no coverage-*.json files. NODE_V8_COVERAGE writes coverage-<pid>-<ts>-<seq>.json — point --runtime at the directory the test runner wrote to.`,
    );
  }
  return { absDir: abs, jsonFiles };
}

function refusedPayloadPath(
  inputPath: string,
  reason: UnsafeProjectPathReason,
): string {
  return `codemap ingest-coverage: payload path "${inputPath}" refused — ${reason}. Server transports only read payloads inside the project root; run \`codemap ingest-coverage\` locally for files elsewhere.`;
}

async function readJsonFile(filePath: string): Promise<unknown> {
  const text = await readTextFile(filePath);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`codemap ingest-coverage: ${filePath} is not valid JSON.`);
  }
}

async function readTextFile(filePath: string): Promise<string> {
  if (typeof Bun !== "undefined") {
    return Bun.file(filePath).text();
  }
  return readFile(filePath, "utf-8");
}

export async function runIngestCoverageOnDb(
  db: CodemapDatabase,
  opts: IngestCoverageRunOpts,
): Promise<IngestCoverageRunOk | IngestCoverageRunError> {
  const hasIndex = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'symbols'",
    )
    .get();
  if (hasIndex === undefined || hasIndex === null) {
    return {
      ok: false,
      error: `codemap ingest-coverage: there is no index for ${opts.projectRoot} yet. Run \`codemap\` once to build the index, then re-run ingest-coverage.`,
    };
  }
  const confine = opts.confineToRoot === true;
  const refusal = (absPath: string): IngestCoverageRunError | undefined => {
    if (!confine) return undefined;
    const confined = resolveConfinedPayloadPath(opts.projectRoot, absPath);
    if (confined.ok) return undefined;
    return { ok: false, error: refusedPayloadPath(absPath, confined.reason) };
  };

  let inputPath = opts.path;
  if (confine) {
    const confined = resolveConfinedPayloadPath(opts.projectRoot, opts.path);
    if (!confined.ok) {
      return {
        ok: false,
        error: refusedPayloadPath(opts.path, confined.reason),
      };
    }
    inputPath = confined.absPath;
  }

  try {
    let result: IngestResult;
    let sourcePath: string;
    if (opts.runtime) {
      const { absDir, jsonFiles } = resolveV8CoverageDirectory(
        inputPath,
        opts.projectRoot,
      );
      const refusedDir = refusal(absDir);
      if (refusedDir !== undefined) return refusedDir;
      sourcePath = absDir;
      const scripts: V8ScriptCoverage[] = [];
      for (const file of jsonFiles) {
        const refusedFile = refusal(file);
        if (refusedFile !== undefined) return refusedFile;
        const payload = (await readJsonFile(file)) as V8CoveragePayload;
        if (Array.isArray(payload?.result)) scripts.push(...payload.result);
      }
      if (scripts.length === 0) {
        return {
          ok: false,
          error: `codemap ingest-coverage --runtime: ${jsonFiles.length} coverage-*.json file(s) under ${absDir} contained no V8 \`result\` arrays. Confirm the directory is the one NODE_V8_COVERAGE wrote to.`,
        };
      }
      result = ingestV8({
        db,
        projectRoot: opts.projectRoot,
        scripts,
        sourcePath: absDir,
      });
    } else {
      const { format, absPath } = resolveCoverageArtifact(
        inputPath,
        opts.projectRoot,
      );
      const refusedArtifact = refusal(absPath);
      if (refusedArtifact !== undefined) return refusedArtifact;
      sourcePath = absPath;
      if (format === "istanbul") {
        const payload = (await readJsonFile(absPath)) as IstanbulPayload;
        result = ingestIstanbul({
          db,
          projectRoot: opts.projectRoot,
          payload,
          sourcePath: absPath,
        });
      } else {
        const payload = await readTextFile(absPath);
        result = ingestLcov({
          db,
          projectRoot: opts.projectRoot,
          payload,
          sourcePath: absPath,
        });
      }
    }
    return { ok: true, result, sourcePath };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
