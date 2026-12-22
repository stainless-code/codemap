import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
  CODMAP_INIT_MANAGED,
  findCodemapPointerSpans,
  looksLikeLegacyCodemapPointer,
  resolveAgentsTemplateDir,
  resolveBundledAgentMirrorPaths,
} from "./agents-init";
import {
  parseJsonc,
  removeObjectMember,
  removeStringFromArray,
} from "./agents-init-jsonc";
import {
  CODEMAP_MCP_PERMISSION_ALLOW,
  CODEMAP_MCP_SERVER_KEY,
  entryIsCodemapWritten,
} from "./agents-init-mcp";
import {
  AGENTS_INIT_MCP_REGISTRY,
  ALL_AGENTS_INIT_MCP_TARGETS,
  resolveAgentsInitMcpTargets,
  resolveMcpConfigPath,
} from "./agents-init-mcp-registry";
import type { AgentsInitMcpTargetDef } from "./agents-init-mcp-registry";
import { AGENTS_INIT_TARGET_IDS } from "./agents-init-targets";
import type { AgentsInitTarget } from "./agents-init-targets";
import { hooksDirPath, uninstallGitHooks } from "./application/git-hooks";
import { resolveStateDir } from "./application/state-dir";
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface AgentsInitUninstallOptions {
  projectRoot: string;
  targets?: AgentsInitTarget[];
  agents?: AgentsInitTarget[];
  dir?: string;
  all?: boolean;
  homeDir?: string;
}

interface UninstallState {
  failed: boolean;
  removedCount: number;
  deletedAbs: string[];
  reportedLinks: Set<string>;
  root: string;
  homeDir: string;
}

function logRemoved(state: UninstallState, line: string): void {
  state.removedCount++;
  console.log(`  Removed ${line}`);
}

function logKept(label: string, reason: string): void {
  console.log(`  Kept ${label} — ${reason}`);
}

function logFailed(state: UninstallState, label: string, reason: string): void {
  state.failed = true;
  logKept(label, reason);
}

function isMissingPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function lstatMaybe(abs: string): Stats | undefined {
  try {
    return lstatSync(abs);
  } catch (err) {
    if (isMissingPathError(err)) return undefined;
    throw err;
  }
}

function displayRel(root: string, abs: string): string {
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..")) return abs;
  return rel.split(sep).join("/");
}

function pathSegs(s: string): string[] {
  return s.split("/").filter((x) => x.length > 0);
}

type EntryKind = "absent" | "link" | "file" | "other";

function entryKind(abs: string): EntryKind {
  const st = lstatMaybe(abs);
  if (st === undefined) return "absent";
  if (st.isSymbolicLink()) return "link";
  return st.isFile() ? "file" : "other";
}

function gateRegularFile(abs: string, label: string): boolean {
  const kind = entryKind(abs);
  if (kind === "absent") return false;
  if (kind === "link") {
    logKept(label, "it is a link; leaving it alone");
    return false;
  }
  if (kind !== "file") {
    logKept(label, "it is not a file; leaving it alone");
    return false;
  }
  return true;
}

function hasManagedMarkerLine(content: string): boolean {
  return content
    .split(/\r?\n/)
    .some((line) => line.trim() === CODMAP_INIT_MANAGED);
}

function baseFor(state: UninstallState, abs: string): string | undefined {
  if (abs === state.root || abs.startsWith(state.root + sep)) return state.root;
  if (abs === state.homeDir || abs.startsWith(state.homeDir + sep)) {
    return state.homeDir;
  }
  return undefined;
}

function guardNoLinkedAncestor(
  state: UninstallState,
  abs: string,
  label: string,
): boolean {
  const base = baseFor(state, abs);
  if (base === undefined) {
    logKept(
      label,
      "it is outside the project and home folders; leaving it alone",
    );
    return false;
  }
  return !linkedAncestor(state, base, dirname(abs));
}

function deleteCounted(
  state: UninstallState,
  abs: string,
  label: string,
): boolean {
  if (!guardNoLinkedAncestor(state, abs, label)) return false;
  try {
    rmSync(abs);
    state.deletedAbs.push(abs);
    logRemoved(state, label);
    return true;
  } catch (err) {
    logFailed(state, label, `could not remove it (${String(err)})`);
    return false;
  }
}

function linkedAncestor(
  state: UninstallState,
  base: string,
  targetAbs: string,
): boolean {
  const rel = relative(base, targetAbs);
  if (rel === "" || rel.startsWith("..")) return false;
  let cur = base;
  for (const seg of rel.split(sep)) {
    cur = join(cur, seg);
    const st = lstatMaybe(cur);
    if (st?.isSymbolicLink()) {
      if (!state.reportedLinks.has(cur)) {
        state.reportedLinks.add(cur);
        const label =
          base === state.homeDir && state.homeDir !== state.root
            ? `~/${displayRel(base, cur)}`
            : displayRel(base, cur);
        logKept(label, "it is a link; leaving what it points to alone");
      }
      return true;
    }
    if (st === undefined) return false;
  }
  return false;
}

const POINTER_FILES: Partial<Record<AgentsInitTarget, string>> = {
  "claude-md": "CLAUDE.md",
  copilot: ".github/copilot-instructions.md",
  "agents-md": "AGENTS.md",
  "gemini-md": "GEMINI.md",
};

interface PointerStrip {
  next: string;
  removed: number;
  malformed: boolean;
  firstStart: number;
}

function stripPointerSections(content: string): PointerStrip {
  const { spans, broken } = findCodemapPointerSpans(content);
  if (broken) {
    return { next: content, removed: 0, malformed: true, firstStart: -1 };
  }
  let next = content;
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    let delStart = span.start;
    const lineStart = next.lastIndexOf("\n", delStart - 1) + 1;
    if (/^[ \t]*$/.test(next.slice(lineStart, delStart))) {
      delStart = lineStart;
    }
    let delEnd = span.endAfter;
    while (next[delEnd] === " " || next[delEnd] === "\t") delEnd++;
    let consumedBreak = false;
    if (next.startsWith("\r\n", delEnd)) {
      delEnd += 2;
      consumedBreak = true;
    } else if (next[delEnd] === "\n" || next[delEnd] === "\r") {
      delEnd++;
      consumedBreak = true;
    }
    if (consumedBreak && delEnd >= next.length) {
      const before = next.slice(0, delStart);
      const lastBreak = before.match(/(\r\n|\n|\r)$/);
      if (lastBreak !== null) {
        const withoutLast = before.slice(
          0,
          before.length - lastBreak[0].length,
        );
        if (/(\r\n|\n|\r)$/.test(withoutLast)) {
          delStart = before.length - lastBreak[0].length;
        }
      }
    }
    next = next.slice(0, delStart) + next.slice(delEnd);
  }
  return {
    next,
    removed: spans.length,
    malformed: false,
    firstStart: spans[0]?.start ?? -1,
  };
}

function removePointerSection(
  state: UninstallState,
  root: string,
  rel: string,
): void {
  const abs = join(root, ...rel.split("/"));
  if (!gateRegularFile(abs, rel)) return;
  let content: string;
  try {
    content = readFileSync(abs, "utf-8");
  } catch (err) {
    logFailed(state, rel, `could not read it (${String(err)})`);
    return;
  }
  const stripped = stripPointerSections(content);
  if (stripped.malformed) {
    logFailed(
      state,
      rel,
      "its codemap section markers are broken; leaving it alone",
    );
    return;
  }
  if (stripped.removed === 0) {
    // No markers: an old unmarked pointer file codemap wrote before
    // markers existed (the same heuristic install upgrades) goes whole.
    if (looksLikeLegacyCodemapPointer(content)) {
      deleteCounted(state, abs, rel);
    }
    return;
  }
  const onlySection =
    (stripped.firstStart === 0 ||
      (stripped.firstStart === 1 && content.startsWith("\uFEFF"))) &&
    stripped.next.trim() === "";
  if (onlySection) {
    deleteCounted(state, abs, rel);
    return;
  }
  if (!guardNoLinkedAncestor(state, abs, rel)) return;
  try {
    writeFileSync(abs, stripped.next, "utf-8");
    logRemoved(state, `codemap section from ${rel}`);
  } catch (err) {
    logFailed(
      state,
      rel,
      `could not remove its codemap section (${String(err)})`,
    );
  }
}

function removeBundledFiles(
  state: UninstallState,
  root: string,
  includeShared: boolean,
): void {
  if (!includeShared) return;
  const { ruleFiles, skillFiles } = resolveBundledAgentMirrorPaths();
  const templateRoot = resolveAgentsTemplateDir();
  const groups: { kind: string; files: string[] }[] = [
    { kind: "rules", files: ruleFiles },
    { kind: "skills", files: skillFiles },
  ];
  for (const group of groups) {
    const baseAbs = join(root, ".agents", group.kind);
    if (linkedAncestor(state, root, baseAbs)) continue;
    const baseSt = lstatMaybe(baseAbs);
    if (baseSt !== undefined && !baseSt.isDirectory()) {
      logKept(`.agents/${group.kind}`, "it is not a folder; leaving it alone");
      continue;
    }
    for (const rel of group.files) {
      const segs = pathSegs(rel);
      const abs = join(baseAbs, ...segs);
      const label = `.agents/${group.kind}/${rel}`;
      try {
        if (!gateRegularFile(abs, label)) continue;
        const content = readFileSync(abs);
        const templateAbs = join(templateRoot, group.kind, ...segs);
        const unchanged =
          existsSync(templateAbs) && readFileSync(templateAbs).equals(content);
        if (unchanged || hasManagedMarkerLine(content.toString("utf-8"))) {
          deleteCounted(state, abs, label);
        } else {
          logKept(label, "changed since codemap wrote it; leaving it alone");
        }
      } catch (err) {
        logFailed(state, label, `could not remove it (${String(err)})`);
      }
    }
  }
}

const MIRROR_DEST_DIRS: Partial<Record<AgentsInitTarget, string>> = {
  cursor: ".cursor/rules",
  windsurf: ".windsurf/rules",
  continue: ".continue/rules",
  cline: ".clinerules",
  "amazon-q": ".amazonq/rules",
};

function removeRuleMirrors(
  state: UninstallState,
  root: string,
  integrations: AgentsInitTarget[],
): void {
  const { ruleFiles } = resolveBundledAgentMirrorPaths();
  for (const target of integrations) {
    try {
      const destDirRel = MIRROR_DEST_DIRS[target];
      if (destDirRel === undefined) continue;
      const destDirAbs = join(root, ...destDirRel.split("/"));
      if (linkedAncestor(state, root, destDirAbs)) continue;
      const dirSt = lstatMaybe(destDirAbs);
      if (dirSt !== undefined && !dirSt.isDirectory()) {
        logKept(destDirRel, "it is not a folder; leaving it alone");
        continue;
      }
      for (const rel of ruleFiles) {
        const destRel =
          target === "cursor" && rel.endsWith(".md")
            ? `${rel.slice(0, -3)}.mdc`
            : rel;
        const abs = join(destDirAbs, ...pathSegs(destRel));
        const kind = entryKind(abs);
        if (kind === "absent") continue;
        const label = `${destDirRel}/${destRel}`;
        if (kind === "link") {
          let linkText: string;
          try {
            linkText = readlinkSync(abs);
          } catch {
            logKept(label, "could not read its link; leaving it alone");
            continue;
          }
          const expected = resolve(root, ".agents", "rules", ...pathSegs(rel));
          if (resolve(dirname(abs), linkText) === expected) {
            deleteCounted(state, abs, label);
          } else {
            logKept(label, "its link points elsewhere; leaving it alone");
          }
          continue;
        }
        if (!gateRegularFile(abs, label)) continue;
        try {
          if (hasManagedMarkerLine(readFileSync(abs, "utf-8"))) {
            deleteCounted(state, abs, label);
          } else {
            logKept(label, "not marked as codemap-managed; leaving it alone");
          }
        } catch (err) {
          logFailed(state, label, `could not remove it (${String(err)})`);
        }
      }
    } catch (err) {
      logFailed(
        state,
        `${target} rule files`,
        `could not process them (${String(err)})`,
      );
    }
  }
}

/**
 * Write an edited JSONC text back, or delete the file when nothing is left
 * but an empty object. Every byte outside the removed member/entry stays
 * exactly as it was (comments, line endings, indentation included).
 */
function finishEditedJson(
  state: UninstallState,
  abs: string,
  label: string,
  nextText: string,
  removedLine: string,
): boolean {
  let keyCount = -1;
  try {
    const parsed = parseJsonc(nextText);
    keyCount = isPlainObject(parsed) ? Object.keys(parsed).length : -1;
  } catch {
    keyCount = -1;
  }
  if (keyCount === 0) {
    return deleteCounted(state, abs, label);
  }
  if (!guardNoLinkedAncestor(state, abs, label)) return false;
  try {
    writeFileSync(abs, nextText, "utf-8");
    logRemoved(state, removedLine);
    return true;
  } catch (err) {
    logFailed(state, label, `could not write it (${String(err)})`);
    return false;
  }
}

function loadJsonObject(
  state: UninstallState,
  base: string,
  abs: string,
  label: string,
): { parsed: Record<string, unknown>; text: string } | undefined {
  if (linkedAncestor(state, base, dirname(abs))) return undefined;
  if (!gateRegularFile(abs, label)) return undefined;
  let text: string;
  try {
    text = readFileSync(abs, "utf-8");
  } catch (err) {
    logFailed(state, label, `could not read it (${String(err)})`);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    logFailed(state, label, "cannot parse JSON; leaving it alone");
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    logFailed(state, label, "it is not a JSON object; leaving it alone");
    return undefined;
  }
  return { parsed, text };
}

type McpEntryOutcome = "removed" | "absent" | "kept" | "failed";

function removeMcpEntry(
  state: UninstallState,
  def: AgentsInitMcpTargetDef,
  roots: { projectRoot: string; homeDir: string },
): McpEntryOutcome {
  const abs = resolveMcpConfigPath(def, roots);
  const base = def.scope === "user-global" ? roots.homeDir : roots.projectRoot;
  const label =
    def.scope === "user-global"
      ? `~/${def.pathSegments.join("/")}`
      : displayRel(roots.projectRoot, abs);
  const loaded = loadJsonObject(state, base, abs, label);
  if (loaded === undefined) {
    return entryKind(abs) === "absent" ? "absent" : "kept";
  }
  const mapKey = def.format === "vscode-servers" ? "servers" : "mcpServers";
  const map = loaded.parsed[mapKey];
  if (map === undefined) return "absent";
  if (!isPlainObject(map)) {
    logFailed(state, label, `${mapKey} is not a JSON object; leaving it alone`);
    return "failed";
  }
  const entry = map[CODEMAP_MCP_SERVER_KEY];
  if (entry === undefined) return "absent";
  if (
    !entryIsCodemapWritten(entry, {
      amazonQExtras: def.format === "amazon-q-ide",
    })
  ) {
    logKept(
      label,
      "its codemap entry was not written by codemap; leaving it alone",
    );
    return "kept";
  }
  let next: string;
  try {
    next = removeObjectMember(loaded.text, [mapKey, CODEMAP_MCP_SERVER_KEY]);
    // A map left empty by the removal goes too (codemap cannot tell an
    // empty map it created from one that was already empty).
    const reparsed = parseJsonc(next);
    const nextMap = isPlainObject(reparsed) ? reparsed[mapKey] : undefined;
    if (isPlainObject(nextMap) && Object.keys(nextMap).length === 0) {
      next = removeObjectMember(next, [mapKey]);
    }
  } catch (err) {
    logFailed(state, label, `could not edit it (${String(err)})`);
    return "failed";
  }
  return finishEditedJson(
    state,
    abs,
    label,
    next,
    `codemap entry from ${label}`,
  )
    ? "removed"
    : "failed";
}

function removeClaudePermission(state: UninstallState, root: string): void {
  const abs = join(root, ".claude", "settings.json");
  const label = ".claude/settings.json";
  const loaded = loadJsonObject(state, root, abs, label);
  if (loaded === undefined) return;
  const permissions = loaded.parsed.permissions;
  if (permissions === undefined) return;
  if (!isPlainObject(permissions)) {
    logFailed(
      state,
      label,
      "permissions is not a JSON object; leaving it alone",
    );
    return;
  }
  const allow = permissions.allow;
  if (allow === undefined) return;
  if (!Array.isArray(allow)) {
    logFailed(
      state,
      label,
      "permissions.allow is not a list; leaving it alone",
    );
    return;
  }
  if (!allow.includes(CODEMAP_MCP_PERMISSION_ALLOW)) return;
  let next: string;
  try {
    next = removeStringFromArray(
      loaded.text,
      ["permissions", "allow"],
      CODEMAP_MCP_PERMISSION_ALLOW,
    );
    const dropMemberIfEmpty = (path: string[]): void => {
      let node: unknown = parseJsonc(next);
      for (const seg of path) {
        node = isPlainObject(node) ? node[seg] : undefined;
      }
      const empty =
        (isPlainObject(node) && Object.keys(node).length === 0) ||
        (Array.isArray(node) && node.length === 0);
      if (empty) {
        next = removeObjectMember(next, path);
      }
    };
    dropMemberIfEmpty(["permissions", "allow"]);
    dropMemberIfEmpty(["permissions"]);
  } catch (err) {
    logFailed(state, label, `could not edit it (${String(err)})`);
    return;
  }
  finishEditedJson(
    state,
    abs,
    label,
    next,
    `${CODEMAP_MCP_PERMISSION_ALLOW} from ${label}`,
  );
}

function removeGitHookBlocks(
  state: UninstallState,
  root: string,
  includeShared: boolean,
): void {
  if (!includeShared) return;
  // The shared remover follows the folder Git names and skips linked hook
  // files itself; git failures other than "not a repository" are named.
  try {
    hooksDirPath(root);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/not a git repository/.test(message)) {
      linkedAncestor(state, root, join(root, ".git", "hooks"));
      return;
    }
    logFailed(
      state,
      ".git/hooks",
      `could not look up the git hooks folder (${message}); leaving any codemap blocks alone`,
    );
    return;
  }
  let result: ReturnType<typeof uninstallGitHooks>;
  try {
    result = uninstallGitHooks(root);
  } catch (err) {
    logFailed(
      state,
      ".git/hooks",
      `could not remove its codemap blocks (${String(err)})`,
    );
    return;
  }
  for (const cleaned of result.cleaned) {
    logRemoved(state, `codemap block from ${displayRel(root, cleaned)}`);
  }
  for (const skipped of result.skippedLinks) {
    logKept(
      displayRel(root, skipped),
      "it is a link; leaving what it points to alone",
    );
  }
  if (result.sharedHooksDir !== undefined && result.cleaned.length > 0) {
    logKept(
      displayRel(root, result.sharedHooksDir),
      "shared hooks folder of this repository; the removal above applies to all its worktrees",
    );
  }
  for (const manual of result.manualCleanup) {
    logKept(
      displayRel(root, manual),
      "Husky owns this hook file; remove the codemap block by hand",
    );
  }
  for (const skipped of result.skippedOutside) {
    logKept(
      displayRel(root, skipped),
      "hooks folder outside the project; left untouched",
    );
  }
  for (const broken of result.broken) {
    const brokenMatch =
      /^Codemap: (.+) is broken \((.*)\); left unchanged\.$/.exec(broken);
    const failedMatch =
      /^Codemap: (.+) could not be cleaned \((.*)\); left unchanged\.$/.exec(
        broken,
      );
    if (brokenMatch?.[1] !== undefined) {
      logFailed(
        state,
        displayRel(root, brokenMatch[1]),
        `its codemap block markers are broken (${brokenMatch[2] ?? ""}); leaving it alone`,
      );
    } else if (failedMatch?.[1] !== undefined) {
      logFailed(
        state,
        displayRel(root, failedMatch[1]),
        `could not be cleaned (${failedMatch[2] ?? ""}); leaving it alone`,
      );
    } else {
      logFailed(state, ".git/hooks", broken);
    }
  }
}

const KNOWN_EMPTY_FOLDERS = new Set(
  ".agents,.agents/rules,.agents/skills,.agents/skills/codemap,.cursor,.cursor/rules,.windsurf,.windsurf/rules,.continue,.continue/rules,.continue/mcpServers,.cline,.clinerules,.amazonq,.amazonq/rules,.gemini,.vscode,.github,.claude".split(
    ",",
  ),
);

function removeEmptyFolders(
  state: UninstallState,
  root: string,
  homeDir: string,
): void {
  const candidates = new Map<string, string>();
  const collect = (
    base: string,
    deletedAbs: string,
    known: ReadonlySet<string>,
    prefix: string,
  ): void => {
    let cur = dirname(deletedAbs);
    for (;;) {
      const rel = displayRel(base, cur);
      if (rel === cur || rel === "." || rel === "") return;
      if (known.has(rel)) candidates.set(cur, `${prefix}${rel}`);
      const parent = dirname(cur);
      if (parent === cur) return;
      cur = parent;
    }
  };
  const homeFolders = new Set([".codeium", ".codeium/windsurf"]);
  for (const deletedAbs of state.deletedAbs) {
    collect(root, deletedAbs, KNOWN_EMPTY_FOLDERS, "");
    collect(homeDir, deletedAbs, homeFolders, "~/");
  }
  const ordered = [...candidates.entries()].sort(
    (a, b) => b[1].split("/").length - a[1].split("/").length,
  );
  for (const [abs, label] of ordered) {
    try {
      const base = baseFor(state, abs);
      if (base === undefined) {
        logKept(
          label,
          "it is outside the project and home folders; leaving it alone",
        );
        continue;
      }
      if (linkedAncestor(state, base, abs)) continue;
      const st = lstatMaybe(abs);
      if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) {
        continue;
      }
      let entries: string[];
      try {
        entries = readdirSync(abs);
      } catch (err) {
        if (!isMissingPathError(err)) {
          logFailed(state, label, `could not read it (${String(err)})`);
        }
        continue;
      }
      if (entries.length > 0) continue;
      try {
        rmdirSync(abs);
        logRemoved(state, `empty folder ${label}`);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          code !== "ENOTEMPTY" &&
          code !== "EEXIST" &&
          !isMissingPathError(err)
        ) {
          logFailed(state, label, `could not remove it (${String(err)})`);
        }
        continue;
      }
    } catch (err) {
      logFailed(state, label, `could not process it (${String(err)})`);
    }
  }
}

function claudePermissionPresent(root: string): boolean {
  const abs = join(root, ".claude", "settings.json");
  try {
    const parsed = parseJsonc(readFileSync(abs, "utf-8"));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.permissions)) {
      return false;
    }
    const allow = parsed.permissions.allow;
    return Array.isArray(allow) && allow.includes(CODEMAP_MCP_PERMISSION_ALLOW);
  } catch {
    return false;
  }
}

function windsurfHasCodemapEntry(homeDir: string): boolean {
  const abs = join(homeDir, ".codeium", "windsurf", "mcp_config.json");
  let text: string;
  try {
    text = readFileSync(abs, "utf-8");
  } catch {
    return false;
  }
  try {
    const parsed = parseJsonc(text);
    const servers = isPlainObject(parsed) ? parsed.mcpServers : undefined;
    if (!isPlainObject(servers)) return false;
    return entryIsCodemapWritten(servers[CODEMAP_MCP_SERVER_KEY]);
  } catch {
    return false;
  }
}

export function runAgentsInitUninstall(
  options: AgentsInitUninstallOptions,
): boolean {
  const root =
    options.dir !== undefined && options.dir !== ""
      ? resolve(options.dir)
      : resolve(options.projectRoot);
  if (options.dir !== undefined && options.dir !== "") {
    let isDir = false;
    try {
      isDir = statSync(root).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      console.log(
        `  Failed ${root}: --dir does not name an existing folder; nothing was removed`,
      );
      return false;
    }
  }
  const homeDir = resolve(options.homeDir ?? homedir());
  const explicit: AgentsInitTarget[] = [];
  for (const t of [...(options.targets ?? []), ...(options.agents ?? [])]) {
    if (!explicit.includes(t)) explicit.push(t);
  }
  const scoped = options.all === true || explicit.length > 0;
  const includeShared = !scoped || options.all === true;
  const integrations: AgentsInitTarget[] =
    scoped && options.all !== true ? explicit : [...AGENTS_INIT_TARGET_IDS];
  const mcpTargets =
    options.all === true
      ? [...ALL_AGENTS_INIT_MCP_TARGETS]
      : scoped
        ? resolveAgentsInitMcpTargets(explicit)
        : AGENTS_INIT_MCP_REGISTRY.filter(
            (def) => def.scope !== "user-global",
          ).map((def) => def.id);
  const state: UninstallState = {
    failed: false,
    removedCount: 0,
    deletedAbs: [],
    reportedLinks: new Set(),
    root,
    homeDir,
  };
  const step = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch (err) {
      state.failed = true;
      console.log(`  Kept — could not finish one step (${String(err)})`);
      return undefined;
    }
  };

  step(() => removeRuleMirrors(state, root, integrations));
  for (const target of integrations) {
    const rel = POINTER_FILES[target];
    if (rel === undefined) continue;
    if (rel.startsWith(".github/")) {
      if (linkedAncestor(state, root, join(root, ".github"))) continue;
    }
    step(() => removePointerSection(state, root, rel));
  }
  step(() => removeBundledFiles(state, root, includeShared));
  if (scoped && options.all !== true) {
    logKept(
      "shared .agents/ files and git hooks",
      "they serve every agent; an unscoped uninstall removes them",
    );
  }
  for (const id of mcpTargets) {
    const def = AGENTS_INIT_MCP_REGISTRY.find((d) => d.id === id);
    if (def === undefined) continue;
    const outcome: McpEntryOutcome =
      step(() => removeMcpEntry(state, def, { projectRoot: root, homeDir })) ??
      "failed";
    if (id === "claude-code") {
      if (outcome === "kept" || outcome === "failed") {
        if (claudePermissionPresent(root)) {
          logKept(
            ".claude/settings.json",
            "the codemap entry in .mcp.json was not removed; leaving its permission alone",
          );
        }
      } else {
        step(() => removeClaudePermission(state, root));
      }
    }
  }
  if (!mcpTargets.includes("windsurf")) {
    step(() => {
      if (windsurfHasCodemapEntry(homeDir)) {
        logKept(
          "~/.codeium/windsurf/mcp_config.json codemap entry",
          "user-global config; remove it with --all or --agent windsurf",
        );
      }
    });
  }
  step(() => removeGitHookBlocks(state, root, includeShared));
  step(() => removeEmptyFolders(state, root, homeDir));

  const stateDir = resolveStateDir({
    root,
    env: process.env.CODEMAP_STATE_DIR,
  });
  if (lstatMaybe(stateDir)?.isDirectory()) {
    logKept(
      `${displayRel(root, stateDir)}/`,
      "the codemap index — delete the folder yourself if you want it gone",
    );
  }
  if (state.removedCount === 0 && !state.failed) {
    console.log("  Nothing to remove.");
  }
  return !state.failed;
}
