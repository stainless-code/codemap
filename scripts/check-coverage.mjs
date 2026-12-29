#!/usr/bin/env node
// External: Bun's `coverageThreshold` checks each file alone, not the total:
// https://bun.com/docs/test/code-coverage
import { readdirSync, readFileSync } from "node:fs";
import { argv, exit } from "node:process";
import { pathToFileURL } from "node:url";

const isSource = (file) =>
  file.startsWith("src/") &&
  !file.startsWith("src/test-helpers/") &&
  !/\.(test|d)\.[a-z]+$/.test(file);

const linesOfCode = (text) =>
  text.split("\n").filter((line) => !/^\s*($|\/\/|\/?\*)/.test(line)).length;

/**
 * A file that no test loads is missing from the reports, so its lines count as not covered.
 * @param {string[]} reports the texts of lcov files
 * @param {Record<string, string>} sources the text of each source file
 */
export function coverageOf(reports, sources = {}) {
  const isCovered = new Map();
  const loaded = new Set();
  for (const report of reports) {
    let file = "";
    for (const line of report.split("\n")) {
      if (line.startsWith("SF:")) file = line.slice(3).trim();
      if (!line.startsWith("DA:") || !isSource(file)) continue;
      loaded.add(file);
      const [number, hits] = line.slice(3).split(",");
      const key = `${file}:${number}`;
      isCovered.set(key, isCovered.get(key) === true || Number(hits) > 0);
    }
  }
  const missing = Object.keys(sources).filter(
    (file) => isSource(file) && !loaded.has(file),
  );
  const unseen = missing.map((file) => linesOfCode(sources[file]));
  return {
    lines: unseen.reduce((sum, count) => sum + count, isCovered.size),
    covered: [...isCovered.values()].filter(Boolean).length,
    missing,
  };
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) {
  const [limit, ...files] = argv.slice(2);
  const read = (file) => readFileSync(file, "utf8");
  const sources = Object.fromEntries(
    readdirSync("src", { recursive: true })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => `src/${file.replaceAll("\\", "/")}`)
      .map((file) => [file, read(file)]),
  );
  const { lines, covered, missing } = coverageOf(files.map(read), sources);
  const percent = covered === 0 ? 0 : (100 * covered) / lines;
  console.log(
    `The tests ran ${percent.toFixed(1)}% of ${lines} lines. The limit is ${limit}%.`,
  );
  if (missing.length > 0) {
    console.log(
      `Not measured, so counted as not covered (${missing.length} files): ${missing.sort().join(", ")}`,
    );
  }
  const isEnough = covered > 0 && percent >= Number(limit);
  if (!isEnough) exit(1);
}
