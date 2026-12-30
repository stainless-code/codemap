pub const SHARED_SKILLS: &str = ".agents/skills";

/// A coding agent, and where it looks for skills and servers.
#[derive(Debug)]
pub struct Tool {
    pub id: &'static str,
    pub name: &'static str,
    /// Its folder for skills
    pub skills: &'static str,
    /// One of these is there where the tool is set up.
    pub(crate) detect: &'static [&'static str],
    /// A file that gets a line, because the tool knows no skills
    pub pointer: Option<&'static str>,
    pub mcp: Option<McpFile>,
}

#[derive(Debug)]
pub struct McpFile {
    pub path: &'static str,
    pub format: Format,
    pub(crate) has_type: bool,
    pub(crate) passes_root: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Json,
    /// Is shown, not written
    Toml,
}

const fn json(path: &'static str) -> McpFile {
    McpFile { path, format: Format::Json, has_type: true, passes_root: false }
}

pub const TOOLS: [Tool; 6] = [
    Tool {
        id: "claude-code",
        name: "Claude Code",
        skills: ".claude/skills",
        detect: &[".claude", "CLAUDE.md"],
        pointer: None,
        mcp: Some(json(".mcp.json")),
    },
    Tool {
        id: "cursor",
        name: "Cursor",
        skills: SHARED_SKILLS,
        detect: &[".cursor"],
        pointer: None,
        mcp: Some(McpFile { passes_root: true, ..json(".cursor/mcp.json") }),
    },
    Tool {
        id: "copilot",
        name: "GitHub Copilot",
        skills: SHARED_SKILLS,
        detect: &[".github/copilot-instructions.md"],
        pointer: None,
        mcp: Some(json(".mcp.json")),
    },
    Tool {
        id: "gemini",
        name: "Gemini CLI",
        skills: SHARED_SKILLS,
        detect: &[".gemini", "GEMINI.md"],
        pointer: None,
        mcp: Some(McpFile { has_type: false, ..json(".gemini/settings.json") }),
    },
    Tool {
        id: "codex",
        name: "Codex",
        skills: SHARED_SKILLS,
        detect: &[".codex"],
        pointer: None,
        mcp: Some(McpFile {
            path: ".codex/config.toml",
            format: Format::Toml,
            has_type: false,
            passes_root: false,
        }),
    },
    Tool {
        id: "agents-md",
        name: "AGENTS.md",
        skills: SHARED_SKILLS,
        detect: &[],
        pointer: Some("AGENTS.md"),
        mcp: None,
    },
];
