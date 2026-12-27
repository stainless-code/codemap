export const SHARED_SKILLS = ".agents/skills";

export interface AgentTool {
  id: string;
  name: string;
  skills: string;
  detect: readonly string[];
  pointer?: string;
  mcp?: {
    file: string;
    format: "json" | "toml";
    type?: "stdio";
    passRoot?: true;
  };
}

export const AGENT_TOOLS: readonly AgentTool[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    skills: ".claude/skills",
    detect: [".claude", "CLAUDE.md"],
    mcp: { file: ".mcp.json", format: "json", type: "stdio" },
  },
  {
    id: "cursor",
    name: "Cursor",
    skills: SHARED_SKILLS,
    detect: [".cursor"],
    mcp: {
      file: ".cursor/mcp.json",
      format: "json",
      type: "stdio",
      passRoot: true,
    },
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    skills: SHARED_SKILLS,
    detect: [".github/copilot-instructions.md"],
    mcp: { file: ".mcp.json", format: "json", type: "stdio" },
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    skills: SHARED_SKILLS,
    detect: [".gemini", "GEMINI.md"],
    mcp: { file: ".gemini/settings.json", format: "json" },
  },
  {
    id: "codex",
    name: "Codex",
    skills: SHARED_SKILLS,
    detect: [".codex"],
    mcp: { file: ".codex/config.toml", format: "toml" },
  },
  {
    id: "agents-md",
    name: "AGENTS.md",
    skills: SHARED_SKILLS,
    detect: [],
    pointer: "AGENTS.md",
  },
];
