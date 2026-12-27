import { describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";

import { MCP_TOOL_NAMES } from "../application/mcp-tool-allowlist";
import { printCliUsage } from "./bootstrap";
import { printMcpCmdHelp } from "./cmd-mcp";
import { printQueryCmdHelp } from "./cmd-query";
import { printServeCmdHelp } from "./cmd-serve";

function captureHelp(print: () => void): string {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    print();
    return log.mock.calls.flat().join("\n");
  } finally {
    log.mockRestore();
  }
}

describe("help lists every tool", () => {
  it("codemap mcp --help names each tool once and the right total", () => {
    const help = captureHelp(printMcpCmdHelp);
    const end = help.indexOf("Resources:");
    expect(end).toBeGreaterThan(0);
    const section = help.slice(0, end);
    const listed = [...section.matchAll(/^ {2}([a-z_]+) {2,}\S/gm)].map(
      (m) => m[1]!,
    );
    expect(listed.sort()).toEqual([...MCP_TOOL_NAMES].sort());
    expect(section).toContain(`Tools (${MCP_TOOL_NAMES.length};`);
  });

  it("codemap serve --help names each tool route once", () => {
    const help = captureHelp(printServeCmdHelp);
    const listed = [...help.matchAll(/^ {2}POST \/tool\/(\S+)/gm)].map(
      (m) => m[1]!,
    );
    expect(listed.sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });
});

it("lists --with-clones and query --ci", () => {
  expect(captureHelp(printCliUsage)).toMatch(/^ {2}--with-clones /m);
  expect(captureHelp(printQueryCmdHelp)).toMatch(/^ {2}--ci /m);
});

it("uses no words that only codemap's authors know", async () => {
  const usage = captureHelp(printCliUsage);
  const commands = new Set(
    [...usage.matchAll(/^ {2}codemap ([a-z][a-z-]*)/gm)].map((m) => m[1]!),
  );
  commands.delete("impact");
  commands.delete("version");
  expect(commands.size).toBeGreaterThan(20);
  const helps = await Promise.all(
    [...commands].map(async (command) => {
      const proc = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "../index.ts"),
          command,
          "--help",
        ],
        { stdout: "pipe", stderr: "ignore" },
      );
      return `codemap ${command}\n${await new Response(proc.stdout).text()}`;
    }),
  );
  expect(helps.filter((help) => !help.includes("Usage"))).toEqual([]);
  expect(
    [usage, ...helps].filter((help) =>
      /blast.radius|envelope|substrate/i.test(help),
    ),
  ).toEqual([]);
}, 60_000);
