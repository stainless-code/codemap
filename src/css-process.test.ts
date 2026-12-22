import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSS_PROCESS_READY, parseStylesheets } from "./css-process";

let root = "";

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Parse `a.css` and `b.css` with a child that runs `script`. */
function parseWith(script: string) {
  root = mkdtempSync(join(tmpdir(), "codemap-css-process-"));
  for (const name of ["a", "b"]) {
    writeFileSync(join(root, `${name}.css`), `.${name} {}\n`);
  }
  const workerPath = join(root, "child.mjs");
  writeFileSync(workerPath, script);
  return parseStylesheets(
    { files: ["a.css", "b.css"], projectRoot: root },
    { workerPath, maxProcesses: 2, batchSize: 250 },
  );
}

const ready = `process.send(${JSON.stringify(CSS_PROCESS_READY)});`;

describe("parseStylesheets", () => {
  test.each([
    ["ends", "process.exit(1);"],
    ["throws", 'throw new Error("no");'],
  ])(
    "parses here when the child %s before it is ready",
    async (_name, script) => {
      const results = await parseWith(script);
      expect(results.map((r) => [r.relPath, r.parseError])).toEqual([
        ["a.css", undefined],
        ["b.css", undefined],
      ]);
      expect(results[1]!.cssClasses?.map((row) => row.name)).toEqual(["b"]);
    },
  );

  test.each([
    ["while idle", `${ready} process.exit(0);`],
    [
      "with exit code 1",
      `process.on("message", () => process.exit(1)); ${ready}`,
    ],
    [
      "with exit code 127",
      `process.on("message", () => process.exit(127)); ${ready}`,
    ],
  ])("reports each file when a ready child ends %s", async (_name, script) => {
    const results = await parseWith(script);
    expect(results.map((r) => [r.relPath, r.parseError, r.category])).toEqual([
      ["a.css", "the CSS parser crashed on this file", "text"],
      ["b.css", "the CSS parser crashed on this file", "text"],
    ]);
  });
});
