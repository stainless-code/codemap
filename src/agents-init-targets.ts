export const AGENTS_INIT_TARGET_IDS = [
  "cursor",
  "claude-md",
  "copilot",
  "windsurf",
  "continue",
  "cline",
  "agents-md",
  "gemini-md",
] as const;

export type AgentsInitTarget = (typeof AGENTS_INIT_TARGET_IDS)[number];

export const AGENTS_INIT_SYMLINK_TARGETS: readonly AgentsInitTarget[] = [
  "cursor",
  "windsurf",
  "continue",
  "cline",
];

export function targetsNeedLinkMode(targets: AgentsInitTarget[]): boolean {
  return targets.some((t) => AGENTS_INIT_SYMLINK_TARGETS.includes(t));
}

const TARGET_BY_AGENT_ID: ReadonlyMap<string, AgentsInitTarget> = new Map<
  string,
  AgentsInitTarget
>([
  ...AGENTS_INIT_TARGET_IDS.map((id) => [id, id] as const),
  ["vscode", "copilot"],
  ["claude-code", "claude-md"],
  ["gemini", "gemini-md"],
]);

export function parseAgentsInitTargets(raw: string[]): AgentsInitTarget[] {
  const targets = new Set<AgentsInitTarget>();
  for (const part of raw.flatMap((value) => value.split(","))) {
    const id = part.trim();
    if (id === "") {
      throw new Error("codemap: --agent requires at least one agent id");
    }
    const target = TARGET_BY_AGENT_ID.get(id);
    if (target === undefined) {
      throw new Error(
        `codemap: unknown agent ${JSON.stringify(id)}. Valid ids: ${[...TARGET_BY_AGENT_ID.keys()].join(", ")}`,
      );
    }
    targets.add(target);
  }
  return [...targets];
}
