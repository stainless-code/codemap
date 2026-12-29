#!/usr/bin/env node
// External: Bun's `coverageThreshold` checks each file alone, not the total:
// https://bun.com/docs/test/code-coverage
import { readFileSync } from "node:fs";
import { argv, exit } from "node:process";
import { pathToFileURL } from "node:url";

const isSource = (file) =>
  file.startsWith("src/") &&
  !file.startsWith("src/test-helpers/") &&
  !/\.test\.[a-z]+$/.test(file);

/** @param {string[]} reports the texts of lcov files */
export function coverageOf(reports) {
  const isCovered = new Map();
  for (const report of reports) {
    let file = "";
    for (const line of report.split("\n")) {
      if (line.startsWith("SF:")) file = line.slice(3).trim();
      if (!line.startsWith("DA:") || !isSource(file)) continue;
      const [number, hits] = line.slice(3).split(",");
      const key = `${file}:${number}`;
      isCovered.set(key, isCovered.get(key) === true || Number(hits) > 0);
    }
  }
  const covered = [...isCovered.values()].filter(Boolean).length;
  return { lines: isCovered.size, covered };
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) {
  const [limit, ...files] = argv.slice(2);
  const { lines, covered } = coverageOf(
    files.map((file) => readFileSync(file, "utf8")),
  );
  const percent = lines === 0 ? 0 : (100 * covered) / lines;
  console.log(
    `The tests ran ${percent.toFixed(1)}% of ${lines} lines. The limit is ${limit}%.`,
  );
  if (lines === 0 || percent < Number(limit)) exit(1);
}
