import { expect, it } from "bun:test";
import { join } from "node:path";

import { renderReports } from "../application/pr-comment-engine";
import { runServerCall } from "../application/server-call";
import { handleGate } from "../application/tool-handlers";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { writeProjectFiles } from "../test-helpers/git-repo";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { bootstrapCodemap } from "./bootstrap-codemap";

installCodemapTestTeardown();

const makeDir = tempDirs();
const FILES = "SELECT path FROM files WHERE path = 'a.ts'";
const fine = { name: "fine", sql: FILES, level: "error", max: 9 };
const over = { name: "over", sql: FILES, level: "warning" };
const broken = {
  name: "bad",
  sql: "SELECT nope FROM files",
  level: "note",
  message: "Too many.",
};
const REASON =
  "sql: no such column: nope. Use `codemap schema` to list columns.";
const SENTENCE = `Gate "bad" can't run: ${REASON}`;

function project(...gates: object[]) {
  const root = makeDir("codemap-gate-broken-");
  writeProjectFiles(root, {
    "a.ts": "export const a = 1;\n",
    ".codemap/config.json": JSON.stringify({ gates }),
  });
  return root;
}

function gate(root: string, ...args: string[]) {
  const cli = join(import.meta.dir, "..", "index.ts");
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, cli, "--root", root, "gate", ...args],
    { cwd: root },
  );
  return { code: exitCode, out: stdout.toString(), err: stderr.toString() };
}

it("runs the other gates when one can't run", () => {
  const { code, out } = gate(project(fine, broken, over));
  expect(code).toBe(1);
  expect(out).toBe(
    [
      "Gates: fail",
      "pass  fine (error)  1 found, your limit is 9",
      `fail  bad (note)  can't run: ${REASON}`,
      "fail  over (warning)  1 found, your limit is 0",
      "",
    ].join("\n"),
  );
});

it("gives the reason instead of a count over every transport", async () => {
  const root = project(fine, broken, over);
  const { code, out, err } = gate(root, "--json");
  expect(code).toBe(1);
  expect(err).toContain(SENTENCE);
  const answer = JSON.parse(out);
  expect(answer.status).toBe("fail");
  expect(answer.gates).toEqual([
    expect.objectContaining({ name: "fine", status: "pass", count: 1 }),
    { name: "bad", level: "note", status: "fail", error: REASON },
    expect.objectContaining({ name: "over", status: "fail", count: 1 }),
  ]);
  const [overMcp] = await askMcp(root, "gate", {});
  expect(JSON.parse(overMcp!)).toEqual(answer);
  const overHttp = await askHttp(root, "gate", {});
  expect(JSON.parse(overHttp.body)).toEqual(answer);
});

it.each([
  [{ recipe: "gone" }, 'recipe: unknown recipe "gone".'],
  [{ recipe: "find-symbol-references" }, /^params: /],
  [{ sql: "SELECT * FROM coverage" }, /^sql: No coverage data/],
])("names the reason of %p", (query, reason) => {
  const root = project({ name: "bad", level: "error", ...query }, fine);
  const { code, out } = gate(root, "--json");
  const { gates } = JSON.parse(out);
  expect(code).toBe(1);
  expect(gates[0].error).toMatch(reason);
  expect(gates[1]).toMatchObject({ name: "fine", status: "pass" });
});

it("is never a clean report in SARIF, annotations and the comment", () => {
  const root = project(fine, broken);
  const sarif = gate(root, "--format", "sarif");
  expect(sarif.code).toBe(1);
  expect(sarif.err).toContain(SENTENCE);
  const document = JSON.parse(sarif.out);
  expect(document.runs[0].invocations).toEqual([
    {
      executionSuccessful: false,
      toolExecutionNotifications: [
        { level: "error", message: { text: SENTENCE } },
      ],
    },
  ]);
  expect(gate(root, "--format", "annotations").out).toContain(
    `::error::${SENTENCE}\n`,
  );
  expect(gate(root, "--format", "markdown").out).toContain(
    `### \`bad\`\n\nfail (note): can't run: \`\`${REASON}\`\`\n`,
  );
  expect(renderReports([document])).toEqual({
    markdown: `## codemap findings\n\n- ❌ \`\`${SENTENCE}\`\``,
    is_empty: false,
  });
});

it("ends with the call of a server that was cancelled", async () => {
  const text = { recipe: "find-text", params: { text: "a" }, level: "error" };
  const root = project({ name: "text", ...text }, fine);
  await bootstrapCodemap({ root, configFile: undefined });
  const answer = await runServerCall(AbortSignal.abort(), () => handleGate({}));
  expect(answer).toMatchObject({ ok: false });
});
