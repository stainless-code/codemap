import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import {
  CODEMAP_MCP_PERMISSION_ALLOW,
  applyAgentsInitMcp,
  buildMcpServerEntryForDef,
  detectMcpTarget,
  directoryHasEntries,
  foreignSymlinkOnPath,
  readCodemapMcpEntry,
  removeCodemapMcpEntry,
} from "./agents-init-mcp";
import {
  ALL_AGENTS_INIT_MCP_TARGETS,
  DEFAULT_AGENTS_INIT_MCP_TARGETS,
  getAgentsInitMcpTargetDef,
  resolveAgentsInitMcpTargets,
  resolveMcpConfigPath,
} from "./agents-init-mcp-registry";
import type { AgentsInitMcpTarget } from "./agents-init-mcp-registry";
import {
  AGENTS_INIT_TARGET_IDS,
  targetsNeedLinkMode,
} from "./agents-init-targets";
import type { AgentsInitTarget } from "./agents-init-targets";
import { resolveAgentsTemplateDir } from "./agents-template-path";
import {
  DEFAULT_GIT_HOOKS,
  installGitHooks,
  stripHookBlock,
  uninstallGitHooks,
} from "./application/git-hooks";
import { ensureStateGitignore, resolveStateDir } from "./application/state-dir";
import { resolveCodemapCliInvocation } from "./codemap-invocation";
import type { ResolvedCodemapInvocation } from "./codemap-invocation";

export { resolveAgentsTemplateDir } from "./agents-template-path";

/**
 * Every regular file path under `dir` relative to `dir` (POSIX-style `/`).
 * Used for template paths (`--force` removal), template writes, and copy-mode IDE sync.
 */
export function listRegularFilesRecursive(
  dir: string,
  relPrefix = "",
): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) {
    return out;
  }
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const name = ent.name;
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const full = join(dir, name);
    if (ent.isDirectory()) {
      out.push(...listRegularFilesRecursive(full, rel));
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Split a `/`-relative path into segments, rejecting `..` / `.` so callers
 * can't `join(destRoot, ...)` into a path that escapes `destRoot`. Defence
 * in depth — today's callers source `rel` from `listRegularFilesRecursive`
 * (package-controlled, never produces `..`); throwing surfaces future
 * regressions loudly instead of silently writing outside the dest.
 */
export function relPathToAbsSegments(rel: string): string[] {
  const segments = rel.split("/").filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === ".." || seg === ".") {
      throw new Error(
        `relPathToAbsSegments: refusing path with "${seg}" segment: ${JSON.stringify(rel)}`,
      );
    }
  }
  return segments;
}

function removeManagedFileIfExists(abs: string, label: string): void {
  if (!existsSync(abs)) {
    return;
  }
  const st = statSync(abs);
  if (st.isDirectory()) {
    throw new Error(
      `Codemap: ${label} is a directory — remove it manually; init only replaces codemap-managed files.`,
    );
  }
  rmSync(abs, { force: true });
}

function removeBundledPathsIfExist(destBase: string, relPaths: string[]): void {
  for (const rel of relPaths) {
    const abs = join(destBase, ...relPathToAbsSegments(rel));
    removeManagedFileIfExists(abs, abs);
  }
}

function isSymlinkTo(destFile: string, srcFile: string): boolean {
  try {
    if (!lstatSync(destFile).isSymbolicLink()) {
      return false;
    }
    return readlinkSync(destFile) === relative(dirname(destFile), srcFile);
  } catch {
    return false;
  }
}

function filesContentEqual(a: string, b: string): boolean {
  return readFileSync(a).equals(readFileSync(b));
}

/** HTML comment — marks files init wrote or mirrors from bundled templates; `--force` overwrites only when present. */
export const CODMAP_INIT_MANAGED = "<!-- codemap-init:managed -->";

function fileHasCodemapInitMarker(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  try {
    return readFileSync(path, "utf-8").includes(CODMAP_INIT_MANAGED);
  } catch {
    return false;
  }
}

/** One-time upgrade for copy-mode mirrors written before {@link CODMAP_INIT_MANAGED} shipped. */
function looksLikeLegacyCodemapMirror(content: string): boolean {
  const t = content.trim();
  if (t.length < 80) {
    return false;
  }
  return (
    t.includes("codemap query") &&
    (t.includes("codemap-pointer-version") ||
      t.includes("codemap://rule") ||
      t.includes("stainless-code/codemap"))
  );
}

function mirrorMayForceOverwrite(path: string): boolean {
  if (fileHasCodemapInitMarker(path)) {
    return true;
  }
  try {
    return looksLikeLegacyCodemapMirror(readFileSync(path, "utf-8"));
  } catch {
    return false;
  }
}

function refuseOverwriteNonManagedMirror(path: string): void {
  throw new Error(
    `Codemap: ${path} exists but is not codemap-managed (missing ${CODMAP_INIT_MANAGED}) — remove or edit manually; init will not overwrite.`,
  );
}

/** Bundled template paths under `rules/` and `skills/` (IDE mirrors sync these only). */
export function resolveBundledAgentMirrorPaths(templateRoot?: string): {
  ruleFiles: string[];
  skillFiles: string[];
} {
  const root = templateRoot ?? resolveAgentsTemplateDir();
  return {
    ruleFiles: listRegularFilesRecursive(join(root, "rules")),
    skillFiles: listRegularFilesRecursive(join(root, "skills")),
  };
}

/** Copy listed paths; never deletes paths outside `relPaths`. */
function copyFilesGranular(
  srcRoot: string,
  destRoot: string,
  relPaths: string[],
  force: boolean,
  renameFn?: ((rel: string) => string) | undefined,
  guardRoot?: string,
): void {
  for (const rel of relPaths) {
    const destRel = renameFn ? renameFn(rel) : rel;
    const from = join(srcRoot, ...relPathToAbsSegments(rel));
    const to = join(destRoot, ...relPathToAbsSegments(destRel));
    if (
      guardRoot !== undefined &&
      foreignSymlinkOnPath(guardRoot, to, true) !== null
    ) {
      console.log(`  Kept ${to} — symlink on the path; skipping`);
      continue;
    }
    if (existsSync(to)) {
      if (!force && filesContentEqual(from, to)) {
        continue;
      }
      if (!force) {
        throw new Error(
          `Codemap: ${to} already exists — use --force to replace codemap-managed mirror files only.`,
        );
      }
      if (!mirrorMayForceOverwrite(to)) {
        refuseOverwriteNonManagedMirror(to);
      }
      removeManagedFileIfExists(to, to);
    }
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

/** Symlink listed paths; never deletes paths outside `relPaths`. */
function symlinkFilesGranular(
  srcRoot: string,
  destRoot: string,
  relPaths: string[],
  labelForErrors: string,
  force: boolean,
  renameFn?: ((rel: string) => string) | undefined,
  guardRoot?: string,
): void {
  if (
    guardRoot !== undefined &&
    existsSync(destRoot) &&
    statSync(destRoot).isDirectory() &&
    foreignSymlinkOnPath(guardRoot, destRoot, true) !== null
  ) {
    console.log(`  Kept ${destRoot} — symlink on the path; skipping`);
    return;
  }
  mkdirSync(destRoot, { recursive: true });
  for (const rel of relPaths) {
    const destRel = renameFn ? renameFn(rel) : rel;
    const srcFile = join(srcRoot, ...relPathToAbsSegments(rel));
    const destFile = join(destRoot, ...relPathToAbsSegments(destRel));
    if (
      guardRoot !== undefined &&
      foreignSymlinkOnPath(guardRoot, destFile, true) !== null
    ) {
      console.log(`  Kept ${destFile} — symlink on the path; skipping`);
      continue;
    }
    if (existsSync(destFile)) {
      if (!force && isSymlinkTo(destFile, srcFile)) {
        continue;
      }
      if (!force) {
        throw new Error(
          `Codemap: ${destFile} already exists — use --force to replace codemap-managed mirror files only.`,
        );
      }
      if (!mirrorMayForceOverwrite(destFile)) {
        refuseOverwriteNonManagedMirror(destFile);
      }
      removeManagedFileIfExists(destFile, destFile);
    }
    mkdirSync(dirname(destFile), { recursive: true });
    const target = relative(dirname(destFile), srcFile);
    try {
      symlinkSync(target, destFile, "file");
    } catch (err) {
      throw new Error(
        `Codemap: symlink failed for ${labelForErrors} (${destFile}): ${String(err)}. Try copy mode or check permissions on Windows.`,
        { cause: err },
      );
    }
  }
}

export type { AgentsInitTarget } from "./agents-init-targets";
export {
  AGENTS_INIT_SYMLINK_TARGETS,
  targetsNeedLinkMode,
} from "./agents-init-targets";

/** Per-file symlinks vs full file copies into IDE paths. */
export type AgentsInitLinkMode = "symlink" | "copy";

const POINTER_BODY = `This project uses [Codemap](https://github.com/stainless-code/codemap) — a structural SQLite index for AI agents.

- **Skill:** \`.agents/skills/codemap/SKILL.md\`
- **CLI:** \`codemap\` to index, \`codemap query "SELECT …"\` for SQL
- **Rules:** \`.agents/rules/\`

`;

const CLAUDE_MD_TEMPLATE = `# Codemap\n\n${POINTER_BODY}`;

const AGENTS_MD_TEMPLATE = `# Agent instructions (Codemap)

${POINTER_BODY}
Also referenced by **Zed**, **JetBrains AI**-style tools, **Aider**, and other agents that read \`AGENTS.md\` at the repo root.

`;

const GEMINI_MD_TEMPLATE = `# Codemap (Gemini)

${POINTER_BODY}
Use this file if your **Gemini** CLI or IDE loads \`GEMINI.md\` at the repo root.

`;

const COPILOT_TEMPLATE = `# Codemap — GitHub Copilot custom instructions

${POINTER_BODY}
See [GitHub Docs: custom instructions for Copilot](https://docs.github.com/copilot/customizing-copilot/adding-custom-instructions-for-github-copilot).

`;

/** HTML comments — invisible in most Markdown renderers; used to upsert without duplicating on re-run. */
export const CODMAP_POINTER_BEGIN = "<!-- codemap-pointer:begin -->";
export const CODMAP_POINTER_END = "<!-- codemap-pointer:end -->";

function wrapCodemapPointerBlock(inner: string): string {
  return `${CODMAP_POINTER_BEGIN}\n${inner.trim()}\n${CODMAP_POINTER_END}\n`;
}

function escapeRegexChars(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function codemapPointerBlockRegex(flags = "m"): RegExp {
  return new RegExp(
    `${escapeRegexChars(CODMAP_POINTER_BEGIN)}\\s*[\\s\\S]*?${escapeRegexChars(CODMAP_POINTER_END)}`,
    flags,
  );
}

/** Heuristic: file looks like a prior Codemap pointer file before we added markers (upgrade → single managed block). */
function looksLikeLegacyCodemapPointer(content: string): boolean {
  const t = content.trim();
  if (t.length < 80) {
    return false;
  }
  return (
    t.includes("stainless-code/codemap") &&
    t.includes(".agents/skills/codemap") &&
    t.includes("codemap query")
  );
}

/**
 * Create or merge a Codemap pointer file. Idempotent: managed section is between
 * {@link CODMAP_POINTER_BEGIN} / {@link CODMAP_POINTER_END}; re-runs replace that section only.
 * - **No file:** write managed block.
 * - **Existing + markers:** replace inner section (updates stale template text).
 * - **Existing, no markers, legacy Codemap content:** replace whole file with managed block.
 * - **Existing, other content:** append managed block once.
 * - **`force`:** refresh the managed section only (never drops non-pointer content).
 */
export function upsertCodemapPointerFile(
  path: string,
  innerTemplate: string,
  label: string,
  force: boolean,
  projectRoot?: string,
): void {
  const boundary = projectRoot ?? dirname(path);
  if (foreignSymlinkOnPath(boundary, path) !== null) {
    console.log(`  Kept ${label} — symlink on the path; skipping`);
    return;
  }
  const wrapped = wrapCodemapPointerBlock(innerTemplate);

  if (!existsSync(path)) {
    writeFileSync(path, wrapped, "utf-8");
    console.log(`  Wrote ${label} with Codemap pointers`);
    return;
  }

  const content = readFileSync(path, "utf-8");

  const matches = [...content.matchAll(codemapPointerBlockRegex("gm"))];
  if (matches.length > 0) {
    let next = "";
    let cursor = 0;
    matches.forEach((m, idx) => {
      next += content.slice(cursor, m.index);
      if (idx === 0) next += wrapped.slice(0, -1);
      cursor = m.index + m[0].length;
    });
    next += content.slice(cursor);
    if (next === content) {
      console.log(`  Codemap section in ${label} already up to date`);
      return;
    }
    writeFileSync(path, next, "utf-8");
    console.log(
      force
        ? `  Refreshed Codemap section in ${label} (--force)`
        : `  Updated Codemap section in ${label}`,
    );
    return;
  }

  if (looksLikeLegacyCodemapPointer(content)) {
    writeFileSync(path, wrapped, "utf-8");
    console.log(`  Migrated ${label} to managed Codemap section`);
    return;
  }

  writeFileSync(path, `${content}\n\n${wrapped}`, "utf-8");
  console.log(`  Appended Codemap section to ${label}`);
}

export const AGENTS_INIT_STATE_NAME = "agents-init-state.json";

export interface AgentsInitState {
  version: 1;
  installed: {
    shared: boolean;
    integrations: string[];
    mcpTargets: string[];
  };
  removed: {
    shared: boolean;
    integrations: string[];
    mcpTargets: string[];
  };
}

function emptyAgentsInitState(): AgentsInitState {
  return {
    version: 1,
    installed: { shared: false, integrations: [], mcpTargets: [] },
    removed: { shared: false, integrations: [], mcpTargets: [] },
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((x): x is string => typeof x === "string")
    : [];
}

function stateDirOf(root: string, cliFlag?: string): string {
  return resolveStateDir({
    root,
    cliFlag,
    env: process.env.CODEMAP_STATE_DIR,
  });
}

export function loadAgentsInitState(
  root: string,
  cliFlag?: string,
): AgentsInitState {
  const path = join(stateDirOf(root, cliFlag), AGENTS_INIT_STATE_NAME);
  try {
    if (!existsSync(path)) return emptyAgentsInitState();
    const parsed = JSON.parse(
      readFileSync(path, "utf-8"),
    ) as Partial<AgentsInitState>;
    return {
      version: 1,
      installed: {
        shared: parsed.installed?.shared === true,
        integrations: stringList(parsed.installed?.integrations),
        mcpTargets: stringList(parsed.installed?.mcpTargets),
      },
      removed: {
        shared: parsed.removed?.shared === true,
        integrations: stringList(parsed.removed?.integrations),
        mcpTargets: stringList(parsed.removed?.mcpTargets),
      },
    };
  } catch {
    return emptyAgentsInitState();
  }
}

function saveAgentsInitState(
  root: string,
  state: AgentsInitState,
  cliFlag?: string,
): void {
  const dir = stateDirOf(root, cliFlag);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, AGENTS_INIT_STATE_NAME),
    `${JSON.stringify(state, null, 2)}\n`,
    "utf-8",
  );
}

function unionIds(a: string[], b: readonly string[]): string[] {
  const out = [...a];
  for (const id of b) if (!out.includes(id)) out.push(id);
  return out;
}

function explicitTargetsOf(options: AgentsInitOptions): AgentsInitTarget[] {
  const out: AgentsInitTarget[] = [];
  for (const t of [...(options.targets ?? []), ...(options.agents ?? [])]) {
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

export type AgentsInitScopeMode = "bare" | "explicit" | "detect" | "all";

export interface AgentsInitScope {
  mode: AgentsInitScopeMode;
  integrations: AgentsInitTarget[];
  mcpTargets: AgentsInitMcpTarget[];
  explicit: boolean;
  skipped: { id: string; label: string; detail: string }[];
}

function fileHasContent(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

export function detectIntegration(
  root: string,
  home: string,
  target: AgentsInitTarget,
): boolean {
  switch (target) {
    case "cursor": {
      return directoryHasEntries(join(root, ".cursor"));
    }
    case "claude-md": {
      return (
        fileHasContent(join(root, "CLAUDE.md")) ||
        fileHasContent(join(root, ".mcp.json")) ||
        directoryHasEntries(join(root, ".claude"))
      );
    }
    case "copilot": {
      return (
        fileHasContent(join(root, ".github", "copilot-instructions.md")) ||
        directoryHasEntries(join(root, ".vscode"))
      );
    }
    case "windsurf": {
      return (
        directoryHasEntries(join(root, ".windsurf")) ||
        directoryHasEntries(join(home, ".codeium", "windsurf"))
      );
    }
    case "continue": {
      return directoryHasEntries(join(root, ".continue"));
    }
    case "cline": {
      return (
        fileHasContent(join(root, ".clinerules")) ||
        (existsSync(join(root, ".clinerules")) &&
          statSync(join(root, ".clinerules")).isDirectory() &&
          directoryHasEntries(join(root, ".clinerules"))) ||
        directoryHasEntries(join(root, ".cline"))
      );
    }
    case "amazon-q": {
      return directoryHasEntries(join(root, ".amazonq"));
    }
    case "agents-md": {
      return fileHasContent(join(root, "AGENTS.md"));
    }
    case "gemini-md": {
      return (
        fileHasContent(join(root, "GEMINI.md")) ||
        directoryHasEntries(join(root, ".gemini"))
      );
    }
  }
}

function resolveInitScope(
  options: AgentsInitOptions,
  root: string,
  home: string,
  state: AgentsInitState,
): AgentsInitScope {
  const explicit = explicitTargetsOf(options);
  const hasExplicit =
    options.targets !== undefined || options.agents !== undefined;
  if (options.all === true) {
    return {
      mode: "all",
      integrations: [...AGENTS_INIT_TARGET_IDS],
      mcpTargets: [...ALL_AGENTS_INIT_MCP_TARGETS],
      explicit: true,
      skipped: [],
    };
  }
  if (hasExplicit) {
    return {
      mode: "explicit",
      integrations: explicit,
      mcpTargets: resolveAgentsInitMcpTargets(explicit),
      explicit: true,
      skipped: [],
    };
  }
  if (options.detect === true) {
    const removedI = new Set(state.removed.integrations);
    const removedM = new Set(state.removed.mcpTargets);
    const roots = { projectRoot: root, homeDir: home };
    const skipped: AgentsInitScope["skipped"] = [];
    const unparseableMcp = new Set<AgentsInitMcpTarget>();
    const skippedIntegrations = new Set<AgentsInitTarget>();
    for (const id of ALL_AGENTS_INIT_MCP_TARGETS) {
      const def = getAgentsInitMcpTargetDef(id);
      const det = detectMcpTarget(def, roots);
      if (!det.detected && det.reason.includes("cannot be parsed")) {
        unparseableMcp.add(id);
        skipped.push({
          id,
          label: def.label,
          detail: `MCP config cannot be parsed (${resolveMcpConfigPath(def, roots)}) — host skipped`,
        });
        if (def.integrationTarget !== undefined) {
          skippedIntegrations.add(def.integrationTarget);
        }
      }
    }
    return {
      mode: "detect",
      integrations: AGENTS_INIT_TARGET_IDS.filter(
        (t) =>
          !removedI.has(t) &&
          !skippedIntegrations.has(t) &&
          detectIntegration(root, home, t),
      ),
      mcpTargets: ALL_AGENTS_INIT_MCP_TARGETS.filter(
        (id) =>
          !removedM.has(id) &&
          !unparseableMcp.has(id) &&
          detectMcpTarget(getAgentsInitMcpTargetDef(id), roots).detected,
      ),
      explicit: false,
      skipped,
    };
  }
  const removedM = new Set(state.removed.mcpTargets);
  return {
    mode: "bare",
    integrations: [],
    mcpTargets: DEFAULT_AGENTS_INIT_MCP_TARGETS.filter(
      (id) => !removedM.has(id),
    ),
    explicit: false,
    skipped: [],
  };
}

function applyExplicitTombstoneClears(
  state: AgentsInitState,
  options: AgentsInitOptions,
  scope: AgentsInitScope,
): void {
  if (options.all === true) {
    state.removed.shared = false;
    state.removed.integrations = [];
    state.removed.mcpTargets = [];
    return;
  }
  if (scope.mode === "explicit") {
    state.removed.shared = false;
    const clearI = new Set<string>(scope.integrations);
    state.removed.integrations = state.removed.integrations.filter(
      (id) => !clearI.has(id),
    );
    const clearM = new Set<string>(scope.mcpTargets);
    state.removed.mcpTargets = state.removed.mcpTargets.filter(
      (id) => !clearM.has(id),
    );
  }
  if (options.force === true) {
    state.removed.shared = false;
  }
}

function effectiveRootOf(options: AgentsInitOptions): string {
  if (options.dir !== undefined && options.dir !== "") {
    return isAbsolute(options.dir)
      ? options.dir
      : resolve(process.cwd(), options.dir);
  }
  return options.projectRoot;
}

function mirrorDest(
  root: string,
  target: AgentsInitTarget,
  rel: string,
): { destAbs: string; srcRel: string } | null {
  const srcRel = rel;
  switch (target) {
    case "cursor": {
      return {
        destAbs: join(
          root,
          ".cursor",
          "rules",
          ...relPathToAbsSegments(mdToMdc(rel)),
        ),
        srcRel,
      };
    }
    case "windsurf": {
      return {
        destAbs: join(root, ".windsurf", "rules", ...relPathToAbsSegments(rel)),
        srcRel,
      };
    }
    case "continue": {
      return {
        destAbs: join(root, ".continue", "rules", ...relPathToAbsSegments(rel)),
        srcRel,
      };
    }
    case "cline": {
      return {
        destAbs: join(root, ".clinerules", ...relPathToAbsSegments(rel)),
        srcRel,
      };
    }
    case "amazon-q": {
      return {
        destAbs: join(root, ".amazonq", "rules", ...relPathToAbsSegments(rel)),
        srcRel,
      };
    }
    default: {
      return null;
    }
  }
}

function pointerInfoFor(
  root: string,
  target: AgentsInitTarget,
): { path: string; template: string; label: string } | null {
  switch (target) {
    case "claude-md": {
      return {
        path: join(root, "CLAUDE.md"),
        template: CLAUDE_MD_TEMPLATE,
        label: "CLAUDE.md",
      };
    }
    case "copilot": {
      return {
        path: join(root, ".github", "copilot-instructions.md"),
        template: COPILOT_TEMPLATE,
        label: ".github/copilot-instructions.md",
      };
    }
    case "agents-md": {
      return {
        path: join(root, "AGENTS.md"),
        template: AGENTS_MD_TEMPLATE,
        label: "AGENTS.md",
      };
    }
    case "gemini-md": {
      return {
        path: join(root, "GEMINI.md"),
        template: GEMINI_MD_TEMPLATE,
        label: "GEMINI.md",
      };
    }
    default: {
      return null;
    }
  }
}

export function stripCodemapPointerBlock(content: string): string | null {
  const m = codemapPointerBlockRegex("m").exec(content);
  if (m === null) return null;
  let start = m.index;
  let end = start + m[0].length;
  if (content[end] === "\n") end++;
  if (start >= 2 && content.slice(start - 2, start) === "\n\n") start -= 2;
  return content.slice(0, start) + content.slice(end);
}

function removeEmptyDirsUpTo(rootAbs: string, startDir: string): void {
  let cur = startDir;
  while (cur !== rootAbs && cur.startsWith(`${rootAbs}/`)) {
    try {
      if (!existsSync(cur) || readdirSync(cur).length > 0) return;
    } catch {
      return;
    }
    try {
      rmdirSync(cur);
    } catch {
      return;
    }
    cur = dirname(cur);
  }
}

function integrationManagedByCodemap(
  root: string,
  target: AgentsInitTarget,
): boolean {
  const templateRoot = resolveAgentsTemplateDir();
  const { ruleFiles } = resolveBundledAgentMirrorPaths(templateRoot);
  if (targetsNeedLinkMode([target])) {
    return ruleFiles.some((rel) => {
      const d = mirrorDest(root, target, rel);
      if (d === null || !existsSync(d.destAbs)) return false;
      try {
        if (lstatSync(d.destAbs).isSymbolicLink()) {
          const resolved = resolve(dirname(d.destAbs), readlinkSync(d.destAbs));
          return (
            resolved ===
            join(root, ".agents", "rules", ...relPathToAbsSegments(rel))
          );
        }
        if (mirrorMayForceOverwrite(d.destAbs)) return true;
        const srcInstalled = join(
          root,
          ".agents",
          "rules",
          ...relPathToAbsSegments(rel),
        );
        const src = existsSync(srcInstalled)
          ? srcInstalled
          : join(templateRoot, "rules", ...relPathToAbsSegments(rel));
        return readFileSync(d.destAbs).equals(readFileSync(src));
      } catch {
        return false;
      }
    });
  }
  const p = pointerInfoFor(root, target);
  if (p === null || !existsSync(p.path)) return false;
  try {
    return codemapPointerBlockRegex().test(readFileSync(p.path, "utf-8"));
  } catch {
    return false;
  }
}

function mcpManagedByCodemap(
  root: string,
  home: string,
  id: AgentsInitMcpTarget,
  state: AgentsInitState,
): boolean {
  if (state.installed.mcpTargets.includes(id)) return true;
  const def = getAgentsInitMcpTargetDef(id);
  const path = resolveMcpConfigPath(def, {
    projectRoot: root,
    homeDir: home,
  });
  const read = readCodemapMcpEntry(path, def.format);
  return read.state === "present" && read.entry !== undefined;
}

export type AgentsInitReportStatus =
  | "ok"
  | "missing"
  | "drift"
  | "skipped"
  | "absent";

export interface AgentsInitReportItem {
  kind: "shared" | "integration" | "mcp";
  id: string;
  label: string;
  path: string;
  status: AgentsInitReportStatus;
  detail: string;
  detected?: boolean;
}

export interface AgentsInitReport {
  projectRoot: string;
  mode: AgentsInitScopeMode;
  ok: boolean;
  invocation: ResolvedCodemapInvocation | null;
  items: AgentsInitReportItem[];
}

function pointerBlockInner(content: string): string | null {
  const re = new RegExp(
    `${escapeRegexChars(CODMAP_POINTER_BEGIN)}\\s*([\\s\\S]*?)\\s*${escapeRegexChars(CODMAP_POINTER_END)}`,
  );
  const m = re.exec(content);
  return m === null ? null : (m[1] ?? "").trim();
}

function evaluateMirror(
  root: string,
  target: AgentsInitTarget,
  ruleFiles: string[],
): { status: AgentsInitReportStatus; detail: string } {
  const templateRoot = resolveAgentsTemplateDir();
  let okCount = 0;
  let missing = 0;
  let drift = 0;
  for (const rel of ruleFiles) {
    const d = mirrorDest(root, target, rel);
    if (d === null) continue;
    if (!existsSync(d.destAbs)) {
      missing++;
      continue;
    }
    let good = false;
    try {
      if (lstatSync(d.destAbs).isSymbolicLink()) {
        const resolved = resolve(dirname(d.destAbs), readlinkSync(d.destAbs));
        good =
          resolved ===
          join(root, ".agents", "rules", ...relPathToAbsSegments(rel));
      } else {
        const srcInstalled = join(
          root,
          ".agents",
          "rules",
          ...relPathToAbsSegments(rel),
        );
        const src = existsSync(srcInstalled)
          ? srcInstalled
          : join(templateRoot, "rules", ...relPathToAbsSegments(rel));
        good = readFileSync(d.destAbs).equals(readFileSync(src));
      }
    } catch {
      good = false;
    }
    if (good) okCount++;
    else drift++;
  }
  if (drift > 0)
    return {
      status: "drift",
      detail: `${drift} file(s) differ from .agents/rules`,
    };
  if (missing > 0 && okCount === 0)
    return { status: "missing", detail: "no bundled rule mirrors present" };
  if (missing > 0)
    return {
      status: "drift",
      detail: `${missing} bundled rule mirror(s) missing`,
    };
  return { status: "ok", detail: `${okCount} bundled rule file(s) in sync` };
}

function evaluatePointer(info: {
  path: string;
  template: string;
  label: string;
}): { status: AgentsInitReportStatus; detail: string } {
  if (!existsSync(info.path))
    return { status: "missing", detail: "file missing" };
  let content: string;
  try {
    content = readFileSync(info.path, "utf-8");
  } catch {
    return { status: "drift", detail: "unreadable" };
  }
  const inner = pointerBlockInner(content);
  if (inner === null) {
    return { status: "missing", detail: "no codemap pointer section" };
  }
  if (inner === info.template.trim()) {
    return { status: "ok", detail: "codemap section up to date" };
  }
  return { status: "drift", detail: "codemap section is out of date" };
}

function mcpEntryMatches(
  actual:
    | {
        command?: string;
        args?: string[];
        env?: Record<string, string>;
        type?: string;
        transportType?: string;
        disabled?: boolean;
        timeout?: number;
      }
    | undefined,
  expected: {
    command: string;
    args: string[];
    env?: Record<string, string>;
    transportType?: string;
    disabled?: boolean;
    timeout?: number;
  },
  format: string,
): boolean {
  if (actual === undefined) return false;
  if (actual.command !== expected.command) return false;
  if (JSON.stringify(actual.args ?? []) !== JSON.stringify(expected.args))
    return false;
  if (
    JSON.stringify(actual.env ?? undefined) !==
    JSON.stringify(expected.env ?? undefined)
  )
    return false;
  if (format === "vscode-servers" && actual.type !== "stdio") return false;
  if (
    expected.transportType !== undefined &&
    actual.transportType !== expected.transportType
  )
    return false;
  if (expected.disabled !== undefined && actual.disabled !== expected.disabled)
    return false;
  if (expected.timeout !== undefined && actual.timeout !== expected.timeout)
    return false;
  return true;
}

async function buildAgentsInitReport(
  options: AgentsInitOptions,
  root: string,
  home: string,
  state: AgentsInitState,
): Promise<AgentsInitReport> {
  const scope = resolveInitScope(options, root, home, state);
  const templateRoot = resolveAgentsTemplateDir();
  const { ruleFiles, skillFiles } =
    resolveBundledAgentMirrorPaths(templateRoot);
  let invocation: ResolvedCodemapInvocation | null = null;
  try {
    invocation = await resolveCodemapCliInvocation({ projectRoot: root });
  } catch {
    invocation = null;
  }
  const items: AgentsInitReportItem[] = [];
  const sharedSkipped =
    state.removed.shared &&
    scope.mode !== "all" &&
    !(options.force === true) &&
    scope.mode !== "explicit";
  if (sharedSkipped) {
    items.push({
      kind: "shared",
      id: "shared",
      label: ".agents/",
      path: join(root, ".agents"),
      status: "skipped",
      detail: "removed by an earlier --uninstall",
    });
  } else {
    let missing = 0;
    let drift = 0;
    let total = 0;
    for (const [sub, files] of [
      ["rules", ruleFiles],
      ["skills", skillFiles],
    ] as const) {
      for (const rel of files) {
        total++;
        const dest = join(root, ".agents", sub, ...relPathToAbsSegments(rel));
        const src = join(templateRoot, sub, ...relPathToAbsSegments(rel));
        if (!existsSync(dest)) missing++;
        else {
          try {
            if (!readFileSync(dest).equals(readFileSync(src))) drift++;
          } catch {
            drift++;
          }
        }
      }
    }
    items.push({
      kind: "shared",
      id: "shared",
      label: ".agents/",
      path: join(root, ".agents"),
      status: missing > 0 ? "missing" : drift > 0 ? "drift" : "ok",
      detail:
        missing > 0
          ? `${missing}/${total} bundled file(s) missing`
          : drift > 0
            ? `${drift}/${total} bundled file(s) differ from templates`
            : `${total} bundled file(s) up to date`,
    });
  }
  const managedIntegrations = AGENTS_INIT_TARGET_IDS.filter((t) =>
    integrationManagedByCodemap(root, t),
  );
  const managedMcp = ALL_AGENTS_INIT_MCP_TARGETS.filter((id) =>
    mcpManagedByCodemap(root, home, id, state),
  );
  const detectedNotManagedIntegrations = AGENTS_INIT_TARGET_IDS.filter(
    (t) => !managedIntegrations.includes(t) && detectIntegration(root, home, t),
  );
  const detectedNotManagedMcp = ALL_AGENTS_INIT_MCP_TARGETS.filter(
    (id) =>
      !managedMcp.includes(id) &&
      detectMcpTarget(getAgentsInitMcpTargetDef(id), {
        projectRoot: root,
        homeDir: home,
      }).detected,
  );
  const bareCheck = scope.mode === "bare" && options.check === true;
  const integrationIds: AgentsInitTarget[] =
    scope.mode === "bare"
      ? bareCheck
        ? managedIntegrations
        : [...managedIntegrations, ...detectedNotManagedIntegrations]
      : scope.integrations;
  const bareSkippedIntegrations = new Set(
    bareCheck ? [] : detectedNotManagedIntegrations,
  );
  for (const t of integrationIds) {
    const detected = detectIntegration(root, home, t);
    if (bareSkippedIntegrations.has(t)) {
      items.push({
        kind: "integration",
        id: t,
        label: t,
        path: join(root, ".agents", "rules"),
        status: "skipped",
        detail: "detected, not installed — run init --detect to wire it",
        detected,
      });
      continue;
    }
    if (targetsNeedLinkMode([t])) {
      const first = ruleFiles[0] ?? "";
      const sample = mirrorDest(root, t, first);
      const ev = evaluateMirror(root, t, ruleFiles);
      items.push({
        kind: "integration",
        id: t,
        label: t,
        path: sample?.destAbs ?? join(root, ".agents", "rules"),
        status: ev.status,
        detail: ev.detail,
        detected,
      });
    } else {
      const info = pointerInfoFor(root, t);
      if (info === null) continue;
      const ev = evaluatePointer(info);
      items.push({
        kind: "integration",
        id: t,
        label: info.label,
        path: info.path,
        status: ev.status,
        detail: ev.detail,
        detected,
      });
    }
  }
  const mcpIds: AgentsInitMcpTarget[] =
    scope.mode === "bare"
      ? bareCheck
        ? managedMcp
        : [...managedMcp, ...detectedNotManagedMcp]
      : scope.mcpTargets.filter((id) =>
          mcpManagedByCodemap(root, home, id, state),
        );
  const bareSkippedMcp = new Set(bareCheck ? [] : detectedNotManagedMcp);
  for (const id of mcpIds) {
    const def = getAgentsInitMcpTargetDef(id);
    const path = resolveMcpConfigPath(def, {
      projectRoot: root,
      homeDir: home,
    });
    const det = detectMcpTarget(def, { projectRoot: root, homeDir: home });
    if (bareSkippedMcp.has(id)) {
      items.push({
        kind: "mcp",
        id,
        label: def.label,
        path,
        status: "skipped",
        detail:
          "detected, not installed — run init --detect --mcp --write to wire it",
        detected: det.detected,
      });
      continue;
    }
    const read = readCodemapMcpEntry(path, def.format);
    let status: AgentsInitReportStatus;
    let detail: string;
    if (read.state === "absent") {
      status = "missing";
      detail = "MCP config missing";
    } else if (read.state === "unparseable") {
      status = "drift";
      detail = `unparseable MCP config (${read.detail})`;
    } else if (read.entry === undefined) {
      status = "missing";
      detail = "no codemap MCP entry";
    } else if (
      invocation !== null &&
      mcpEntryMatches(
        read.entry,
        buildMcpServerEntryForDef(def, invocation),
        def.format,
      )
    ) {
      status = "ok";
      detail = "codemap MCP entry up to date";
    } else {
      status = "drift";
      detail = "codemap MCP entry differs from the resolved spawn";
    }
    items.push({
      kind: "mcp",
      id,
      label: def.label,
      path,
      status,
      detail,
      detected: det.detected,
    });
    if (id === "claude-code") {
      const settingsPath = join(root, ".claude", "settings.json");
      let pStatus: AgentsInitReportStatus = "missing";
      let pDetail = "codemap MCP permission missing";
      try {
        const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
          permissions?: { allow?: string[] };
        };
        if (parsed.permissions?.allow?.includes(CODEMAP_MCP_PERMISSION_ALLOW)) {
          pStatus = "ok";
          pDetail = "codemap MCP permission present";
        }
      } catch {
        if (existsSync(settingsPath)) {
          pStatus = "drift";
          pDetail = "Claude settings unparseable";
        }
      }
      items.push({
        kind: "mcp",
        id: "claude-code-permissions",
        label: ".claude/settings.json (Codemap MCP permissions)",
        path: settingsPath,
        status: pStatus,
        detail: pDetail,
        detected: det.detected,
      });
    }
  }
  for (const s of scope.skipped) {
    const def = getAgentsInitMcpTargetDef(s.id as AgentsInitMcpTarget);
    items.push({
      kind: "mcp",
      id: s.id,
      label: s.label,
      path: resolveMcpConfigPath(def, { projectRoot: root, homeDir: home }),
      status: "skipped",
      detail: s.detail,
      detected: false,
    });
  }
  const ok = items.every((i) => i.status === "ok" || i.status === "skipped");
  return { projectRoot: root, mode: scope.mode, ok, invocation, items };
}

function runAgentsUninstall(
  options: AgentsInitOptions,
  root: string,
  home: string,
  state: AgentsInitState,
): boolean {
  const scope = resolveInitScope(options, root, home, state);
  const templateRoot = resolveAgentsTemplateDir();
  const { ruleFiles, skillFiles } =
    resolveBundledAgentMirrorPaths(templateRoot);
  let integrations: AgentsInitTarget[];
  let mcpTargets: AgentsInitMcpTarget[];
  let includeShared: boolean;
  let includeHooks: boolean;
  if (scope.mode === "bare") {
    integrations = AGENTS_INIT_TARGET_IDS.filter((t) =>
      integrationManagedByCodemap(root, t),
    );
    mcpTargets = ALL_AGENTS_INIT_MCP_TARGETS.filter((id) => {
      const def = getAgentsInitMcpTargetDef(id);
      if (def.scope !== "project") return false;
      const p = resolveMcpConfigPath(def, { projectRoot: root, homeDir: home });
      return (
        existsSync(p) ||
        (id === "claude-code" &&
          existsSync(join(root, ".claude", "settings.json")))
      );
    });
    includeShared = true;
    includeHooks = true;
  } else if (scope.mode === "explicit") {
    integrations = scope.integrations;
    mcpTargets = scope.mcpTargets;
    includeShared = false;
    includeHooks = false;
  } else {
    integrations = scope.integrations;
    mcpTargets = scope.mcpTargets;
    includeShared = true;
    includeHooks = true;
  }

  const removedIntegrations: AgentsInitTarget[] = [];
  const removedMcpTargets: AgentsInitMcpTarget[] = [];
  let sharedRemoved = false;

  for (const t of integrations) {
    if (targetsNeedLinkMode([t])) {
      let removedAny = false;
      for (const rel of ruleFiles) {
        const d = mirrorDest(root, t, rel);
        if (d === null || !existsSync(d.destAbs)) continue;
        if (foreignSymlinkOnPath(root, d.destAbs, true) !== null) {
          console.log(`  Kept ${d.destAbs} — symlink on the path`);
          continue;
        }
        try {
          if (lstatSync(d.destAbs).isSymbolicLink()) {
            const resolved = resolve(
              dirname(d.destAbs),
              readlinkSync(d.destAbs),
            );
            const expected = join(
              root,
              ".agents",
              "rules",
              ...relPathToAbsSegments(rel),
            );
            if (resolved === expected) {
              rmSync(d.destAbs, { force: true });
              removedAny = true;
              console.log(`  Removed ${d.destAbs} (codemap symlink)`);
            } else {
              console.log(`  Kept ${d.destAbs} — symlink points elsewhere`);
            }
          } else {
            const srcInstalled = join(
              root,
              ".agents",
              "rules",
              ...relPathToAbsSegments(rel),
            );
            const src = existsSync(srcInstalled)
              ? srcInstalled
              : join(templateRoot, "rules", ...relPathToAbsSegments(rel));
            if (readFileSync(d.destAbs).equals(readFileSync(src))) {
              rmSync(d.destAbs, { force: true });
              removedAny = true;
              console.log(`  Removed ${d.destAbs} (codemap copy)`);
            } else {
              console.log(
                `  Kept ${d.destAbs} — file differs from codemap content (edited?)`,
              );
            }
          }
        } catch {
          console.log(
            `  Kept ${d.destAbs} — could not verify it is codemap-managed`,
          );
        }
      }
      if (removedAny) removedIntegrations.push(t);
      const sample = mirrorDest(root, t, ruleFiles[0] ?? "");
      if (sample !== null) removeEmptyDirsUpTo(root, dirname(sample.destAbs));
    } else {
      const info = pointerInfoFor(root, t);
      if (info === null || !existsSync(info.path)) continue;
      if (foreignSymlinkOnPath(root, info.path) !== null) {
        console.log(`  Kept ${info.label} — symlink on the path`);
        continue;
      }
      let content: string;
      try {
        content = readFileSync(info.path, "utf-8");
      } catch {
        console.log(`  Kept ${info.path} — unreadable`);
        continue;
      }
      const stripped = stripCodemapPointerBlock(content);
      if (stripped === null) {
        if (looksLikeLegacyCodemapPointer(content)) {
          console.log(
            `  Kept ${info.label} — legacy codemap pointer without markers; remove manually if unwanted`,
          );
        }
        continue;
      }
      if (stripped.trim().length === 0) {
        rmSync(info.path, { force: true });
        console.log(`  Removed ${info.label} (codemap-only file)`);
      } else {
        writeFileSync(info.path, stripped, "utf-8");
        console.log(`  Removed codemap section from ${info.label}`);
      }
      removedIntegrations.push(t);
    }
  }

  for (const id of mcpTargets) {
    for (const res of removeCodemapMcpEntry({
      projectRoot: root,
      homeDir: home,
      target: id,
    })) {
      if (res.status === "removed" || res.status === "deleted") {
        removedMcpTargets.push(id);
        console.log(`  ${res.detail}`);
      } else if (res.status === "kept") {
        console.log(`  Kept ${res.detail}`);
      }
    }
  }

  if (includeShared) {
    for (const [sub, files] of [
      ["rules", ruleFiles],
      ["skills", skillFiles],
    ] as const) {
      for (const rel of files) {
        const dest = join(root, ".agents", sub, ...relPathToAbsSegments(rel));
        if (!existsSync(dest)) continue;
        if (foreignSymlinkOnPath(root, dest) !== null) {
          console.log(`  Kept ${dest} — symlink on the path`);
          continue;
        }
        try {
          if (lstatSync(dest).isSymbolicLink()) {
            console.log(
              `  Kept ${dest} — symlink in .agents/; remove manually if unwanted`,
            );
            continue;
          }
          const src = join(templateRoot, sub, ...relPathToAbsSegments(rel));
          if (readFileSync(dest).equals(readFileSync(src))) {
            rmSync(dest, { force: true });
            sharedRemoved = true;
            console.log(`  Removed ${dest}`);
          } else {
            console.log(
              `  Kept ${dest} — edited since init; remove manually if unwanted`,
            );
          }
        } catch {
          console.log(
            `  Kept ${dest} — could not verify it matches the bundled template`,
          );
        }
      }
    }
    removeEmptyDirsUpTo(root, join(root, ".agents", "skills", "codemap"));
    removeEmptyDirsUpTo(root, join(root, ".agents", "skills"));
    removeEmptyDirsUpTo(root, join(root, ".agents", "rules"));
    removeEmptyDirsUpTo(root, join(root, ".agents"));
  }

  if (includeHooks) {
    const hooksDir = join(root, ".git", "hooks");
    for (const name of DEFAULT_GIT_HOOKS) {
      const hookPath = join(hooksDir, name);
      if (!existsSync(hookPath)) continue;
      if (foreignSymlinkOnPath(root, hookPath) !== null) {
        console.log(`  Kept ${hookPath} — symlink on the path`);
        continue;
      }
      try {
        const prev = readFileSync(hookPath, "utf-8");
        const next = stripHookBlock(prev);
        if (next === prev) continue;
        if (next.trim().length === 0) {
          rmSync(hookPath, { force: true });
          console.log(`  Removed ${hookPath} (codemap-only hook)`);
        } else {
          writeFileSync(hookPath, next, "utf-8");
          console.log(`  Removed codemap block from ${hookPath}`);
        }
      } catch {
        console.log(`  Kept ${hookPath} — could not verify hook content`);
      }
    }
  }

  state.removed.integrations = unionIds(
    state.removed.integrations,
    removedIntegrations,
  );
  state.removed.mcpTargets = unionIds(
    state.removed.mcpTargets,
    removedMcpTargets,
  );
  if (sharedRemoved) state.removed.shared = true;
  const removedI = new Set<string>(removedIntegrations);
  const removedM = new Set<string>(removedMcpTargets);
  state.installed.integrations = state.installed.integrations.filter(
    (x) => !removedI.has(x),
  );
  state.installed.mcpTargets = state.installed.mcpTargets.filter(
    (x) => !removedM.has(x),
  );
  if (sharedRemoved) state.installed.shared = false;
  saveAgentsInitState(root, state, options.stateDir);
  console.log(
    "  Uninstall complete. Removed targets stay removed on later runs unless named explicitly (or --all / --force for .agents/).",
  );
  return true;
}

export interface AgentsInitOptions {
  /** Project root (`.agents/` is created here). */
  projectRoot: string;
  /** When `.agents/` exists, replace only files that ship in `templates/agents` (and allow integration overwrites per target). */
  force?: boolean;
  /** Extra tool integrations (after `.agents/` is written). */
  targets?: AgentsInitTarget[];
  /**
   * Used when any symlink-style target is selected (\`cursor\`, \`windsurf\`, \`continue\`, \`cline\`, \`amazon-q\`).
   * Default \`symlink\`.
   */
  linkMode?: AgentsInitLinkMode;
  /** Install or remove opt-in git hooks for background incremental index. */
  gitHooks?: "install" | "uninstall";
  /** Write MCP config for supported integrations (see `docs/agents.md`). */
  mcp?: boolean;
  /** Alias for `targets` from `--agent` (merged with `targets`). */
  agents?: AgentsInitTarget[];
  /** Directory that receives `.agents/` and wiring instead of `projectRoot`. */
  dir?: string;
  /** Select every integration and every MCP target (including user-global). */
  all?: boolean;
  /** Select only integrations and MCP hosts with an existing setup. */
  detect?: boolean;
  /** Write MCP config. When false, print it instead. Library default is true; the CLI passes false unless `--write` is given. */
  mcpWrite?: boolean;
  /** Report the resolved scope without changing anything. */
  list?: boolean;
  /** Report drift without changing anything; fails when out of date. */
  check?: boolean;
  /** Remove only codemap-managed entries in scope. */
  uninstall?: boolean;
  /** Emit the list/check report as JSON. */
  json?: boolean;
  /** Test hook — defaults to `os.homedir()` for user-global MCP configs. */
  homeDir?: string;
  /** `--state-dir` from the CLI; `CODEMAP_STATE_DIR` env is honored when omitted. */
  stateDir?: string;
}

/**
 * Reconcile the self-managed `<state-dir>/.gitignore` (per plan §D11 +
 * Tracer 2). Idempotent: writes only on drift; logs only on actual change.
 * Replaces the per-feature root `.gitignore` patching the old version did
 * — root is no longer touched (nested `.gitignore` covers every artifact).
 */
export function ensureGitignoreCodemapPattern(
  projectRoot: string,
  cliFlag?: string,
): void {
  const stateDir = stateDirOf(projectRoot, cliFlag);
  const result = ensureStateGitignore(stateDir);
  if (result.written) {
    const verb = result.before === undefined ? "Created" : "Updated";
    console.log(`  ${verb} ${stateDir}/.gitignore`);
  }
}

function wireAgentsRulesTo(
  projectRoot: string,
  destPath: string,
  label: string,
  ruleRelPaths: string[],
  linkMode: AgentsInitLinkMode,
  force: boolean,
): void {
  const agentsRules = join(projectRoot, ".agents", "rules");
  if (
    existsSync(destPath) &&
    !lstatSync(destPath).isDirectory() &&
    !lstatSync(destPath).isSymbolicLink()
  ) {
    console.log(`  Skipped ${label} — ${destPath} is a file, not a directory`);
    return;
  }
  mkdirSync(dirname(destPath), { recursive: true });
  if (linkMode === "symlink") {
    symlinkFilesGranular(
      agentsRules,
      destPath,
      ruleRelPaths,
      label,
      force,
      undefined,
      projectRoot,
    );
    console.log(
      `  Linked ${ruleRelPaths.length} bundled rule file(s) under ${label} → .agents/rules`,
    );
    return;
  }
  copyFilesGranular(
    agentsRules,
    destPath,
    ruleRelPaths,
    force,
    undefined,
    projectRoot,
  );
  console.log(
    `  Copied ${ruleRelPaths.length} bundled rule file(s) → ${label}`,
  );
}

/**
 * Wire Cursor or other tools after `.agents/` exists.
 */
export function applyAgentsInitTargets(
  projectRoot: string,
  targets: AgentsInitTarget[],
  linkMode: AgentsInitLinkMode,
  force: boolean,
): void {
  const agentsRules = join(projectRoot, ".agents", "rules");
  const agentsSkills = join(projectRoot, ".agents", "skills");
  if (!existsSync(agentsRules) || !existsSync(agentsSkills)) {
    throw new Error(
      "Codemap: .agents/rules and .agents/skills must exist before wiring integrations",
    );
  }

  const { ruleFiles: bundledRuleFiles } = resolveBundledAgentMirrorPaths();

  for (const t of targets) {
    switch (t) {
      case "cursor": {
        applyCursorIntegration(projectRoot, bundledRuleFiles, linkMode, force);
        break;
      }
      case "windsurf": {
        wireAgentsRulesTo(
          projectRoot,
          join(projectRoot, ".windsurf", "rules"),
          ".windsurf/rules",
          bundledRuleFiles,
          linkMode,
          force,
        );
        break;
      }
      case "continue": {
        wireAgentsRulesTo(
          projectRoot,
          join(projectRoot, ".continue", "rules"),
          ".continue/rules",
          bundledRuleFiles,
          linkMode,
          force,
        );
        break;
      }
      case "cline": {
        wireAgentsRulesTo(
          projectRoot,
          join(projectRoot, ".clinerules"),
          ".clinerules",
          bundledRuleFiles,
          linkMode,
          force,
        );
        break;
      }
      case "amazon-q": {
        wireAgentsRulesTo(
          projectRoot,
          join(projectRoot, ".amazonq", "rules"),
          ".amazonq/rules",
          bundledRuleFiles,
          linkMode,
          force,
        );
        break;
      }
      case "claude-md": {
        upsertCodemapPointerFile(
          join(projectRoot, "CLAUDE.md"),
          CLAUDE_MD_TEMPLATE,
          "CLAUDE.md",
          force,
          projectRoot,
        );
        break;
      }
      case "copilot": {
        mkdirSync(join(projectRoot, ".github"), { recursive: true });
        upsertCodemapPointerFile(
          join(projectRoot, ".github", "copilot-instructions.md"),
          COPILOT_TEMPLATE,
          ".github/copilot-instructions.md",
          force,
          projectRoot,
        );
        break;
      }
      case "agents-md": {
        upsertCodemapPointerFile(
          join(projectRoot, "AGENTS.md"),
          AGENTS_MD_TEMPLATE,
          "AGENTS.md",
          force,
          projectRoot,
        );
        break;
      }
      case "gemini-md": {
        upsertCodemapPointerFile(
          join(projectRoot, "GEMINI.md"),
          GEMINI_MD_TEMPLATE,
          "GEMINI.md",
          force,
          projectRoot,
        );
        break;
      }
    }
  }
}

/** Cursor requires `.mdc` for frontmatter-based rules; templates ship as `.md`. */
function mdToMdc(rel: string): string {
  return rel.endsWith(".md") ? rel.slice(0, -3) + ".mdc" : rel;
}

function applyCursorIntegration(
  projectRoot: string,
  ruleRelPaths: string[],
  linkMode: AgentsInitLinkMode,
  force: boolean,
): void {
  const agentsRules = join(projectRoot, ".agents", "rules");
  const cursorRules = join(projectRoot, ".cursor", "rules");

  if (
    existsSync(cursorRules) &&
    !lstatSync(cursorRules).isDirectory() &&
    !lstatSync(cursorRules).isSymbolicLink()
  ) {
    console.log(
      `  Skipped .cursor/rules — ${cursorRules} is a file, not a directory`,
    );
    return;
  }
  mkdirSync(join(projectRoot, ".cursor"), { recursive: true });

  if (linkMode === "symlink") {
    symlinkFilesGranular(
      agentsRules,
      cursorRules,
      ruleRelPaths,
      ".cursor/rules",
      force,
      mdToMdc,
      projectRoot,
    );
    console.log(
      `  Linked ${ruleRelPaths.length} bundled rule file(s) under .cursor/rules → .agents/rules (skills load from .agents/skills/ natively)`,
    );
    return;
  }

  copyFilesGranular(
    agentsRules,
    cursorRules,
    ruleRelPaths,
    force,
    mdToMdc,
    projectRoot,
  );
  console.log(
    "  Copied bundled rules into .cursor/rules (skills load from .agents/skills/ natively)",
  );
}

async function maybeApplyAgentsInitMcp(
  options: AgentsInitOptions,
  root: string,
  home: string,
  scope: AgentsInitScope,
  state: AgentsInitState,
): Promise<void> {
  if (options.mcp !== true && options.mcpWrite !== true) {
    return;
  }
  const write = options.mcpWrite ?? true;
  await applyAgentsInitMcp({
    projectRoot: root,
    force: !!options.force,
    targets: scope.mcpTargets,
    homeDir: home,
    write,
  });
  if (write) {
    state.installed.mcpTargets = unionIds(
      state.installed.mcpTargets,
      scope.mcpTargets,
    );
    const written = new Set<string>(scope.mcpTargets);
    state.removed.mcpTargets = state.removed.mcpTargets.filter(
      (id) => !written.has(id),
    );
  }
}

/** Side-effect-only path when `.agents/` exists and `--force` is off. */
function applyMaybeAgentsInitTargetsOnExisting(
  options: AgentsInitOptions,
  root: string,
  scope: AgentsInitScope,
  state: AgentsInitState,
): void {
  const targets = scope.integrations;
  if (targets.length === 0) {
    return;
  }
  if (
    !existsSync(join(root, ".agents", "rules")) ||
    !existsSync(join(root, ".agents", "skills"))
  ) {
    console.log(
      "  Skipped integrations — .agents/rules and .agents/skills do not exist yet; run without --force on a fresh tree or with --force to create them.",
    );
    return;
  }
  applyAgentsInitTargets(root, targets, options.linkMode ?? "symlink", false);
  state.installed.integrations = unionIds(
    state.installed.integrations,
    targets,
  );
  ensureGitignoreCodemapPattern(root, options.stateDir);
}

/**
 * Copy bundled `rules/` and `skills/` into `<projectRoot>/.agents/`, optional integrations, `.gitignore` hint.
 * **`--force`** deletes only template-backed files, then writes those files again with per-file copies — your other files under **`.agents/`**, **`rules/`**, or **`skills/`** stay.
 * @returns `false` when `.agents/` exists and `--force` was not used (unless only side effects like `--git-hooks` / `--mcp`).
 */
export async function runAgentsInit(
  options: AgentsInitOptions,
): Promise<boolean> {
  const root = effectiveRootOf(options);
  const home = options.homeDir ?? homedir();
  const state = loadAgentsInitState(root, options.stateDir);
  const scope = resolveInitScope(options, root, home, state);

  if (options.list === true || options.check === true) {
    const report = await buildAgentsInitReport(options, root, home, state);
    if (options.json === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Agents init report for ${root} (${report.mode})`);
      for (const item of report.items) {
        const detected =
          item.detected === undefined ? "" : ` [detected=${item.detected}]`;
        console.log(
          `  ${item.status.padEnd(8)} ${item.label} — ${item.detail}${detected}`,
        );
      }
      if (options.check === true) {
        console.log(
          report.ok ? "  Check: pass" : "  Check: fail (out of date)",
        );
      }
    }
    return options.check === true ? report.ok : true;
  }

  if (options.uninstall === true) {
    return runAgentsUninstall(options, root, home, state);
  }

  applyExplicitTombstoneClears(state, options, scope);
  for (const s of scope.skipped) {
    console.log(`  Skipped ${s.label} — ${s.detail}`);
  }

  if (options.gitHooks === "uninstall") {
    uninstallGitHooks(root);
    console.log("  Removed codemap blocks from git hooks");
    applyMaybeAgentsInitTargetsOnExisting(options, root, scope, state);
    await maybeApplyAgentsInitMcp(options, root, home, scope, state);
    saveAgentsInitState(root, state, options.stateDir);
    return true;
  }

  const templateRoot = resolveAgentsTemplateDir();
  if (!existsSync(templateRoot)) {
    throw new Error(
      `Codemap: agent templates not found at ${templateRoot} (expected npm package layout: templates/agents next to dist/)`,
    );
  }

  const templateRules = join(templateRoot, "rules");
  const templateSkills = join(templateRoot, "skills");
  const bundledRuleFiles = listRegularFilesRecursive(templateRules);
  const bundledSkillFiles = listRegularFilesRecursive(templateSkills);

  const destRoot = join(root, ".agents");
  const destRules = join(destRoot, "rules");
  const destSkills = join(destRoot, "skills");

  const sharedSkipped =
    !existsSync(destRoot) &&
    state.removed.shared &&
    (scope.mode === "bare" || scope.mode === "detect");

  if (existsSync(destRoot)) {
    if (!statSync(destRoot).isDirectory()) {
      throw new Error(
        `Codemap: ${destRoot} exists but is not a directory — remove or rename it, then retry.`,
      );
    }
    if (!options.force) {
      const sideEffect =
        options.gitHooks === "install" ||
        options.mcp === true ||
        options.mcpWrite === true ||
        scope.integrations.length > 0;
      if (!sideEffect) {
        console.error(
          `  .agents/ already exists at ${destRoot}. Re-run with --force to refresh bundled template files under rules/ and skills/, or remove the directory.`,
        );
        return false;
      }
      if (options.gitHooks === "install") {
        installGitHooks(root);
        console.log(
          "  Installed git hooks (post-commit, post-merge, post-checkout) for background codemap sync",
        );
      }
      applyMaybeAgentsInitTargetsOnExisting(options, root, scope, state);
      await maybeApplyAgentsInitMcp(options, root, home, scope, state);
      saveAgentsInitState(root, state, options.stateDir);
      return true;
    }
    removeBundledPathsIfExist(destRules, bundledRuleFiles);
    removeBundledPathsIfExist(destSkills, bundledSkillFiles);
  } else if (
    state.removed.shared &&
    (scope.mode === "bare" || scope.mode === "detect")
  ) {
    console.log(
      "  Skipped .agents/ — removed by an earlier --uninstall; re-run with --force to reinstall",
    );
  } else {
    mkdirSync(destRoot, { recursive: true });
  }

  if (!sharedSkipped) {
    copyFilesGranular(
      templateRules,
      destRules,
      bundledRuleFiles,
      !!options.force,
      undefined,
      root,
    );
    copyFilesGranular(
      templateSkills,
      destSkills,
      bundledSkillFiles,
      !!options.force,
      undefined,
      root,
    );

    console.log(`  Wrote agent templates to ${destRoot}`);
    state.installed.shared = true;

    const linkMode = options.linkMode ?? "symlink";
    if (scope.integrations.length > 0) {
      applyAgentsInitTargets(
        root,
        scope.integrations,
        linkMode,
        !!options.force,
      );
      state.installed.integrations = unionIds(
        state.installed.integrations,
        scope.integrations,
      );
    } else if (scope.mode === "bare") {
      console.log(
        "  Tip: run `codemap agents init --interactive` to wire editors (Cursor, Copilot, …) or add CLAUDE.md / AGENTS.md",
      );
    } else if (scope.mode === "detect") {
      console.log("  No existing agent setups detected.");
    }
  } else if (scope.integrations.length > 0) {
    console.log(
      "  Skipped integrations — .agents/ was removed by an earlier --uninstall (re-run with --force to reinstall)",
    );
  }

  ensureGitignoreCodemapPattern(root, options.stateDir);

  if (options.gitHooks === "install") {
    installGitHooks(root);
    console.log(
      "  Installed git hooks (post-commit, post-merge, post-checkout) for background codemap sync",
    );
  }

  await maybeApplyAgentsInitMcp(options, root, home, scope, state);
  saveAgentsInitState(root, state, options.stateDir);

  return true;
}
