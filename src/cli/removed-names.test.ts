import { expect, it, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  logMcpToolAllowlist,
  resolveMcpToolAllowlist,
} from "../application/mcp-tool-allowlist";
import { askHttp } from "../test-helpers/ask-server";
import { tempDirs } from "../test-helpers/temp-dirs";

const CHURN =
  'was removed: set "churn": { "file": "<path>" } in the Codemap config, which reads the same JSON.';
const VALIDATE =
  "was removed: every question updates the index first, and `git status` lists the changed files.";
const AUDIT =
  "was removed: use `changes` for what a change touched, `gate` for limits, and `query` with a saved baseline to compare rows.";
const DIFF = "was removed: use `git apply`.";
const NODE =
  "was removed: use `explore`, which has the source, callers, callees and neighbouring files.";
const SNIPPET =
  "was removed: use `codemap show <name> --source`, or the tool `show` with `source: true`.";
const SEARCH =
  "was removed: use `codemap search <text>`, or the tool `search` over MCP and HTTP.";
const SYMBOLS = "was removed: use `show`, which gives the same rows.";

const makeRoot = tempDirs();

it.each([
  [["ingest-churn", "churn.json"], `codemap: "ingest-churn" ${CHURN}`],
  [["audit", "--base", "main"], `codemap: "audit" ${AUDIT}`],
  [["audit", "--help"], `codemap: "audit" ${AUDIT}`],
  [["validate", "--json"], `codemap: "validate" ${VALIDATE}`],
  [
    ["apply", "--diff-input", "a.patch", "--yes"],
    `codemap apply: "--diff-input" ${DIFF}`,
  ],
  [["node", "foo"], `codemap: "node" ${NODE}`],
  [["snippet", "foo", "--json"], `codemap: "snippet" ${SNIPPET}`],
  [["symbols", "--help"], `codemap: "symbols" ${SYMBOLS}`],
  [["--with-fts"], `codemap: "--with-fts" ${SEARCH}`],
  [
    ["show", "--query", "foo", "--with-fts"],
    `codemap show: "--with-fts" ${SEARCH}`,
  ],
])("`codemap %p` names what to use instead", (args, message) => {
  const root = makeRoot("codemap-removed-names-");
  const run = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../index.ts"), ...args],
    { cwd: root, env: { ...process.env, CODEMAP_ROOT: root } },
  );
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toStartWith(message);
  expect(run.stdout.toString()).toBe("");
  expect(existsSync(join(root, ".codemap", "index.db"))).toBe(false);
});

it.each([
  ["ingest_churn", CHURN],
  ["audit", AUDIT],
  ["validate", VALIDATE],
  ["apply_diff_input", DIFF],
  ["apply_rows", "was removed: use `apply` with the argument `rows`."],
  ["node", NODE],
  ["snippet", SNIPPET],
])("the server names what to use instead of the tool %s", async (tool, why) => {
  const { status, body } = await askHttp(
    makeRoot("codemap-removed-tools-"),
    tool,
    {},
  );
  expect(status).toBe(404);
  expect(JSON.parse(body).error).toStartWith(`codemap serve: "${tool}" ${why}`);

  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    logMcpToolAllowlist(
      resolveMcpToolAllowlist({ CODEMAP_MCP_TOOLS: tool }),
      [],
    );
    expect(log.mock.calls[0]).toEqual([
      `codemap mcp: ignoring CODEMAP_MCP_TOOLS entry: "${tool}" ${why}`,
    ]);
  } finally {
    log.mockRestore();
  }
});

it("the server names what to use instead of the resource symbols", async () => {
  const uri = encodeURIComponent("codemap://symbols/foo?in=src/a");
  const { status, body } = await askHttp(
    makeRoot("codemap-removed-resource-"),
    `../resources/${uri}`,
  );
  expect(status).toBe(404);
  expect(JSON.parse(body).error).toStartWith(
    `codemap serve: "symbols" ${SYMBOLS}`,
  );
});
