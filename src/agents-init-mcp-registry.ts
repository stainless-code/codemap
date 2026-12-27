import { join } from "node:path";

import type { AgentsInitTarget } from "./agents-init-targets";

export type AgentsInitMcpTarget =
  | "cursor"
  | "claude-code"
  | "vscode"
  | "continue"
  | "cline"
  | "gemini"
  | "windsurf";

export type McpConfigScope = "project" | "user-global";

export type McpConfigFormat = "mcpServers" | "vscode-servers";

export interface AgentsInitMcpTargetDef {
  readonly id: AgentsInitMcpTarget;
  readonly displayName: string;
  readonly scope: McpConfigScope;
  readonly format: McpConfigFormat;
  readonly label: string;
  readonly pathSegments: readonly string[];
  readonly docsUrl: string;
  readonly defaultOnMcp: boolean;
  readonly workspaceRootArg?: boolean | undefined;
  readonly integrationTarget?: AgentsInitTarget | undefined;
  readonly postWriteNote?: string | undefined;
}

export const AGENTS_INIT_MCP_REGISTRY: readonly AgentsInitMcpTargetDef[] =
  Object.freeze([
    {
      id: "cursor",
      displayName: "Cursor",
      scope: "project",
      format: "mcpServers",
      label: ".cursor/mcp.json",
      pathSegments: [".cursor", "mcp.json"],
      docsUrl: "https://docs.cursor.com/context/model-context-protocol",
      defaultOnMcp: true,
      workspaceRootArg: true,
      integrationTarget: "cursor",
    },
    {
      id: "claude-code",
      displayName: "Claude Code",
      scope: "project",
      format: "mcpServers",
      label: ".mcp.json (Claude Code)",
      pathSegments: [".mcp.json"],
      docsUrl: "https://code.claude.com/docs/en/mcp",
      defaultOnMcp: true,
      integrationTarget: "claude-md",
    },
    {
      id: "vscode",
      displayName: "VS Code / Copilot",
      scope: "project",
      format: "vscode-servers",
      label: ".vscode/mcp.json (VS Code / Copilot)",
      pathSegments: [".vscode", "mcp.json"],
      docsUrl:
        "https://code.visualstudio.com/docs/copilot/reference/mcp-configuration",
      defaultOnMcp: true,
      workspaceRootArg: true,
      integrationTarget: "copilot",
    },
    {
      id: "continue",
      displayName: "Continue",
      scope: "project",
      format: "mcpServers",
      label: ".continue/mcpServers/codemap-mcp.json",
      pathSegments: [".continue", "mcpServers", "codemap-mcp.json"],
      docsUrl: "https://docs.continue.dev/customize/deep-dives/mcp",
      defaultOnMcp: true,
      integrationTarget: "continue",
    },
    {
      id: "cline",
      displayName: "Cline",
      scope: "project",
      format: "mcpServers",
      label: ".cline/mcp.json (Cline)",
      pathSegments: [".cline", "mcp.json"],
      docsUrl: "https://docs.cline.bot/cli/cli-reference",
      defaultOnMcp: true,
      integrationTarget: "cline",
    },
    {
      id: "gemini",
      displayName: "Gemini CLI",
      scope: "project",
      format: "mcpServers",
      label: ".gemini/settings.json (Gemini CLI)",
      pathSegments: [".gemini", "settings.json"],
      docsUrl:
        "https://github.com/google-gemini/gemini-cli/blob/HEAD/docs/tools/mcp-server.md",
      defaultOnMcp: true,
      integrationTarget: "gemini-md",
    },
    {
      id: "windsurf",
      displayName: "Windsurf (Cascade)",
      scope: "user-global",
      format: "mcpServers",
      label: "~/.codeium/windsurf/mcp_config.json (Windsurf Cascade)",
      pathSegments: [".codeium", "windsurf", "mcp_config.json"],
      docsUrl: "https://docs.windsurf.com/windsurf/cascade/mcp",
      defaultOnMcp: false,
      integrationTarget: "windsurf",
      postWriteNote:
        "Windsurf MCP is user-global per official docs; restart Cascade after changes.",
    },
  ]);

const REGISTRY_BY_ID = new Map(
  AGENTS_INIT_MCP_REGISTRY.map((def) => [def.id, def]),
);

export const DEFAULT_AGENTS_INIT_MCP_TARGETS: readonly AgentsInitMcpTarget[] =
  Object.freeze(
    AGENTS_INIT_MCP_REGISTRY.filter((def) => def.defaultOnMcp).map(
      (def) => def.id,
    ),
  );

export function getAgentsInitMcpTargetDef(
  id: AgentsInitMcpTarget,
): AgentsInitMcpTargetDef {
  const def = REGISTRY_BY_ID.get(id);
  if (def === undefined) {
    throw new Error(`Codemap: unknown MCP target id ${JSON.stringify(id)}`);
  }
  return def;
}

export function resolveMcpConfigPath(
  def: AgentsInitMcpTargetDef,
  roots: { projectRoot: string; homeDir: string },
): string {
  const base = def.scope === "user-global" ? roots.homeDir : roots.projectRoot;
  return join(base, ...def.pathSegments);
}

export function resolveAgentsInitMcpTargets(
  agentsTargets?: AgentsInitTarget[] | undefined,
): AgentsInitMcpTarget[] {
  if (agentsTargets === undefined) {
    return [...DEFAULT_AGENTS_INIT_MCP_TARGETS];
  }
  return AGENTS_INIT_MCP_REGISTRY.filter(
    ({ integrationTarget }) =>
      integrationTarget !== undefined &&
      agentsTargets.includes(integrationTarget),
  ).map(({ id }) => id);
}

export const ALL_AGENTS_INIT_MCP_TARGETS: readonly AgentsInitMcpTarget[] =
  Object.freeze(AGENTS_INIT_MCP_REGISTRY.map((def) => def.id));
