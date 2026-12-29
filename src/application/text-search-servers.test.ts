import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { createCodemap } from "../api";
import { resolveCodemapConfig } from "../config";
import { isProcessAlive } from "../process-alive";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { initGitRepository, writeProjectFiles } from "../test-helpers/git-repo";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { serverClients } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";
import { searchTextInServer } from "./text-search-process";

installCodemapTestTeardown();

const tempDir = tempDirs();
const servers = serverClients();
const CLI = join(import.meta.dir, "../index.ts");
const LONG_WORD = "a".repeat(3_000_000);
const SLOW = {
  files: { "1.txt": LONG_WORD, "2.txt": LONG_WORD, "3.txt": LONG_WORD },
  request: { texts: ["(\\w+HIT)"], regex: true },
};

function project(files: Record<string, string>): string {
  const root = tempDir("codemap-search-servers-");
  writeProjectFiles(root, { "a.ts": "export function save() {}\n", ...files });
  initGitRepository(root);
  return root;
}

function searchesOf(pid: number): string[] {
  const args = ["-P", String(pid), "-f", "text-search-child"];
  const { stdout, error } = spawnSync("pgrep", args, { encoding: "utf8" });
  if (error) throw error;
  return stdout.split("\n").filter(Boolean);
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(10);
  }
}

const COUNT_HITS = "SELECT count(*) AS n FROM hits";
const asQuery = (request: object) => ({ sql: COUNT_HITS, ...request });

const withoutFreshness = (answer: string) =>
  answer.replace(/,"index_freshness":.*$/s, "}");

describe.each(["startMcp", "startHttp"] as const)("%s", (start) => {
  test("answers like the command, as text and as JSON", async () => {
    const root = project({
      "src/store.ts": "class Store {\n  save() {\n    HIT;\n    hit;\n  }\n}\n",
      "src/store.test.ts": 'test("saves", () => {\n  HIT;\n});\n',
      ".env": "KEY=HIT\n",
      "many.md": "HIT\n".repeat(70),
    });
    const command = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, "--root", root, "search", ...args], {
        encoding: "utf8",
      }).stdout.trimEnd();
    expect(command("HIT")).toStartWith('73 lines in 4 files contain "HIT".');

    const ask = await servers[start](root);
    for (const [args, flags] of [
      [{ texts: ["HIT"] }, "HIT"],
      [{ texts: ["H.T"], regex: true, in: "src" }, "--regex H.T --in src"],
      [
        { texts: ["hit", "KEY"], ignore_case: true, limit: 2 },
        "-i hit KEY --limit 2",
      ],
      [
        { texts: ["HIT"], whole_word: true, only: "code", context: 1 },
        "-w HIT --only code -C 1",
      ],
      [{ texts: ["nowhere"] }, "nowhere"],
    ] as [object, string][]) {
      const list = flags.split(" ");
      expect(await ask("search", args)).toBe(command(...list));
      expect(
        JSON.parse(await ask("search", { ...args, format: "json" })),
      ).toEqual(JSON.parse(command(...list, "--json")));
    }
  }, 60_000);

  test("answers another tool while a search is running", async () => {
    const root = project({ "a.txt": "HIT\n".repeat(5_000_000) });
    const ask = await servers[start](root);
    await ask("show", { name: "save" });
    let isOpen = true;
    const search = ask("search", { texts: ["HIT"] }).finally(() => {
      isOpen = false;
    });
    let answered = 0;
    while (isOpen) {
      await ask("show", { name: "save" });
      answered++;
    }
    await search;
    expect(answered).toBeGreaterThan(1);
  }, 60_000);

  test("names the function right after an edit", async () => {
    const root = project({});
    const ask = await servers[start](root);
    await ask("show", { name: "save" });
    for (let i = 1; i <= 12; i++) {
      const text = `${"\n".repeat(i)}function name${i}() {\n  HIT;\n}\n`;
      writeProjectFiles(root, { "a.ts": text });
      for (let again = 0; again < 3; again++) {
        const answer = await ask("search", { texts: ["HIT"], format: "json" });
        const [hit] = JSON.parse(answer).hits;
        expect([hit.line_start, hit.symbol.name]).toEqual([i + 2, `name${i}`]);
      }
    }
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "stops the work of a cancelled call",
    async () => {
      const ask = await servers[start](project(SLOW.files));
      const call = new AbortController();
      const answers = [
        ask("search", SLOW.request, call.signal),
        ask("query", asQuery(SLOW.request), call.signal),
      ];
      await waitUntil(() => searchesOf(ask.pid).length === 2);
      call.abort();
      for (const answer of answers) await expect(answer).rejects.toThrow();
      await Bun.sleep(1_300);
      expect(searchesOf(ask.pid)).toEqual([]);
    },
    60_000,
  );

  test.skipIf(process.platform === "win32")(
    "stops at once and leaves no search behind",
    async () => {
      const ask = await servers[start](project(SLOW.files));
      const answer = ask("search", SLOW.request).catch(() => {});
      await waitUntil(() => searchesOf(ask.pid).length === 1);
      const pids = [ask.pid, ...searchesOf(ask.pid).map(Number)];
      process.kill(ask.pid, "SIGTERM");
      await Bun.sleep(2_000);
      expect(pids.filter(isProcessAlive)).toEqual([]);
      await answer;
    },
    60_000,
  );

  test.skipIf(process.platform === "win32")(
    "runs at most two searches at a time",
    async () => {
      const ask = await servers[start](project(SLOW.files));
      const call = new AbortController();
      const answers = Array.from({ length: 6 }, () =>
        ask("search", SLOW.request, call.signal).catch(() => {}),
      );
      await waitUntil(() => searchesOf(ask.pid).length === 2);
      let most = 0;
      const end = Date.now() + 1_000;
      while (Date.now() < end) {
        most = Math.max(most, searchesOf(ask.pid).length);
        await Bun.sleep(5);
      }
      call.abort();
      await Promise.all(answers);
      expect(most).toBe(2);
    },
    60_000,
  );

  test("answers all when more than two ask at once", async () => {
    const ask = await servers[start](project({ "a.txt": "HIT\n" }));
    await ask("show", { name: "save" });
    const query = asQuery({ texts: ["HIT"] });
    const recipe = { recipe: "find-text", params: { text: "HIT" } };
    const answers = await Promise.all([
      ...Array.from({ length: 5 }, () => ask("query", query)),
      ...Array.from({ length: 5 }, () =>
        ask("query_recipe", { ...recipe, summary: true }),
      ),
      ask("search", { texts: ["HIT"] }),
    ]);
    expect([...new Set(answers.map(withoutFreshness))]).toEqual([
      '[{"n":1}]',
      '{"count":1}',
      expect.stringContaining('1 line in 1 file contains "HIT".'),
    ]);
  }, 60_000);
});

test("a cancelled call that waits its turn ends at once", async () => {
  const config = resolveCodemapConfig(project(SLOW.files), undefined);
  const ended: string[] = [];
  const [first, second, waiting] = ["first", "second", "waiting"].map(
    (name) => {
      const call = new AbortController();
      const search = searchTextInServer(config, SLOW.request, call.signal);
      const end = search.catch(() => ended.push(name));
      return { call, end };
    },
  );
  waiting!.call.abort();
  await waiting!.end;
  expect(ended).toEqual(["waiting"]);
  for (const { call, end } of [first!, second!]) {
    call.abort();
    await end;
  }
});

test.each([
  [{ texts: [] }, "texts: what to search for? For example 'Cannot read'."],
  [{}, "texts: what to search for? For example 'Cannot read'."],
  [{ texts: ["a"], in: "" }, "in: needs a folder, file or pattern."],
  [{ texts: ["a"], only: "docs" }, "only: needs code, tests or other."],
  [{ texts: ["a"], context: -1 }, "context: needs a number of lines."],
  [{ texts: ["a"], limit: 1.5 }, "limit: needs a whole number, or -1 for all."],
  [{ texts: ["a"], limit: -2 }, "limit: needs a whole number, or -1 for all."],
])("refuses %j", async (request, message) => {
  const root = project({});
  const { status, body } = await askHttp(root, "search", request);
  expect(status).toBe(400);
  expect(JSON.parse(body).error).toBe(
    `codemap serve: invalid args for tool "search" — ${message}`,
  );
  const [text] = await askMcp(root, "search", request);
  expect(text).toContain(message.slice(message.indexOf(":") + 2));
});

test("hits has a limit on a server, and is never cut", async () => {
  const line = `HIT ${"x".repeat(1_000_000)}\n`;
  const root = project({
    "many.txt": "HIT\n".repeat(200_000),
    "one.txt": "HIT\n",
    "long/1.txt": line.repeat(15),
    "long/2.txt": line.repeat(15),
  });
  await createCodemap({ root });
  const query = asQuery({ texts: ["HIT"] });
  const ask = async (more: object) => {
    const answer = await askHttp(root, "query", { ...query, ...more });
    const body = JSON.parse(answer.body);
    return [answer.status, body.error ?? body];
  };
  const narrow =
    'Narrow it with "in", "whole_word" or a longer text. The command line has no limit.';
  expect(await ask({ in: "*.txt" })).toEqual([
    400,
    `200,031 lines have the text, too much for \`hits\` on a server: at most 200,000 lines. ${narrow}`,
  ]);
  expect(await ask({ in: "many.txt" })).toEqual([200, [{ n: 200_000 }]]);
  expect(await ask({ in: "long" })).toEqual([
    400,
    `The lines with the text are very long, too much for \`hits\` on a server: at most 30,000,000 characters. ${narrow}`,
  ]);
  const command = spawnSync(
    process.execPath,
    [CLI, "--root", root, "query", "--json", "--text", "HIT", COUNT_HITS],
    { encoding: "utf8" },
  );
  expect(command.stdout.trim()).toBe('[{"n":200031}]');
}, 60_000);

test("an answer of more than 10,000 lines is refused before they are read", async () => {
  const root = project({ "a.txt": "HIT\n".repeat(10_001) });
  await createCodemap({ root });
  const search = (more: object) =>
    askHttp(root, "search", { texts: ["HIT"], format: "json", ...more });
  expect(await search({ limit: -1 })).toMatchObject({
    status: 400,
    body: JSON.stringify({
      error:
        '10,001 lines are too many for one answer, at most 10,000. Set a lower "limit" or "context", or narrow with "in" or "only".',
    }),
  });
  expect((await search({ limit: 5_000, context: 1 })).status).toBe(400);
  expect((await search({ context: 6_000 })).status).toBe(400);
  const { status, body } = await search({ limit: 10_000 });
  expect([status, JSON.parse(body).shown]).toEqual([200, 10_000]);
});
