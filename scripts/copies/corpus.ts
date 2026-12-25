import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

import { hasOtherContent } from "../../src/copies/compare";
import type { Copy } from "../../src/copies/compare";
import type { CopyLines } from "../../src/copies/copy-lines";
import { extractCopyLines } from "../../src/extractors/copy-lines";
import { buildLineMap } from "../../src/extractors/offsets";
import { oxcParser } from "../../src/lazy-packages";

export const FIXTURES = resolve(
  import.meta.dirname,
  "../../fixtures/benchmark/copies",
);
const WORK_DIR = join(tmpdir(), "codemap-copies");

export const LONG_FROM_TOKENS = 75;

const SOURCE = /\.[mc]?[jt]sx?$/;
const FOREIGN =
  /(?:^|\/)(?:node_modules|dist|build|vendor|vendors|third_party|\.yarn)\/|\.min\.|\.d\.[mc]?ts$/;
const GENERATED =
  /@generated|do not (?:edit|modify)|auto(?:matically)?[- ]generated/i;
const GENERATED_WITHIN = 1000;
const TEST =
  /(?:^|[./_-])(?:tests?|specs?|__tests__|e2e|cy|fixtures?|mocks?|testing)(?:[./_-]|$)/i;

interface PinnedRepository {
  set: "tuning" | "held-out" | "fresh";
  url: string;
  commit: string;
}

export const REPOSITORIES = JSON.parse(
  readFileSync(join(FIXTURES, "repositories.json"), "utf8"),
) as Record<string, PinnedRepository>;

export interface Corpus {
  name: string;
  sources: Map<string, string>;
  lines: Map<string, CopyLines>;
  parseMs: number;
  walkMs: number;
  memoryBytes: number;
}

function git(folder: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: folder,
    encoding: "utf8",
    maxBuffer: Infinity,
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${folder}.\n${result.stderr}`,
    );
  }
  return result.stdout;
}

export const folderOf = (name: string): string => join(WORK_DIR, name);

function fetchRepository(name: string): string {
  const { url, commit } = REPOSITORIES[name]!;
  const folder = folderOf(name);
  if (!existsSync(join(folder, ".git"))) {
    console.error(`Fetching ${name}…`);
    mkdirSync(folder, { recursive: true });
    git(folder, "init", "--quiet");
    git(folder, "fetch", "--quiet", "--no-tags", "--depth", "1", url, commit);
    git(folder, "checkout", "--quiet", "--detach", commit);
  }
  return folder;
}

export const isListed = (copy: Copy): boolean => !hasOtherContent(copy);

export function isTest(file: string): boolean {
  return TEST.test(file);
}

export function parse(file: string, source: string) {
  const extension = extname(file);
  const isTypeScript = /ts/.test(extension);
  const result = oxcParser().parseSync(file, source, {
    lang: isTypeScript ? (extension === ".tsx" ? "tsx" : "ts") : "jsx",
    preserveParens: false,
  });
  if (result.errors.length > 0) return undefined;
  try {
    return result.program;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function copyLinesOf(
  file: string,
  source: string,
): CopyLines | undefined {
  const program = parse(file, source);
  return program && extractCopyLines(program, buildLineMap(source));
}

export function readCorpus(name: string): Corpus {
  const folder = fetchRepository(name);
  const corpus: Corpus = {
    name,
    sources: new Map(),
    lines: new Map(),
    parseMs: 0,
    walkMs: 0,
    memoryBytes: 0,
  };
  for (const file of git(folder, "ls-files", "-z").split("\0")) {
    if (!SOURCE.test(file) || FOREIGN.test(file)) continue;
    if (!lstatSync(join(folder, file)).isFile()) continue;
    const source = readFileSync(join(folder, file), "utf8");
    if (GENERATED.test(source.slice(0, GENERATED_WITHIN))) continue;
    const start = performance.now();
    const program = parse(file, source);
    const parsed = performance.now();
    corpus.parseMs += parsed - start;
    if (program === undefined) continue;
    corpus.lines.set(file, extractCopyLines(program, buildLineMap(source)));
    corpus.walkMs += performance.now() - parsed;
    corpus.sources.set(file, source);
  }
  Bun.gc(true);
  corpus.memoryBytes = process.memoryUsage().rss;
  return corpus;
}
