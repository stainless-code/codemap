import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeProjectFiles } from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const built = join(import.meta.dir, "../../dist/index.mjs");
const programs: [string, string[]][] = [
  ["Bun", [process.execPath, join(import.meta.dir, "../index.ts")]],
  ...(existsSync(built)
    ? [["Node", ["node", built]] as [string, string[]]]
    : []),
];
const MANY_ROWS =
  "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 20000) SELECT i FROM n";

const READ_ONE_BYTE = `{ "$@" 2> errors.txt; echo $?" $(cat errors.txt)" > end.txt; } | head -c 1`;

test.skipIf(process.platform === "win32").each(programs)(
  "a reader that stops early changes no exit code and causes no error (%s)",
  (_, program) => {
    const cwd = makeDir("codemap-closed-pipe-");
    writeProjectFiles(cwd, { "a.ts": "export const a = 1;\n" });
    const run = (...args: string[]): string => {
      spawnSync("sh", ["-c", READ_ONE_BYTE, "sh", ...program, ...args], {
        cwd,
      });
      return readFileSync(join(cwd, "end.txt"), "utf8").trim();
    };
    run();
    expect(run("skill", "--full")).toBe("0");
    expect(run("query", "--ci", MANY_ROWS)).toBe("1");
  },
);
