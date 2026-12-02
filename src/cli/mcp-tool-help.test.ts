import { describe, expect, it, spyOn } from "bun:test";

import { MCP_TOOL_NAMES } from "../application/mcp-tool-allowlist";
import { printMcpCmdHelp } from "./cmd-mcp";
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
