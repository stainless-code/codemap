import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  cacheCloneTokenStream,
  detectClones,
} from "./application/clone-detection";
import type { CodemapDatabase } from "./db";
import { extractFileData } from "./parser";

const CRATES = join(import.meta.dir, "../rust/crates");

interface TokensCase {
  path: string;
  source: string;
  is?: { tokens: string[]; lines: number[] };
}

interface CopiesCase {
  name: string;
  minTokens: number;
  tokensOfFiles: Record<string, string>;
  is?: { tokenLength: number; copies: string[] }[];
}

function storedTokens({ path, source }: TokensCase): TokensCase["is"] {
  const { cloneTokens } = extractFileData(path, source, path, {
    collectCloneTokens: true,
  });
  const stored: unknown[] = [];
  const db = { run: (_: string, values: unknown[]) => stored.push(...values) };
  cacheCloneTokenStream(
    db as unknown as CodemapDatabase,
    "",
    "strict",
    cloneTokens!,
  );
  const [tokens, lines] = stored.slice(3).map((json) => JSON.parse(`${json}`));
  return { tokens, lines };
}

function copies({ tokensOfFiles, minTokens }: CopiesCase): CopiesCase["is"] {
  const streams = Object.entries(tokensOfFiles).map(([filePath, text]) => {
    const tokens = text.split(" ").filter(Boolean);
    return { filePath, tokens, lines: tokens.map((_, index) => index + 1) };
  });
  return detectClones(streams, { minTokens }).map((group) => ({
    tokenLength: group.tokenLength,
    copies: group.instances.map(
      (copy) =>
        `${copy.filePath} ${copy.tokenStart} ${copy.lineStart}-${copy.lineEnd}`,
    ),
  }));
}

function casesOf<Case extends { is?: unknown }>(
  file: string,
  answer: (one: Case) => unknown,
): Case[] {
  const path = join(CRATES, file);
  const cases = JSON.parse(readFileSync(path, "utf8")) as Case[];
  if (process.env["UPDATE_CASES"]) {
    for (const one of cases) one.is = answer(one);
    writeFileSync(path, `${JSON.stringify(cases, null, 2)}\n`);
  }
  return cases;
}

test.each(casesOf("codemap_js/tests/clone-tokens.json", storedTokens))(
  "the Rust version has to find the same tokens in $path: $source",
  (one) => expect(storedTokens(one)).toEqual(one.is!),
);

test.each(casesOf("codemap_clones/tests/cases.json", copies))(
  "the Rust version has to find the same copies: $name",
  (one) => expect(copies(one)).toEqual(one.is!),
);
