export const LANG_MAP: Record<string, string> = {
  ".ts": "ts",
  ".tsx": "tsx",
  ".mts": "mts",
  ".cts": "cts",
  ".js": "js",
  ".jsx": "jsx",
  ".mjs": "mjs",
  ".cjs": "cjs",
  ".css": "css",
  ".md": "md",
  ".mdx": "mdx",
  ".mdc": "mdc",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".txt": "txt",
  ".json": "json",
  ".sh": "sh",
};

/**
 * Default minimum repeated run for clone detection, in normalised tokens
 * (~10–20 source lines of TS/JS). Config: `clones.minTokens`.
 */
export const DEFAULT_MIN_CLONE_TOKENS = 40;
