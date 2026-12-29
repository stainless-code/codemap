import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { coverageOf } from "./check-coverage.mjs";

const HALF = "SF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n";

test("adds up what each half of the tests ran", () => {
  const second =
    "SF:src/a.ts\nDA:1,0\nDA:2,3\nend_of_record\nSF:src/b.ts\nDA:1,0\nDA:2,0\nend_of_record\n";
  expect(coverageOf([HALF, second])).toEqual({
    lines: 4,
    covered: 2,
    missing: [],
  });
});

test("counts only the source, not tests, helpers or temporary files", () => {
  const files = [
    "src/a.ts",
    "src/a.test.ts",
    "src/test-helpers/git.ts",
    "../../tmp/project/config.ts",
  ];
  const report = files.map((file) => `SF:${file}\nDA:1,1\n`).join("");
  const sources = Object.fromEntries(files.map((file) => [file, "a();\n"]));
  expect(coverageOf([report], sources)).toEqual({
    lines: 1,
    covered: 1,
    missing: [],
  });
});

test("counts a file that no test loads as not covered", () => {
  const forgotten = "// why\n/**\n * what\n */\n\nexport const b = 1;\nb();\n";
  expect(
    coverageOf([HALF], { "src/a.ts": "a", "src/b.ts": forgotten }),
  ).toEqual({ lines: 4, covered: 1, missing: ["src/b.ts"] });
});

test("fails below the limit, without any report and with a limit that is no number", () => {
  const root = mkdtempSync(join(tmpdir(), "check-coverage-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), "a();\nb();\n");
    const check = (limit, report) => {
      writeFileSync(join(root, "lcov.info"), report);
      const script = join(import.meta.dir, "check-coverage.mjs");
      const run = Bun.spawnSync(["node", script, String(limit), "lcov.info"], {
        cwd: root,
      });
      return [run.exitCode, run.stdout.toString()];
    };
    expect(check(50, HALF)).toEqual([
      0,
      "The tests ran 50.0% of 2 lines. The limit is 50%.\n",
    ]);
    expect(check(51, HALF)[0]).toBe(1);
    expect(check(0, "")[0]).toBe(1);
    expect(check("80 %", HALF)[0]).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
