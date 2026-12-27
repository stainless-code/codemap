import { readFileSync } from "node:fs";
import { join } from "node:path";

import { globSync } from "../../src/glob-sync";
import { getProjectRoot, isPathExcluded } from "../../src/runtime";
import type { TraditionalRegexSpec, TraditionalSpec } from "./schema";

interface TraditionalAnswer {
  results: unknown[];
  filesRead: number;
  bytesRead: number;
}

export interface TraditionalProbeResult extends TraditionalAnswer {
  wallMs: number;
}

export function runTraditionalProbe(
  spec: TraditionalSpec,
): TraditionalProbeResult {
  const t0 = performance.now();
  const answer =
    "builtin" in spec ? countImportLines() : runRegexTraditional(spec);
  return { ...answer, wallMs: performance.now() - t0 };
}

function readMatchingFiles(globs: string[]): {
  contents: Map<string, string>;
  filesRead: number;
  bytesRead: number;
} {
  const root = getProjectRoot();
  const contents = new Map<string, string>();
  let bytesRead = 0;
  for (const path of globSync(globs, root)) {
    if (isPathExcluded(path)) continue;
    let content: string;
    try {
      content = readFileSync(join(root, path), "utf-8");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`agent-eval: skipped ${path}: ${reason}`);
      continue;
    }
    contents.set(path, content);
    bytesRead += Buffer.byteLength(content);
  }
  return { contents, filesRead: contents.size, bytesRead };
}

const IMPORT_LINE = /^\s*(?:import\b|export\s+[^;]*\bfrom\b|require\s*\()/;

function countImportLines(): TraditionalAnswer {
  const { contents, ...cost } = readMatchingFiles(["**/*.{ts,tsx,js,jsx}"]);
  const results = [...contents]
    .map(([from_path, content]) => ({
      from_path,
      deps: content.split("\n").filter((line) => IMPORT_LINE.test(line)).length,
    }))
    .filter(({ deps }) => deps > 0)
    .sort((a, b) => b.deps - a.deps)
    .slice(0, 10);
  return { results, ...cost };
}

function compileTraditionalRegex(regex: string, flags?: string): RegExp {
  try {
    return new RegExp(regex, flags);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`agent-eval: invalid traditional regex "${regex}": ${msg}`);
  }
}

function runRegexTraditional(spec: TraditionalRegexSpec): TraditionalAnswer {
  const { contents, ...cost } = readMatchingFiles(spec.globs);
  if (spec.mode === "files") {
    const regex = compileTraditionalRegex(spec.regex);
    const results = [...contents]
      .filter(([, content]) => regex.test(content))
      .map(([file_path]) => ({ file_path }));
    return { results, ...cost };
  }
  const regex = compileTraditionalRegex(spec.regex, "g");
  const results = [...contents].flatMap(([file_path, content]) =>
    (content.match(regex) ?? []).map((match) => ({ file_path, match })),
  );
  return { results, ...cost };
}

export function traditionalToolSequence(filesRead: number): string[] {
  const seq: string[] = ["glob"];
  for (let i = 0; i < filesRead; i++) seq.push("read");
  seq.push("grep");
  return seq;
}
