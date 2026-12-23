import { beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeProjectRecipe } from "../test-helpers/project-recipe";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "..", "index.ts");

setDefaultTimeout(60_000);

const FILES: Record<string, string> = {
  "src/measured.ts": "export function measured() {\n  return 1;\n}\n",
  "src/unmeasured.ts": "export function unmeasured() {\n  return 2;\n}\n",
  "src/barrel.ts": 'export { measured } from "./measured";\n',
  "src/one.ts": `import { measured } from "./barrel";
import { unmeasured } from "./unmeasured";
export const one = measured() + unmeasured();
`,
  "src/two.ts": `import { measured } from "./barrel";
export const two = measured();
`,
  "coverage/lcov.info": `SF:src/measured.ts
DA:1,1
DA:2,0
end_of_record
`,
};

const tempDir = tempDirs();
let root: string;

function codemap(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, CLI, "--root", root, ...args], {
    env: process.env,
  });
  expect(proc.stderr.toString() + proc.exitCode).toEndWith("0");
  return proc.stdout.toString();
}

function rows(...args: string[]): Record<string, unknown>[] {
  return JSON.parse(codemap("query", "--json", ...args));
}

beforeAll(() => {
  root = tempDir("codemap-fans-");
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  codemap("--full");
  codemap("ingest-coverage", "coverage/lcov.info");
});

describe("fan-in", () => {
  it("shows measured coverage, and null without it", () => {
    expect(rows("-r", "fan-in")).toMatchObject([
      { to_path: "src/barrel.ts", fan_in: 2, coverage_pct: null },
      { to_path: "src/measured.ts", fan_in: 1, coverage_pct: 50 },
      { to_path: "src/unmeasured.ts", fan_in: 1, coverage_pct: null },
    ]);
  });

  it("leaves barrels out on request", () => {
    expect(
      rows("-r", "fan-in", "--params", "without_barrels=true").map(
        (row) => row.to_path,
      ),
    ).toEqual(["src/measured.ts", "src/unmeasured.ts"]);
  });

  it("still gives context its hubs under a project fan-in", () => {
    writeProjectRecipe(
      root,
      "fan-in",
      "SELECT to_path, COUNT(*) AS fan_in FROM dependencies GROUP BY to_path ORDER BY fan_in DESC, to_path LIMIT 3",
      "Hubs.\n",
    );
    const context = JSON.parse(codemap("context"));
    rmSync(join(root, ".codemap", "recipes"), { recursive: true });
    expect(context.start_here.hub_leaders[0]).toMatchObject({
      file_path: "src/barrel.ts",
      fan_in: 2,
    });
  });

  it("still gives context its hubs", () => {
    const context = JSON.parse(codemap("context"));
    expect(context.start_here.hub_leaders[0]).toMatchObject({
      file_path: "src/barrel.ts",
      fan_in: 2,
    });
  });
});

describe("fan-out", () => {
  it("names some of the targets", () => {
    expect(rows("-r", "fan-out")).toMatchObject([
      {
        from_path: "src/one.ts",
        deps: 2,
        sample_targets: "src/barrel.ts | src/unmeasured.ts",
      },
      { from_path: "src/barrel.ts", deps: 1 },
      { from_path: "src/two.ts", deps: 1 },
    ]);
  });
});
