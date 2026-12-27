import { describe, expect, it } from "bun:test";

import { parseShowSnippetRest } from "./show-snippet-args";

describe("parseShowSnippetRest", () => {
  it("errors when --query has no value", () => {
    const r = parseShowSnippetRest(["show", "--query"], {
      verb: "show",
      allowPrintSql: true,
    });
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--query");
  });

  it.each(["show", "snippet"] as const)(
    "%s says what replaced --with-fts",
    (verb) => {
      expect(
        parseShowSnippetRest([verb, "--query", "foo", "--with-fts"], {
          verb,
          allowPrintSql: true,
        }),
      ).toEqual({
        kind: "error",
        message: `codemap ${verb}: "--with-fts" was removed: use \`codemap search <text>\`, or the tool \`search\` over MCP and HTTP. Run \`codemap ${verb} --help\` for usage.`,
      });
    },
  );

  it("delegates kind/in + query conflict to shared validation", () => {
    const r = parseShowSnippetRest(
      ["show", "--query", "name:foo", "--kind", "function"],
      { verb: "show", allowPrintSql: true },
    );
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain(
        "--kind / --in apply to exact-name mode only",
      );
    }
  });
});
