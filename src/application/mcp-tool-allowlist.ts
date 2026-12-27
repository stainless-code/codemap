import { removedMessage } from "../renames";
import { CHANGE_FACTS } from "./change-facts-name";

export const MCP_TOOL_NAMES = [
  "query",
  "query_batch",
  "query_recipe",
  "audit",
  "gate",
  "context",
  "save_baseline",
  "list_baselines",
  "drop_baseline",
  "show",
  "snippet",
  "impact",
  "affected",
  CHANGE_FACTS,
  "trace",
  "explore",
  "node",
  "apply",
  "apply_rows",
  "ingest_coverage",
  "decision_surface",
  "verify",
  "search",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

const KNOWN = new Set<string>(MCP_TOOL_NAMES);

export interface McpToolAllowlistResult {
  allowlist: Set<McpToolName> | null;
  unknown: string[];
}

export function resolveMcpToolAllowlist(
  env: NodeJS.ProcessEnv = process.env,
): McpToolAllowlistResult {
  const raw = env.CODEMAP_MCP_TOOLS?.trim();
  if (raw === undefined || raw === "") {
    return { allowlist: null, unknown: [] };
  }
  const allowlist = new Set<McpToolName>();
  const unknown: string[] = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (name === "") continue;
    if (KNOWN.has(name)) {
      allowlist.add(name as McpToolName);
    } else {
      unknown.push(name);
    }
  }
  return { allowlist, unknown };
}

export function isMcpToolEnabled(
  name: McpToolName,
  allowlist: Set<McpToolName> | null,
): boolean {
  if (allowlist === null) return true;
  return allowlist.has(name);
}

export function logMcpToolAllowlist(
  resolved: McpToolAllowlistResult,
  registered: readonly string[],
): void {
  for (const name of resolved.unknown) {
    // eslint-disable-next-line no-console -- intentional MCP bootstrap log on stderr
    console.error(
      `codemap mcp: ignoring CODEMAP_MCP_TOOLS entry: ${removedMessage(name) ?? `unknown tool "${name}".`}`,
    );
  }
  if (resolved.allowlist !== null) {
    // eslint-disable-next-line no-console -- intentional MCP bootstrap log on stderr
    console.error(
      `codemap mcp: CODEMAP_MCP_TOOLS active — registered: ${registered.join(", ")}`,
    );
  }
}
