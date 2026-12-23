/**
 * `affected` and `high-crap-score` walk files, not import paths (#437).
 * On the dense graphs below the paths number in the millions, so a walk that
 * follows each one can't finish inside the limit. Every command runs in a child
 * process: SQLite blocks its thread, and only a kill can stop a runaway query.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const INDEX_TS = join(import.meta.dir, "..", "index.ts");
/** A command takes about 0.1 s here; the path walk took 12 s and 2.5 GB. */
const QUERY_LIMIT_MS = 5_000;
const INDEX_LIMIT_MS = 60_000;
/** Room for the few commands one test runs, so the kill reports first. */
const TEST_LIMIT_MS = 30_000;

const COMPLEX_FUNCTION = `export function tangled(n: number): number {
${Array.from({ length: 12 }, (_, i) => `  if (n === ${i}) return ${i * 2};`).join("\n")}
  return n;
}
`;

const roots: string[] = [];

function runCodemap(root: string, args: string[], timeout: number): string {
  const r = Bun.spawnSync(
    [process.execPath, INDEX_TS, "--root", root, ...args],
    { stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL" },
  );
  if (r.exitedDueToTimeout === true) {
    throw new Error(`codemap ${args.join(" ")}: still running at ${timeout}ms`);
  }
  if (r.exitCode !== 0) {
    throw new Error(`codemap ${args.join(" ")}: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

/** Write `files` to a temp directory and index it. */
function indexedRepo(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "file-walks-")));
  roots.push(root);
  for (const [path, content] of Object.entries({
    "package.json": "{}\n",
    ...files,
  })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  runCodemap(root, ["--full"], INDEX_LIMIT_MS);
  return root;
}

/** Source of a file that imports each of `specifiers` and exports `v`. */
function importing(...specifiers: string[]): string {
  const imports = specifiers.map(
    (s, i) => `import { v as v${i} } from "${s}";`,
  );
  const uses = specifiers.map((_, i) => `v${i}`);
  return `${imports.join("\n")}\nexport const v = [${uses.join(", ")}];\n`;
}

/** `affected` rows as `[test_path, impact_depth]`, in the order returned. */
function affected(
  root: string,
  changed: string,
  maxDepth?: number,
): Array<[string, number]> {
  const params =
    maxDepth === undefined ? [] : ["--params", `max_depth=${maxDepth}`];
  const rows = JSON.parse(
    runCodemap(
      root,
      ["affected", changed, ...params, "--json"],
      QUERY_LIMIT_MS,
    ),
  ) as Array<{ test_path: string; impact_depth: number }>;
  return rows.map((r) => [r.test_path, r.impact_depth]);
}

/** Estimated coverage per file that holds a complex function. */
function crapCoverage(root: string): Record<string, number> {
  const rows = JSON.parse(
    runCodemap(
      root,
      ["query", "--recipe", "high-crap-score", "--json"],
      QUERY_LIMIT_MS,
    ),
  ) as Array<{ file_path: string; effective_coverage_pct: number }>;
  return Object.fromEntries(
    rows.map((r) => [r.file_path, r.effective_coverage_pct]),
  );
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("10 layers of 6 files, each importing the whole layer below", () => {
  let root: string;

  beforeAll(() => {
    const files: Record<string, string> = {
      "test/top.test.ts": importing("../src/l9_0"),
      "src/alone.ts": COMPLEX_FUNCTION,
    };
    for (let layer = 0; layer < 10; layer++) {
      const below = Array.from({ length: 6 }, (_, i) => `./l${layer - 1}_${i}`);
      for (let i = 0; i < 6; i++) {
        files[`src/l${layer}_${i}.ts`] = importing(
          ...(layer === 0 ? [] : below),
        );
      }
    }
    files["src/l0_0.ts"] += COMPLEX_FUNCTION;
    root = indexedRepo(files);
  }, INDEX_LIMIT_MS);

  it(
    "affected finds the test above the top layer",
    () => {
      expect(affected(root, "src/l0_0.ts")).toEqual([["test/top.test.ts", 10]]);
    },
    TEST_LIMIT_MS,
  );

  it(
    "high-crap-score counts the bottom layer as reachable from the test",
    () => {
      expect(crapCoverage(root)).toEqual({
        "src/l0_0.ts": 40,
        "src/alone.ts": 0,
      });
    },
    TEST_LIMIT_MS,
  );
});

describe("12 files that all import each other", () => {
  let root: string;

  beforeAll(() => {
    const files: Record<string, string> = {
      "test/far.test.ts": importing("../src/f5"),
      "test/near.test.ts": importing("../src/f0", "../src/f5"),
    };
    for (let i = 0; i < 12; i++) {
      const others = Array.from({ length: 12 }, (_, k) => k)
        .filter((k) => k !== i)
        .map((k) => `./f${k}`);
      files[`src/f${i}.ts`] = importing(...others);
    }
    files["src/f11.ts"] += COMPLEX_FUNCTION;
    root = indexedRepo(files);
  }, INDEX_LIMIT_MS);

  const everyTestOnce: Array<[string, number]> = [
    ["test/near.test.ts", 1],
    ["test/far.test.ts", 2],
  ];

  it(
    "affected returns each test once, at its shortest depth",
    () => {
      expect(affected(root, "src/f0.ts")).toEqual(everyTestOnce);
    },
    TEST_LIMIT_MS,
  );

  it(
    "affected finishes when max_depth is far above the file count",
    () => {
      expect(affected(root, "src/f0.ts", 1_000_000_000)).toEqual(everyTestOnce);
    },
    TEST_LIMIT_MS,
  );

  it(
    "high-crap-score finishes",
    () => {
      expect(crapCoverage(root)).toEqual({ "src/f11.ts": 40 });
    },
    TEST_LIMIT_MS,
  );
});

describe("a chain with a shortcut", () => {
  let root: string;

  beforeAll(() => {
    root = indexedRepo({
      "src/base.ts": importing(),
      "src/mid.ts": importing("./base"),
      "src/top.ts": importing("./mid"),
      "test/chain.test.ts": importing("../src/top"),
      // Reaches base at 1, 2 and 3 hops.
      "test/shortcut.test.ts": importing(
        "../src/top",
        "../src/mid",
        "../src/base",
      ),
    });
  }, INDEX_LIMIT_MS);

  it(
    "reports the shortest depth of a test reachable at several",
    () => {
      expect(affected(root, "src/base.ts")).toEqual([
        ["test/shortcut.test.ts", 1],
        ["test/chain.test.ts", 3],
      ]);
    },
    TEST_LIMIT_MS,
  );

  it(
    "max_depth=0 returns only a changed test",
    () => {
      expect(affected(root, "src/base.ts", 0)).toEqual([]);
      expect(affected(root, "test/chain.test.ts", 0)).toEqual([
        ["test/chain.test.ts", 0],
      ]);
    },
    TEST_LIMIT_MS,
  );

  it(
    "max_depth=1 stops after the direct importers",
    () => {
      expect(affected(root, "src/base.ts", 1)).toEqual([
        ["test/shortcut.test.ts", 1],
      ]);
    },
    TEST_LIMIT_MS,
  );

  it(
    "max_depth includes a test at exactly that depth",
    () => {
      expect(affected(root, "src/base.ts", 2)).toEqual([
        ["test/shortcut.test.ts", 1],
      ]);
      expect(affected(root, "src/base.ts", 3)).toEqual([
        ["test/shortcut.test.ts", 1],
        ["test/chain.test.ts", 3],
      ]);
    },
    TEST_LIMIT_MS,
  );
});

describe("a ring of 1500 files, each importing the next 8", () => {
  const COUNT = 1500;
  let root: string;

  beforeAll(() => {
    const files: Record<string, string> = {
      "test/ring.test.ts": importing("../src/f0"),
    };
    for (let i = 0; i < COUNT; i++) {
      files[`src/f${i}.ts`] = importing(
        ...Array.from({ length: 8 }, (_, k) => `./f${(i + k + 1) % COUNT}`),
      );
    }
    root = indexedRepo(files);
  }, INDEX_LIMIT_MS);

  it(
    "affected visits a file once, also without a useful max_depth",
    () => {
      expect(affected(root, "src/f800.ts", 1_000_000_000)).toEqual([
        ["test/ring.test.ts", 101],
      ]);
    },
    TEST_LIMIT_MS,
  );
});

describe("a chain longer than 50 imports", () => {
  let root: string;

  beforeAll(() => {
    // The test imports c1, so c50 is 50 hops down and c51 is 51.
    const files: Record<string, string> = {
      "test/chain.test.ts": importing("../src/c1"),
      "src/c51.ts": importing() + COMPLEX_FUNCTION,
    };
    for (let i = 1; i <= 50; i++) {
      files[`src/c${i}.ts`] = importing(`./c${i + 1}`);
    }
    files["src/c50.ts"] += COMPLEX_FUNCTION;
    root = indexedRepo(files);
  }, INDEX_LIMIT_MS);

  it(
    "affected stops at the default depth of 50",
    () => {
      expect(affected(root, "src/c50.ts")).toEqual([
        ["test/chain.test.ts", 50],
      ]);
      expect(affected(root, "src/c51.ts")).toEqual([]);
      expect(affected(root, "src/c51.ts", 51)).toEqual([
        ["test/chain.test.ts", 51],
      ]);
    },
    TEST_LIMIT_MS,
  );

  it(
    "high-crap-score stops at 50",
    () => {
      expect(crapCoverage(root)).toEqual({ "src/c50.ts": 40, "src/c51.ts": 0 });
    },
    TEST_LIMIT_MS,
  );
});
