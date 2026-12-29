import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { coverageOf } from "./check-coverage.mjs";

test("adds up what each half of the tests ran", () => {
  const first = "SF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n";
  const second =
    "SF:src/a.ts\nDA:1,0\nDA:2,3\nend_of_record\nSF:src/b.ts\nDA:1,0\nDA:2,0\nend_of_record\n";
  expect(coverageOf([first, second])).toEqual({ lines: 4, covered: 2 });
});

test("counts only the source, not tests, helpers or temporary files", () => {
  const report = [
    "src/a.ts",
    "src/a.test.ts",
    "src/test-helpers/git.ts",
    "../../tmp/project/config.ts",
  ]
    .map((file) => `SF:${file}\nDA:1,1\nend_of_record\n`)
    .join("");
  expect(coverageOf([report])).toEqual({ lines: 1, covered: 1 });
});

test("fails below the limit and without any lines", async () => {
  const file = join(tmpdir(), `check-coverage-${process.pid}.info`);
  const check = async (limit, report) => {
    await Bun.write(file, report);
    const script = join(import.meta.dir, "check-coverage.mjs");
    const run = Bun.spawnSync(["node", script, String(limit), file]);
    await Bun.file(file).delete();
    return [run.exitCode, run.stdout.toString()];
  };
  const half = "SF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n";
  expect(await check(50, half)).toEqual([
    0,
    "The tests ran 50.0% of 2 lines. The limit is 50%.\n",
  ]);
  expect((await check(51, half))[0]).toBe(1);
  expect((await check(0, ""))[0]).toBe(1);
});
