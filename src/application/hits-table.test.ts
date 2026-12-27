import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { createCodemap } from "../api";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { writeTextProject } from "../test-helpers/text-project";

installCodemapTestTeardown();

const makeDir = tempDirs();
const GAPS =
  "Functions are unknown in .vue files. Not searched: 1 binary file.";
const PLACES =
  "SELECT file_path, line_start, symbol_name FROM hits WHERE section = 'code' ORDER BY file_path, line_start";
const IN_CODE = [
  { file_path: "src/App.vue", line_start: 1, symbol_name: null },
  { file_path: "src/a.ts", line_start: 4, symbol_name: "save" },
  { file_path: "src/a.ts", line_start: 7, symbol_name: null },
  { file_path: "src/data/store.ts", line_start: 3, symbol_name: "read" },
];

const root = makeDir("codemap-hits-");
writeTextProject(root);

function parse(text: string) {
  const answer = JSON.parse(text);
  delete answer.index_freshness;
  delete answer.created_at;
  return answer;
}

async function askBoth(tool: string, args: object) {
  const [answer = "", ...notes] = await askMcp(root, tool, args);
  const http = await askHttp(root, tool, args);
  expect(parse(http.body)).toEqual(parse(answer));
  return { answer: parse(answer), notes: notes.join("\n"), http };
}

describe("over MCP and HTTP", () => {
  it("texts gives the SQL the table hits, with what wasn't searched", async () => {
    const { answer, notes, http } = await askBoth("query", {
      sql: PLACES,
      texts: ["localStorage"],
    });
    expect(answer).toEqual(IN_CODE);
    expect(notes).toContain(GAPS);
    expect(http.warning).toContain(GAPS);
  });

  it("the options are those of search", async () => {
    const { answer } = await askBoth("query", {
      sql: PLACES,
      texts: ["LOCALstorage\\.(x|get)"],
      regex: true,
      ignore_case: true,
      in: "src/data",
    });
    expect(answer).toEqual([IN_CODE[3]]);
    const words = { sql: PLACES, texts: ["localStorag"], whole_word: true };
    expect((await askBoth("query", words)).answer).toEqual([]);
  });

  it.each([
    [{ sql: PLACES }, "Add `--text <text>`"],
    [{ sql: "SELECT 1", texts: ["x"] }, "this SQL doesn't read it"],
    [{ sql: PLACES, regex: true }, "are for `texts`"],
  ])("%j is refused", async (args, message) => {
    const { answer, http } = await askBoth("query", args);
    expect(answer.error).toContain(message);
    expect(http.status).toBe(400);
  });

  it("a recipe takes the text as a parameter", async () => {
    const recipe = {
      recipe: "find-text",
      params: { text: "localStorage", outside: "src/data", code_only: true },
    };
    const { answer, notes } = await askBoth("query_recipe", recipe);
    expect(
      answer.map((row: { file_path: string; line_start: number }) => [
        row.file_path,
        row.line_start,
      ]),
    ).toEqual([
      ["src/App.vue", 1],
      ["src/a.ts", 4],
      ["src/a.ts", 7],
    ]);
    expect(notes).toContain(GAPS);

    const surface = (await askBoth("decision_surface", recipe)).answer;
    expect(surface.row_count).toBe(3);
    const cite = [surface.rows[0].signal_id];
    const verified = await askBoth("verify", { surface, cite });
    expect(verified.answer.counts).toMatchObject({ total: 1, valid: 1 });
    const saved = await askBoth("save_baseline", { ...recipe, name: "b" });
    expect(saved.answer.row_count).toBe(3);
  });

  it("the table is gone for the next request", async () => {
    await askMcp(root, "query", { sql: PLACES, texts: ["localStorage"] });
    const [next = ""] = await askMcp(root, "query", { sql: PLACES });
    expect(JSON.parse(next).error).toContain("Add `--text <text>`");
  });
});

it("an index in memory can still be written after a text search", async () => {
  const codemap = await createCodemap({ root, ephemeral: true });
  await codemap.index();
  const ask = async (tool: string, args: object) =>
    parse((await askHttp(root, tool, args)).body);

  const params = { text: "localStorage", outside: "src/data" };
  const recipe = { recipe: "find-text", params, name: "text" };
  expect(await ask("save_baseline", recipe)).toMatchObject({ row_count: 5 });

  const texts = ["localStorage"];
  const failing = { sql: "SELECT nothing FROM hits", texts };
  expect((await ask("query", failing)).error).toContain("nothing");
  const writing = {
    sql: "WITH p AS (SELECT file_path FROM hits) DELETE FROM files WHERE path IN p",
    texts,
  };
  expect((await ask("query", writing)).error).toContain("read-only");
  const plain = { sql: "SELECT path FROM files", name: "plain" };
  expect(await ask("save_baseline", plain)).toMatchObject({ row_count: 5 });
});

it("a function without an entry in the index has its own name and the id of the entry around it", async () => {
  const project = makeDir("codemap-hits-inner-");
  writeFileSync(
    join(project, "a.ts"),
    `export function outer() {
  return function inner() {
    use("HIT");
  };
}
app.get("/", function list() {
  use("HIT");
});
`,
  );
  const codemap = await createCodemap({ root: project });
  await codemap.index();
  const [answer = ""] = await askMcp(project, "query", {
    sql: "SELECT h.line_start, h.symbol_name, s.name FROM hits h LEFT JOIN symbols s ON s.id = h.symbol_id ORDER BY 1",
    texts: ["HIT"],
  });
  expect(JSON.parse(answer)).toEqual([
    { line_start: 3, symbol_name: "inner", name: "outer" },
    { line_start: 7, symbol_name: "list", name: null },
  ]);
  const names = codemap.query("SELECT name FROM symbols ORDER BY name");
  expect(names).toEqual([{ name: "outer" }]);
  const callers = codemap.query(
    "SELECT caller_name, line_start FROM calls WHERE callee_name = 'use' ORDER BY line_start",
  );
  expect(callers).toEqual([
    { caller_name: "outer", line_start: 3 },
    { caller_name: "<module>", line_start: 7 },
  ]);
});
