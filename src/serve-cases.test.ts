import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getParseErrorMessage } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { createMcpServer } from "./application/mcp-server";
import type { McpToolName } from "./application/mcp-tool-allowlist";
import * as handlers from "./application/tool-handlers";

const CRATE = join(import.meta.dir, "../rust/crates/codemap_serve");
const TOOLS = join(CRATE, "src/tools/tools.json");
const RESOURCES = join(CRATE, "tests/resources.json");
const ARGUMENTS = join(CRATE, "tests/arguments.json");

const SCHEMAS = {
  query: handlers.queryArgsSchema,
  query_batch: handlers.queryBatchArgsSchema,
  query_recipe: handlers.queryRecipeArgsSchema,
  gate: handlers.gateArgsSchema,
  context: handlers.contextArgsSchema,
  save_baseline: handlers.saveBaselineArgsSchema,
  list_baselines: handlers.listBaselinesArgsSchema,
  drop_baseline: handlers.dropBaselineArgsSchema,
  ingest_coverage: handlers.ingestCoverageArgsSchema,
  show: handlers.showArgsSchema,
  impact: handlers.impactArgsSchema,
  changes: handlers.changesArgsSchema,
  affected: handlers.affectedArgsSchema,
  trace: handlers.traceArgsSchema,
  explore: handlers.exploreArgsSchema,
  apply: handlers.applyArgsSchema,
  decision_surface: handlers.decisionSurfaceArgsSchema,
  verify: handlers.verifyArgsSchema,
  search: handlers.searchArgsSchema,
} satisfies Record<McpToolName, unknown>;

interface Case {
  tool: McpToolName;
  args: unknown;
  value?: unknown;
  mcp?: string;
  http?: string;
}

function check({ tool, args }: Case): Case {
  const parsed = SCHEMAS[tool].safeParse(args);
  if (parsed.success) return { tool, args, value: parsed.data };
  const http = parsed.error.issues
    .map(({ path, message }) => `${path.join(".") || "(root)"}: ${message}`)
    .join("; ");
  return { tool, args, mcp: getParseErrorMessage(parsed.error), http };
}

async function ask(...methods: string[]): Promise<unknown[]> {
  const project = mkdtempSync(join(tmpdir(), "codemap-serve-cases-"));
  const server = createMcpServer({ version: "0", root: project, env: {} });
  const [client, side] = InMemoryTransport.createLinkedPair();
  const answers: unknown[] = [];
  client.onmessage = (message: JSONRPCMessage) => {
    if ("result" in message) answers[Number(message.id)] = message.result;
  };
  await server.connect(side);
  for (const [id, method] of methods.entries()) {
    await client.send({ jsonrpc: "2.0", id, method });
  }
  while (answers.filter(Boolean).length < methods.length) await Bun.sleep(1);
  await server.close();
  rmSync(project, { recursive: true, force: true });
  return answers;
}

const [tools, resources, templates] = await ask(
  "tools/list",
  "resources/list",
  "resources/templates/list",
);

interface Tool {
  name: string;
  description: string;
  inputSchema: { properties: Record<string, object> };
}

const TEXT = { type: "string", minLength: 1 };
const ONLY_IN_RUST: Record<string, Record<string, object>> = {
  affected: {
    packages: { type: "array", items: { type: "string" } },
    with_types: { type: "boolean" },
  },
  ingest_coverage: { strip_prefix: TEXT },
};

const rustTools = (JSON.parse(readFileSync(TOOLS, "utf8")) as { tools: Tool[] })
  .tools;

function withTextsOfRust(tool: Tool): Tool {
  const rust = rustTools.find(({ name }) => name === tool.name)!;
  const known: Record<string, object> = {
    ...tool.inputSchema.properties,
    ...ONLY_IN_RUST[tool.name],
    root: TEXT,
  };
  const texts = rust.inputSchema.properties as Record<
    string,
    { description?: string }
  >;
  const names = new Set([...Object.keys(texts), ...Object.keys(known)]);
  const properties = Object.fromEntries(
    [...names]
      .filter((name) => name in known)
      .map((name) => [
        name,
        {
          description: texts[name]?.description,
          ...withoutDescription(known[name]!),
        },
      ]),
  );
  return {
    ...tool,
    description: rust.description,
    inputSchema: { ...tool.inputSchema, properties },
  };
}

function withoutDescription(schema: { description?: string }): object {
  const { description: _, ...rest } = schema;
  return rest;
}

const isRecipe = ({ uri }: { uri: string }) =>
  uri.startsWith("codemap://recipes/");
const RESULT = [
  [TOOLS, { tools: (tools as { tools: Tool[] }).tools.map(withTextsOfRust) }],
  [
    RESOURCES,
    {
      resources: (
        resources as { resources: { uri: string }[] }
      ).resources.filter((resource) => !isRecipe(resource)),
      ...(templates as object),
    },
  ],
  [
    ARGUMENTS,
    (JSON.parse(readFileSync(ARGUMENTS, "utf8")) as Case[]).map(check),
  ],
] as const;

test.each(RESULT)("the Rust version needs the same %s", (file, now) => {
  if (process.env["UPDATE_CASES"]) {
    writeFileSync(file, `${JSON.stringify(now, null, 2)}\n`);
  }
  const withOrderOfKeys = JSON.stringify(
    JSON.parse(readFileSync(file, "utf8")),
  );
  expect(withOrderOfKeys).toEqual(JSON.stringify(now));
});
