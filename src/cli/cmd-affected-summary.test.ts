import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { handleRequest } from "../application/http-server";
import { createMcpServer } from "../application/mcp-server";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const INDEX_TS = join(import.meta.dir, "..", "index.ts");
const TEST_LIMIT_MS = 60_000;
const roots: string[] = [];

interface Summary {
  tests: number;
  max_depth_reached: number;
  terminated_by: string;
  coverage: {
    coverage: string;
    indexed_files: number;
    include_set_files: number;
    anchor_count: number;
  };
}

function codemap(root: string, ...args: string[]) {
  const r = Bun.spawnSync([
    process.execPath,
    INDEX_TS,
    "--root",
    root,
    ...args,
  ]);
  return {
    exitCode: r.exitCode,
    out: r.stdout.toString(),
    err: r.stderr.toString(),
  };
}

function withSummary(root: string, ...args: string[]) {
  const r = codemap(root, "affected", ...args, "--json", "--with-summary");
  if (r.exitCode !== 0) throw new Error(r.out + r.err);
  return JSON.parse(r.out) as {
    answer: string;
    matches: Array<{ test_path: string; impact_depth: number }>;
    summary: Summary;
  };
}

function repo(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "affected-summary-")));
  roots.push(root);
  for (const [path, content] of Object.entries({
    "package.json": "{}\n",
    ...files,
  })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function indexed(files: Record<string, string>): string {
  const root = repo(files);
  const r = codemap(root, "--full");
  if (r.exitCode !== 0) throw new Error(r.err);
  return root;
}

function importing(...specifiers: string[]): string {
  const imports = specifiers.map(
    (s, i) => `import { v as v${i} } from "${s}";`,
  );
  const uses = specifiers.map((_, i) => `v${i}`);
  return `${imports.join("\n")}\nexport const v = [${uses.join(", ")}];\n`;
}

const CHAIN = {
  "src/a.ts": importing(),
  "src/b.ts": importing("./a"),
  "src/c.ts": importing("./b"),
  "src/unrelated.ts": importing(),
  "test/c.test.ts": importing("../src/c"),
};

const CYCLE = {
  "src/a.ts": importing("./b"),
  "src/b.ts": importing("./a"),
  "test/b.test.ts": importing("../src/b"),
};

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("affected --with-summary on 10 layers of 6 files", () => {
  let root: string;

  beforeAll(() => {
    const files: Record<string, string> = {
      "test/top.test.ts": importing("../src/l9_0"),
    };
    for (let layer = 0; layer < 10; layer++) {
      const below = Array.from({ length: 6 }, (_, i) => `./l${layer - 1}_${i}`);
      for (let i = 0; i < 6; i++) {
        files[`src/l${layer}_${i}.ts`] = importing(
          ...(layer === 0 ? [] : below),
        );
      }
    }
    root = indexed(files);
  }, TEST_LIMIT_MS);

  it("reports the walk that max_depth cut short", () => {
    const r = withSummary(root, "src/l0_0.ts", "--params", "max_depth=4");
    expect(r.matches).toEqual([]);
    expect(r.summary).toMatchObject({
      tests: 0,
      max_depth_reached: 4,
      terminated_by: "depth",
    });
  });

  it("reports a finished walk, and the coverage of a full index", () => {
    const r = withSummary(root, "src/l0_0.ts");
    expect(r.matches).toMatchObject([
      { test_path: "test/top.test.ts", impact_depth: 10 },
    ]);
    expect(r.summary).toEqual({
      tests: 1,
      max_depth_reached: 10,
      terminated_by: "exhausted",
      coverage: {
        coverage: "full",
        indexed_files: 62,
        include_set_files: 62,
        anchor_count: 0,
      },
    });
  });
});

describe("affected --with-summary at the edge of the cap", () => {
  let chain: string;
  let cycle: string;

  beforeAll(() => {
    chain = indexed(CHAIN);
    cycle = indexed(CYCLE);
  }, TEST_LIMIT_MS);

  it("is exhausted when the walk ends exactly at the cap", () => {
    expect(
      withSummary(chain, "src/a.ts", "--params", "max_depth=3").summary,
    ).toMatchObject({
      tests: 1,
      max_depth_reached: 3,
      terminated_by: "exhausted",
    });
  });

  it("is depth when one more hop was left", () => {
    expect(
      withSummary(chain, "src/a.ts", "--params", "max_depth=2").summary,
    ).toMatchObject({ tests: 0, max_depth_reached: 2, terminated_by: "depth" });
  });

  it("max_depth=0 depends on whether anything imports the change", () => {
    const at = (path: string) =>
      withSummary(chain, path, "--params", "max_depth=0").summary;
    expect(at("src/a.ts").terminated_by).toBe("depth");
    expect(at("test/c.test.ts")).toMatchObject({
      tests: 1,
      max_depth_reached: 0,
      terminated_by: "exhausted",
    });
  });

  it("a file already visited doesn't count as left unvisited", () => {
    expect(
      withSummary(cycle, "src/a.ts", "--params", "max_depth=2").summary,
    ).toMatchObject({
      tests: 1,
      max_depth_reached: 2,
      terminated_by: "exhausted",
    });
  });

  it("a max_depth above the file count is exhausted", () => {
    for (const root of [chain, cycle]) {
      expect(
        withSummary(root, "src/a.ts", "--params", "max_depth=1000000000")
          .summary.terminated_by,
      ).toBe("exhausted");
    }
  });
});

describe("affected --with-summary on a scoped index", () => {
  it(
    "reports how much of the repo it covers",
    () => {
      const { matches, summary } = withSummary(repo(CHAIN), "src/a.ts");
      expect(matches).toMatchObject([
        { test_path: "test/c.test.ts", impact_depth: 3 },
      ]);
      expect(summary).toMatchObject({
        terminated_by: "exhausted",
        coverage: { coverage: "partial", anchor_count: 1 },
      });
      expect(summary.coverage.indexed_files).toBeLessThan(
        summary.coverage.include_set_files,
      );
    },
    TEST_LIMIT_MS,
  );

  it(
    "still sees the file past the cap",
    () => {
      const at = (depth: number) =>
        withSummary(repo(CHAIN), "src/a.ts", "--params", `max_depth=${depth}`)
          .summary.terminated_by;
      expect(at(2)).toBe("depth");
      expect(at(3)).toBe("exhausted");
    },
    TEST_LIMIT_MS,
  );

  it(
    "doesn't trust a frozen index that stops at the cap",
    () => {
      const root = repo(CHAIN);
      const params = ["src/a.ts", "--params", "max_depth=2"];
      expect(codemap(root, "affected", ...params, "--json").out).toBe("[]\n");
      const r = codemap(
        root,
        "affected",
        ...params,
        "--no-auto-index",
        "--json",
        "--with-summary",
      );
      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.out).error).toContain("codemap --full");
    },
    TEST_LIMIT_MS,
  );
});

describe("affected says what its list is", () => {
  const DOUBT_ONE =
    "codemap doesn't know whether it runs a certain function. `impact <function>` lists the callers of one.";
  const DOUBT =
    "codemap doesn't know which of them run a certain function. `impact <function>` lists the callers of one.";
  const answers = (root: string, ...args: string[]) =>
    withSummary(root, ...args).answer;

  it("before the list, in the terminal and with --json", () => {
    const root = indexed(CHAIN);
    const sentence = `1 test file imports \`src/a.ts\`, directly or through other files. ${DOUBT_ONE}`;
    expect(codemap(root, "affected", "src/a.ts")).toMatchObject({
      out: "test/c.test.ts\t(depth 3)\n",
      err: `${sentence}\n`,
    });
    const { err } = codemap(root, "affected", "src/a.ts", "--json");
    expect(err.split("\n")[0]).toBe(sentence);
    expect(answers(root, "src/a.ts")).toBe(sentence);
  });

  it("for changed tests, a cut search, other links than imports and no test", () => {
    const root = indexed({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
      "src/alone.ts": "export const alone = 1;\n",
      "test/a.test.ts": 'import { a } from "../src/a";\na;\n',
      "test/b.test.ts": 'import { b } from "../src/b";\nb;\n',
      "test/reads.test.ts": "test('x', () => {});\n",
      ".codemap/config.json": JSON.stringify({
        testReads: [{ test: "test/reads.test.ts", globs: ["src/b.ts"] }],
      }),
    });
    expect(answers(root, "src/a.ts")).toBe(
      `2 test files import \`src/a.ts\`, directly or through other files. ${DOUBT}`,
    );
    expect(answers(root, "src/a.ts", "test/b.test.ts")).toBe(
      `1 changed file is a test file itself. 1 other test file imports one of the 2 changed files, directly or through other files. ${DOUBT_ONE}`,
    );
    expect(answers(root, "src/a.ts", "--params", "max_depth=1")).toBe(
      `1 test file imports \`src/a.ts\`, directly or through other files. The search stopped at \`max_depth\` 1, so there may be more. ${DOUBT_ONE}`,
    );
    expect(answers(root, "src/b.ts")).toContain(
      "The setting `testReads` adds 1 test file.",
    );
    expect(answers(root, "src/alone.ts")).toBe(
      "No test file imports `src/alone.ts`, directly or through other files.",
    );
  });

  const FROM_CALC = 'import { calc } from "../src/calc";\ncalc();\n';
  const CALC = {
    "src/calc.ts": "export const calc = () => 1;\n",
    "src/mid.ts":
      'import { calc } from "./calc";\nexport const mid = () => calc();\n',
    "test/calc.test.ts": FROM_CALC,
    "test/reads.test.ts": FROM_CALC,
    "test/top.test.ts": 'import { mid } from "../src/mid";\nmid();\n',
    ".codemap/config.json": JSON.stringify({
      testReads: [{ test: "test/reads.test.ts", globs: ["src/calc.ts"] }],
    }),
  };

  it("counts a test that imports the file and is in testReads as an importer", () => {
    const root = indexed(CALC);
    expect(answers(root, "src/calc.ts")).toBe(
      `3 test files import \`src/calc.ts\`, directly or through other files. ${DOUBT}`,
    );
    expect(answers(root, "src/calc.ts", "--params", "max_depth=1")).toBe(
      `2 test files import \`src/calc.ts\`, directly or through other files. The search stopped at \`max_depth\` 1, so there may be more. ${DOUBT}`,
    );
  });

  it("counts a test in testReads that codemap finds through its package", () => {
    const root = indexed({
      "lib/package.json": '{ "name": "@me/lib", "main": "dist/i.js" }',
      "lib/src/i.ts": "export const x = 1;\n",
      "app/a.test.ts": 'import { x } from "@me/lib";\nx;\n',
      ".codemap/config.json": JSON.stringify({
        testReads: [{ test: "app/a.test.ts", globs: ["lib/src/i.ts"] }],
      }),
    });
    expect(answers(root, "lib/src/i.ts")).toBe(
      `1 test file imports \`lib/src/i.ts\`, directly or through other files. For 1 of them codemap only knows the package that they import (\`package_fallback\`). ${DOUBT_ONE}`,
    );
  });

  it("says which files count when a glob leaves some out", () => {
    const root = indexed(CALC);
    const withGlob = ["src/calc.ts", "--params", "test_glob=test/t*"];
    expect(answers(root, ...withGlob)).toBe(
      `Counting only files that match \`test/t*\` or in which codemap finds a test, 1 test file imports \`src/calc.ts\`, directly or through other files. ${DOUBT_ONE}`,
    );
    withGlob[2] = "test_glob=e2e/*";
    expect(answers(root, ...withGlob, "--test-glob-only")).toBe(
      "Counting only files that match `e2e/*`, no test file imports `src/calc.ts`, directly or through other files.",
    );
  });
});

describe("affected --with-summary usage", () => {
  it("an empty change set is complete and creates no index", () => {
    const root = repo(CHAIN);
    const r = Bun.spawnSync(
      [
        process.execPath,
        INDEX_TS,
        "--root",
        root,
        "affected",
        "--stdin",
        "--no-auto-index",
        "--json",
        "--with-summary",
      ],
      { stdin: Buffer.from("") },
    );
    expect(JSON.parse(r.stdout.toString())).toEqual({
      answer: "No file has changed, so there is no test file to list.",
      matches: [],
      summary: {
        tests: 0,
        max_depth_reached: 0,
        terminated_by: "exhausted",
        coverage: {
          coverage: "full",
          indexed_files: 0,
          include_set_files: 0,
          anchor_count: 0,
        },
      },
    });
    expect(existsSync(join(root, ".codemap", "index.db"))).toBe(false);
  });

  it("needs --json", () => {
    const r = codemap(repo(CHAIN), "affected", "src/a.ts", "--with-summary");
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("--with-summary requires --json");
  });
});

describe("affected summary over MCP and HTTP", () => {
  let chain: string;

  beforeAll(() => {
    chain = indexed(CHAIN);
  }, TEST_LIMIT_MS);

  async function mcpBlocks(
    args: Record<string, unknown>,
    root = chain,
  ): Promise<string[]> {
    await createCodemap({ root });
    const server = createMcpServer({ version: "0.0.0-test", root });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const r = (await client.callTool({
        name: "affected",
        arguments: args,
      })) as { content: Array<{ text: string }> };
      return r.content.map((block) => block.text);
    } finally {
      await server.close();
    }
  }

  async function httpAffected(args: Record<string, unknown>, root = chain) {
    await createCodemap({ root });
    const server = createServer((req, res) => {
      void handleRequest(req, res, {
        version: "0.0.0-test",
        root,
        host: "127.0.0.1",
        port: 0,
        token: undefined,
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as { port: number };
      const r = await fetch(`http://127.0.0.1:${port}/tool/affected`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      return {
        body: await r.text(),
        summary: r.headers.get("x-codemap-affected-summary"),
        answer: r.headers.get("x-codemap-answer"),
      };
    } finally {
      server.close();
    }
  }

  it("all three report the same values and the default rows", async () => {
    for (const [depth, terminatedBy] of [
      [2, "depth"],
      [3, "exhausted"],
    ] as const) {
      const params = ["src/a.ts", "--params", `max_depth=${depth}`];
      const cli = withSummary(chain, ...params);
      const rows = codemap(chain, "affected", ...params, "--json").out.trim();
      const args = { paths: ["src/a.ts"], max_depth: depth };
      const mcp = await mcpBlocks(args);
      const http = await httpAffected(args);

      expect(cli.summary.terminated_by).toBe(terminatedBy);
      expect(rows).toBe(JSON.stringify(cli.matches));
      expect(mcp[0]).toBe(cli.answer);
      expect(http.answer).toBe(cli.answer);
      expect(mcp[1]).toBe(rows);
      expect(http.body.trim()).toBe(rows);

      expect(mcp[2]).toStartWith("@codemap/index_freshness\n");
      const [prefix, summary] = mcp.at(-1)!.split("\n");
      expect(prefix).toBe("@codemap/affected_summary");
      expect(JSON.parse(summary!)).toEqual(cli.summary);
      expect(JSON.parse(http.summary!)).toEqual(cli.summary);
    }
  }, 60_000);

  it("all three mark a test that comes from a whole package", async () => {
    const workspace = indexed({
      "packages/lib/package.json": '{ "name": "@me/lib", "main": "dist/i.js" }',
      "packages/lib/src/i.ts": "export const x = 1;\n",
      "packages/app/a.test.ts": 'import { x } from "@me/lib";\nx;\n',
    });
    const paths = ["packages/lib/src/i.ts"];
    const cli = withSummary(workspace, ...paths);
    expect(cli.matches).toMatchObject([
      {
        test_path: "packages/app/a.test.ts",
        impact_depth: 1,
        package_fallback: "@me/lib (packages/app/a.test.ts)",
      },
    ]);
    expect(cli.summary.terminated_by).toBe("exhausted");

    expect(cli.answer).toContain(
      "For 1 of them codemap only knows the package",
    );

    const mcp = await mcpBlocks({ paths }, workspace);
    const http = await httpAffected({ paths }, workspace);
    expect(JSON.parse(mcp[1]!)).toEqual(cli.matches);
    expect(JSON.parse(http.body)).toEqual(cli.matches);
    expect(JSON.parse(mcp.at(-1)!.split("\n")[1]!)).toEqual(cli.summary);
    expect(JSON.parse(http.summary!)).toEqual(cli.summary);
  }, 60_000);
});
