import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { CopyLines } from "../../src/copies/copy-lines";
import { countPlaces } from "../../src/copies/count-places";
import { findCopies, indexCopyLines } from "../../src/copies/find-copies";
import { copyLinesOf } from "./corpus";
import type { Corpus } from "./corpus";
import { functionsOf, namesDeclaredIn } from "./functions";
import { applyEdits, renameLocals } from "./syntax";

const OXFMT = resolve(import.meta.dirname, "../../node_modules/.bin/oxfmt");
const OTHER_FORMAT = {
  printWidth: 48,
  useTabs: false,
  tabWidth: 3,
  semi: false,
  singleQuote: true,
  trailingComma: "none",
  arrowParens: "avoid",
  bracketSameLine: true,
  singleAttributePerLine: true,
  quoteProps: "consistent",
};

type Sources = Map<string, string>;

function renameFiles(sources: Sources): Sources {
  return new Map(
    [...sources].map(([file, source]) => [`renamed/${file}`, source]),
  );
}

function moveFunctions(sources: Sources, corpus: Corpus): Sources {
  const changed: Sources = new Map();
  for (const [file, source] of sources) {
    const functions = functionsOf(file, source, corpus.lines.get(file)!).filter(
      ({ isMethod }) => !isMethod,
    );
    const last = functions.at(-1);
    changed.set(
      file,
      last
        ? source.slice(0, last.start).replace(/export (?:default )?$/, "") +
            source.slice(last.end)
        : source,
    );
    if (last) changed.set(`moved/${file}`, source.slice(last.start, last.end));
  }
  return changed;
}

function renameVariables(sources: Sources, corpus: Corpus): Sources {
  return new Map(
    [...sources].map(([file, source]) => {
      const edits = functionsOf(file, source, corpus.lines.get(file)!).flatMap(
        ({ node }) => renameLocals(node, namesDeclaredIn(node)),
      );
      return [file, applyEdits(source, edits)];
    }),
  );
}

function reformat(sources: Sources): Sources {
  const folder = mkdtempSync(join(tmpdir(), "codemap-reformat-"));
  try {
    const paths = [...sources].map(([file, source], at) => {
      const path = join(
        folder,
        `${at}-${file.replaceAll("/", "-").slice(-80)}`,
      );
      writeFileSync(path, source);
      return [file, path] as const;
    });
    writeFileSync(join(folder, ".oxfmtrc.json"), JSON.stringify(OTHER_FORMAT));
    spawnSync(OXFMT, ["--no-error-on-unmatched-pattern", "."], { cwd: folder });
    return new Map(
      paths.map(([file, path]) => [file, readFileSync(path, "utf8")]),
    );
  } finally {
    rmSync(folder, { recursive: true });
  }
}

const CHANGES = {
  "renamed files": renameFiles,
  "moved functions": moveFunctions,
  "reformatted files": reformat,
  "renamed variables": renameVariables,
};

interface UnchangedResult {
  change: string;
  files: number;
  sides: number;
  morePlaces: string[];
}

export function checkUnchanged(corpus: Corpus): UnchangedResult[] {
  const before = indexCopyLines(corpus.lines);
  const picked: Sources = new Map(
    [...corpus.sources].filter((_, at) => at % 5 === 0),
  );
  return Object.entries(CHANGES).map(([change, apply]) => {
    const lines = new Map<string, CopyLines>(corpus.lines);
    for (const file of picked.keys()) lines.delete(file);
    const changedFiles = new Set<string>();
    let files = 0;
    for (const [file, source] of apply(picked, corpus)) {
      if (picked.get(file) !== source) files++;
      const found = copyLinesOf(file, source);
      if (found === undefined) continue;
      lines.set(file, found);
      changedFiles.add(file);
    }
    const after = indexCopyLines(lines);
    const morePlaces: string[] = [];
    let sides = 0;
    for (const { fileA, fileB, a, b } of findCopies(lines)) {
      for (const [file, side] of [
        [fileA, a],
        [fileB, b],
      ] as const) {
        if (!changedFiles.has(file)) continue;
        sides++;
        const now = countPlaces(lines.get(file)!, side, after);
        const then = countPlaces(lines.get(file)!, side, before);
        if (now > then)
          morePlaces.push(
            `${file}:${side.startLine}-${side.endLine} ${then} → ${now}`,
          );
      }
    }
    return { change, files, sides, morePlaces };
  });
}
