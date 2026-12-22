import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assembleAgentContent,
  checkConsumerPointers,
  EXPECTED_POINTER_VERSION,
} from "../application/agent-content";
import { parseAgentContentRest } from "./cmd-skill";

describe("parseAgentContentRest", () => {
  it("returns help on --help / -h", () => {
    expect(parseAgentContentRest(["skill", "--help"]).kind).toBe("help");
    expect(parseAgentContentRest(["rule", "-h"]).kind).toBe("help");
  });

  it("runs with no extra arguments", () => {
    expect(parseAgentContentRest(["skill"])).toEqual({
      kind: "run",
      verb: "skill",
    });
    expect(parseAgentContentRest(["rule"])).toEqual({
      kind: "run",
      verb: "rule",
    });
  });

  it("errors on unexpected flags or positionals", () => {
    const skillJson = parseAgentContentRest(["skill", "--json"]);
    expect(skillJson.kind).toBe("error");
    if (skillJson.kind === "error") {
      expect(skillJson.message).toContain("unexpected argument");
    }
    const ruleExtra = parseAgentContentRest(["rule", "extra"]);
    expect(ruleExtra.kind).toBe("error");
    if (ruleExtra.kind === "error") {
      expect(ruleExtra.message).toContain("unexpected argument");
    }
    const secondTopic = parseAgentContentRest(["skill", "overview", "recipes"]);
    expect(secondTopic.kind).toBe("error");
    if (secondTopic.kind === "error") {
      expect(secondTopic.message).toContain('unexpected argument "recipes"');
    }
  });
});

describe("agent content fetch surfaces", () => {
  it("assembles the skill from section files", () => {
    const text = assembleAgentContent("skill");
    expect(text).toContain("name: codemap");
    expect(text.length).toBeGreaterThan(500);
  });

  it("assembles the rule from section files", () => {
    const text = assembleAgentContent("rule");
    expect(text).toContain("alwaysApply: true");
    expect(text.length).toBeGreaterThan(500);
  });

  it("inlines auto-generated recipe catalog into the skill", () => {
    const text = assembleAgentContent("skill");
    expect(text).toContain("Recipe catalog (auto-generated)");
    // A few bundled ids that should always be present.
    expect(text).toContain("| `fan-out` |");
    expect(text).toContain("| `unimported-exports` |");
    // The "see live catalog" fallback line from the placeholder file
    // should NOT appear (renderer takes precedence).
    expect(text).not.toContain("See the live catalog:");
  });

  it("inlines auto-generated schema DDL into the skill", () => {
    const text = assembleAgentContent("skill");
    expect(text).toContain("Schema reference (auto-generated)");
    // A few stable tables — present since v1 of the schema.
    expect(text).toContain("### `symbols`");
    expect(text).toContain("### `imports`");
    expect(text).toContain("### `exports`");
    // Schema renderer fallback prose should not leak through.
    expect(text).not.toContain("See the live DDL:");
  });
});

const cliEntry = join(import.meta.dir, "../index.ts");
const repoRoot = join(import.meta.dir, "../..");

function runCli(...args: string[]): {
  exitCode: number;
  out: string;
  err: string;
} {
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    [process.execPath, cliEntry, ...args],
    { cwd: repoRoot },
  );
  return { exitCode, out: stdout.toString(), err: stderr.toString() };
}

describe("codemap skill CLI", () => {
  it("prints an index well under 2,000 tokens", () => {
    const { exitCode, out } = runCli("skill");
    expect(exitCode).toBe(0);
    expect(Math.ceil(out.length / 4)).toBeLessThan(1000);
    const firstLines = out.split("\n").slice(0, 8).join("\n");
    expect(firstLines).toContain("codemap skill <topic>");
    expect(firstLines).toContain("codemap skill --full");
    expect(out).toContain("`overview`");
    expect(out).toContain("`citations`");
    expect(out).toContain("`query-patterns`");
    expect(out).toContain("`troubleshooting`");
    const topicLines = out
      .split("\n")
      .filter((line) => line.startsWith("- **`"));
    expect(topicLines.length).toBeGreaterThanOrEqual(7);
    for (const line of topicLines) {
      expect(line).toContain("codemap skill ");
      expect(line).toContain("codemap://skill/");
    }
  });

  it("prints one topic only", () => {
    const { exitCode, out } = runCli("skill", "query-patterns");
    expect(exitCode).toBe(0);
    expect(out).toContain("## Query patterns");
    expect(out).toContain("### Basic lookups");
    expect(out).not.toContain("## Troubleshooting");
    expect(out).not.toContain("## Agent-friendly SQL recipes");
    expect(out).not.toContain("## Running queries");
  });

  it("prints the citations topic", () => {
    const { exitCode, out } = runCli("skill", "citations");
    expect(exitCode).toBe(0);
    expect(out).toContain("## Citing findings");
    expect(out).toContain("codemap verify");
    expect(out).toContain("decision_surface");
    expect(out).not.toContain("## Query patterns");
  });

  it("rejects an unknown topic with the valid names", () => {
    const { exitCode, err } = runCli("skill", "not-a-topic");
    expect(exitCode).not.toBe(0);
    expect(err).toContain("unknown topic");
    for (const name of ["overview", "recipes", "query-patterns", "schema"]) {
      expect(err).toContain(name);
    }
  });

  it("--full prints every section of the complete document", () => {
    const { exitCode, out } = runCli("skill", "--full");
    expect(exitCode).toBe(0);
    expect(out.startsWith("---\nname: codemap")).toBe(true);
    for (const marker of [
      "## Running queries",
      "## Query output contract",
      "## Agent-friendly SQL recipes",
      "**Outcome aliases:**",
      "**Suppressions (opt-in):**",
      "**CLI shortcuts:**",
      "**Output flags**",
      "**Audit (`codemap audit`)**",
      "**MCP server (`codemap mcp",
      "**HTTP server (`codemap serve",
      "**Watch mode (`codemap watch",
      "**Tools** — snake_case",
      "**Apply workflow (discover → preview → apply):**",
      "**Homonym renames:**",
      "**Affected tests:**",
      "**Resources** — same URI set",
      "**Launching:**",
      "**Determinism:**",
      "**Example: top files by dependency fan-out**",
      "**JSON array samples (JSON1):**",
      "## Recipe catalog (auto-generated)",
      "## Schema reference (auto-generated)",
      "### `symbols`",
      "## Query patterns",
      "### Basic lookups",
      "### Dependency analysis",
      "### Component analysis",
      "### CSS analysis",
      "### Substrate tables",
      "### Efficient pagination",
      "### Conditional aggregation",
      "### Codebase statistics",
      "## Maintenance",
      "## Citing findings",
      "## Troubleshooting",
    ]) {
      expect(out).toContain(marker);
    }
  });

  it("codemap rule still prints the full rule", () => {
    const { exitCode, out } = runCli("rule");
    expect(exitCode).toBe(0);
    expect(out.startsWith("---\nalwaysApply: true")).toBe(true);
    expect(out).toContain("## How to query");
    expect(out.length).toBeGreaterThan(5000);
  });

  it("--help and skill --help describe topics and --full", () => {
    const rootHelp = runCli("--help");
    expect(rootHelp.exitCode).toBe(0);
    expect(rootHelp.out).toContain("codemap skill");
    expect(rootHelp.out).toContain("--full");
    expect(rootHelp.out).toContain("<topic>");
    const skillHelp = runCli("skill", "--help");
    expect(skillHelp.exitCode).toBe(0);
    expect(skillHelp.out).toContain("codemap skill <topic>");
    expect(skillHelp.out).toContain("codemap skill --full");
    expect(skillHelp.out).toContain("topic index");
  });

  it("the on-disk pointer and MCP instructions point at the topic index", () => {
    const pointer = readFileSync(
      join(repoRoot, "templates/agents/skills/codemap/SKILL.md"),
      "utf8",
    );
    expect(pointer).toContain("topic index");
    expect(pointer).toContain("codemap skill <topic>");
    expect(pointer).toContain("codemap skill --full");
    const mcpInstructions = readFileSync(
      join(repoRoot, "templates/agent-content/mcp-instructions.md"),
      "utf8",
    );
    expect(mcpInstructions).toContain("topic index");
    expect(mcpInstructions).toContain("codemap://skill/full");
  });
});

describe("checkConsumerPointers (staleness detection)", () => {
  function seedSkill(root: string, body: string): void {
    const dir = join(root, ".agents", "skills", "codemap");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), body, "utf8");
  }

  it("returns no entries when .agents/ is empty", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-pointer-"));
    expect(checkConsumerPointers(root)).toEqual([]);
  });

  it("flags a stamped-but-old pointer as stale by version", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-pointer-"));
    seedSkill(root, "# Pointer\n\n<!-- codemap-pointer-version: 0 -->\n");
    const [status] = checkConsumerPointers(root);
    expect(status?.presentVersion).toBe(0);
    expect(status?.looksLegacy).toBe(false);
    expect(status!.presentVersion! < EXPECTED_POINTER_VERSION).toBe(true);
  });

  it("flags a fat unstamped file as legacy", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-pointer-"));
    seedSkill(root, "x\n".repeat(100));
    const [status] = checkConsumerPointers(root);
    expect(status?.presentVersion).toBeNull();
    expect(status?.looksLegacy).toBe(true);
  });

  it("does not flag a short unstamped user-managed file", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-pointer-"));
    seedSkill(root, "# My own skill\n\nNothing to see here.\n");
    const [status] = checkConsumerPointers(root);
    expect(status?.presentVersion).toBeNull();
    expect(status?.looksLegacy).toBe(false);
  });

  it("accepts the current bundled pointer as fresh", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-pointer-"));
    seedSkill(
      root,
      `<!-- codemap-pointer-version: ${EXPECTED_POINTER_VERSION} -->\n`,
    );
    const [status] = checkConsumerPointers(root);
    expect(status?.presentVersion).toBe(EXPECTED_POINTER_VERSION);
  });
});
