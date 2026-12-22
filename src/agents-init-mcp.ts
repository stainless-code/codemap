import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import {
  DEFAULT_AGENTS_INIT_MCP_TARGETS,
  getAgentsInitMcpTargetDef,
  mcpHostDirSegments,
  resolveMcpConfigPath,
} from "./agents-init-mcp-registry";
import type {
  AgentsInitMcpTarget,
  AgentsInitMcpTargetDef,
  McpConfigFormat,
} from "./agents-init-mcp-registry";
import {
  buildCodemapMcpSpawn,
  formatCodemapExec,
  resolveCodemapCliInvocation,
} from "./codemap-invocation";
import type { ResolvedCodemapInvocation } from "./codemap-invocation";

/** MCP server key in Cursor / Claude / Windsurf `mcpServers` maps and VS Code `servers`. */
export const CODEMAP_MCP_SERVER_KEY = "codemap";

/** Claude Code permission pattern for all codemap MCP tools. */
export const CODEMAP_MCP_PERMISSION_ALLOW = "mcp__codemap__*";

export interface McpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Amazon Q IDE `default.json` stdio transport. */
  transportType?: string;
  disabled?: boolean;
  timeout?: number;
}

export interface McpServersFile {
  mcpServers?: Record<string, McpServerEntry>;
  [key: string]: unknown;
}

export interface VsCodeMcpFile {
  servers?: Record<string, McpServerEntry & { type?: string }>;
  inputs?: unknown[];
  [key: string]: unknown;
}

export interface ClaudeSettingsFile {
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
}

/** Host-specific codemap MCP entry (workspace-root arg, Amazon Q IDE transport fields, …). */
export function buildMcpServerEntryForDef(
  def: Pick<AgentsInitMcpTargetDef, "format" | "workspaceRootArg">,
  invocation: ResolvedCodemapInvocation,
): McpServerEntry {
  const base = buildCodemapMcpSpawn(invocation, def.workspaceRootArg === true);
  if (def.format === "amazon-q-ide") {
    return {
      ...base,
      transportType: "stdio",
      disabled: false,
      timeout: 60,
    };
  }
  return base;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function entriesEqual(a: McpServerEntry, b: McpServerEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Validate top-level file + optional `mcpServers` map before merge. */
export function normalizeExistingMcpServersFile(
  parsed: unknown,
  opts: { label: string },
): { existing: McpServersFile } {
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Codemap: ${opts.label} is not a JSON object — fix JSON manually, then re-run init --mcp --write.`,
    );
  }
  const file = parsed as McpServersFile & Record<string, unknown>;
  const ms = file.mcpServers;
  if (
    ms !== undefined &&
    (ms === null || typeof ms !== "object" || Array.isArray(ms))
  ) {
    throw new Error(
      `Codemap: ${opts.label} mcpServers must be a JSON object — fix manually, then re-run init --mcp --write.`,
    );
  }
  return { existing: file };
}

/** Validate top-level file + optional VS Code `servers` map before merge. */
export function normalizeExistingVsCodeMcpFile(
  parsed: unknown,
  opts: { label: string },
): { existing: VsCodeMcpFile } {
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Codemap: ${opts.label} is not a JSON object — fix JSON manually, then re-run init --mcp --write.`,
    );
  }
  const file = parsed as VsCodeMcpFile & Record<string, unknown>;
  const servers = file.servers;
  if (
    servers !== undefined &&
    (servers === null || typeof servers !== "object" || Array.isArray(servers))
  ) {
    throw new Error(
      `Codemap: ${opts.label} servers must be a JSON object — fix manually, then re-run init --mcp --write.`,
    );
  }
  return { existing: file };
}

export function mergeCodemapMcpServer(
  existing: McpServersFile,
  entry: McpServerEntry,
): McpServersFile {
  const prior = existing.mcpServers ?? {};
  return {
    ...existing,
    mcpServers: {
      ...prior,
      [CODEMAP_MCP_SERVER_KEY]: entry,
    },
  };
}

export function mergeCodemapVsCodeServer(
  existing: VsCodeMcpFile,
  entry: McpServerEntry,
): VsCodeMcpFile {
  const prior = existing.servers ?? {};
  return {
    ...existing,
    servers: {
      ...prior,
      [CODEMAP_MCP_SERVER_KEY]: { type: "stdio", ...entry },
    },
  };
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8")) as unknown;
}

function writeJsonIfChanged(path: string, value: unknown, label: string): void {
  const next = stableJson(value);
  if (existsSync(path) && readFileSync(path, "utf-8") === next) {
    console.log(`  ${label} already up to date`);
    return;
  }
  writeFileSync(path, next, "utf-8");
  console.log(`  Wrote ${label}`);
}

/** Post-write check — mirrors TanStack Intent's verify-before-success pattern. */
export function verifyCodemapMcpServersFile(opts: {
  path: string;
  label: string;
  expectedEntry: McpServerEntry;
}): void {
  if (!existsSync(opts.path)) {
    throw new Error(`Codemap: ${opts.label} was not written (${opts.path})`);
  }
  let parsed: unknown;
  try {
    parsed = readJsonFile(opts.path);
  } catch (err) {
    throw new Error(
      `Codemap: ${opts.label} is not valid JSON after write (${String(err)})`,
      { cause: err },
    );
  }
  const normalized = normalizeExistingMcpServersFile(parsed, {
    label: opts.label,
  });
  const written = normalized.existing.mcpServers?.[CODEMAP_MCP_SERVER_KEY];
  if (written === undefined) {
    throw new Error(
      `Codemap: ${opts.label} missing ${CODEMAP_MCP_SERVER_KEY} entry after write`,
    );
  }
  if (!entriesEqual(written, opts.expectedEntry)) {
    throw new Error(
      `Codemap: ${opts.label} codemap entry mismatch after write`,
    );
  }
}

export function verifyCodemapVsCodeMcpFile(opts: {
  path: string;
  label: string;
  expectedEntry: McpServerEntry;
}): void {
  if (!existsSync(opts.path)) {
    throw new Error(`Codemap: ${opts.label} was not written (${opts.path})`);
  }
  let parsed: unknown;
  try {
    parsed = readJsonFile(opts.path);
  } catch (err) {
    throw new Error(
      `Codemap: ${opts.label} is not valid JSON after write (${String(err)})`,
      { cause: err },
    );
  }
  const normalized = normalizeExistingVsCodeMcpFile(parsed, {
    label: opts.label,
  });
  const written = normalized.existing.servers?.[CODEMAP_MCP_SERVER_KEY];
  const expected = { type: "stdio" as const, ...opts.expectedEntry };
  if (written === undefined) {
    throw new Error(
      `Codemap: ${opts.label} missing ${CODEMAP_MCP_SERVER_KEY} entry after write`,
    );
  }
  if (
    written.type !== expected.type ||
    !entriesEqual(
      { command: written.command, args: written.args, env: written.env },
      {
        command: expected.command,
        args: expected.args,
        env: expected.env,
      },
    )
  ) {
    throw new Error(
      `Codemap: ${opts.label} codemap entry mismatch after write`,
    );
  }
}

export function verifyClaudeCodemapPermissions(opts: {
  path: string;
  label: string;
}): void {
  if (!existsSync(opts.path)) {
    throw new Error(`Codemap: ${opts.label} was not written (${opts.path})`);
  }
  let parsed: unknown;
  try {
    parsed = readJsonFile(opts.path);
  } catch (err) {
    throw new Error(
      `Codemap: ${opts.label} is not valid JSON after write (${String(err)})`,
      { cause: err },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Codemap: ${opts.label} is not a JSON object after write`);
  }
  const allow = (parsed as ClaudeSettingsFile).permissions?.allow;
  if (!Array.isArray(allow) || !allow.includes(CODEMAP_MCP_PERMISSION_ALLOW)) {
    throw new Error(
      `Codemap: ${opts.label} missing ${CODEMAP_MCP_PERMISSION_ALLOW} after write`,
    );
  }
}

/**
 * Merge the codemap MCP server into a JSON file with top-level `mcpServers`.
 * Preserves unrelated servers; replaces only the `codemap` entry.
 */
export function upsertMcpServersFile(opts: {
  path: string;
  label: string;
  entry: McpServerEntry;
}): void {
  mkdirSync(dirname(opts.path), { recursive: true });
  let existing: McpServersFile = {};
  if (existsSync(opts.path)) {
    try {
      const parsed = readJsonFile(opts.path);
      const normalized = normalizeExistingMcpServersFile(parsed, {
        label: opts.label,
      });
      existing = normalized.existing;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Codemap:")) {
        throw err;
      }
      throw new Error(
        `Codemap: could not parse ${opts.label} — fix JSON manually, then re-run init --mcp --write (${String(err)})`,
        { cause: err },
      );
    }
  }
  const merged = mergeCodemapMcpServer(existing, opts.entry);
  writeJsonIfChanged(opts.path, merged, opts.label);
  verifyCodemapMcpServersFile({
    path: opts.path,
    label: opts.label,
    expectedEntry: opts.entry,
  });
}

/** Merge codemap into VS Code / Copilot `.vscode/mcp.json` (`servers` key). */
export function upsertVsCodeMcpFile(opts: {
  path: string;
  label: string;
  entry: McpServerEntry;
}): void {
  mkdirSync(dirname(opts.path), { recursive: true });
  let existing: VsCodeMcpFile = {};
  if (existsSync(opts.path)) {
    try {
      const parsed = readJsonFile(opts.path);
      const normalized = normalizeExistingVsCodeMcpFile(parsed, {
        label: opts.label,
      });
      existing = normalized.existing;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Codemap:")) {
        throw err;
      }
      throw new Error(
        `Codemap: could not parse ${opts.label} — fix JSON manually, then re-run init --mcp --write (${String(err)})`,
        { cause: err },
      );
    }
  }
  writeJsonIfChanged(
    opts.path,
    mergeCodemapVsCodeServer(existing, opts.entry),
    opts.label,
  );
  verifyCodemapVsCodeMcpFile({
    path: opts.path,
    label: opts.label,
    expectedEntry: opts.entry,
  });
}

export function mergeClaudeCodemapPermissions(
  existing: ClaudeSettingsFile,
): ClaudeSettingsFile {
  const existingAllow = existing.permissions?.allow;
  const allow = Array.isArray(existingAllow)
    ? existingAllow.filter((x): x is string => typeof x === "string")
    : [];
  if (!allow.includes(CODEMAP_MCP_PERMISSION_ALLOW)) {
    allow.push(CODEMAP_MCP_PERMISSION_ALLOW);
  }
  return {
    ...existing,
    permissions: {
      ...existing.permissions,
      allow,
    },
  };
}

export function upsertClaudeSettingsPermissions(opts: {
  projectRoot: string;
  force: boolean;
}): void {
  const path = join(opts.projectRoot, ".claude", "settings.json");
  const label = ".claude/settings.json (Codemap MCP permissions)";
  if (foreignSymlinkOnPath(opts.projectRoot, path) !== null) {
    console.log(`  Kept ${label} — symlink on the path; skipping`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  let existing: ClaudeSettingsFile = {};
  if (existsSync(path)) {
    try {
      const parsed = readJsonFile(path);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        const candidate = parsed as ClaudeSettingsFile;
        const allow = candidate.permissions?.allow;
        if (
          allow !== undefined &&
          (!Array.isArray(allow) || allow.some((x) => typeof x !== "string"))
        ) {
          if (!opts.force) {
            throw new Error(
              "Codemap: .claude/settings.json permissions.allow must be a string[] — use --force to coerce invalid entries.",
            );
          }
          existing = {
            ...candidate,
            permissions: {
              ...candidate.permissions,
              allow: Array.isArray(allow)
                ? allow.filter((x): x is string => typeof x === "string")
                : [],
            },
          };
        } else {
          existing = candidate;
        }
      } else {
        throw new Error(
          "Codemap: .claude/settings.json is not a JSON object — fix JSON manually, then re-run init --mcp --write.",
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Codemap:")) {
        throw err;
      }
      throw new Error(
        `Codemap: could not parse .claude/settings.json — fix JSON manually, then re-run init --mcp --write (${String(err)})`,
        { cause: err },
      );
    }
  }
  writeJsonIfChanged(path, mergeClaudeCodemapPermissions(existing), label);
  verifyClaudeCodemapPermissions({ path, label });
}

export function foreignSymlinkOnPath(
  root: string,
  absPath: string,
  allowMirrorLink = false,
): string | null {
  const rel = relative(root, absPath);
  if (rel === "" || rel.startsWith("..")) return null;
  let cur = root;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    let isLink = false;
    try {
      isLink = lstatSync(cur).isSymbolicLink();
    } catch {
      return null;
    }
    if (!isLink) continue;
    if (allowMirrorLink && cur === absPath) {
      try {
        const resolved = resolve(dirname(cur), readlinkSync(cur));
        const rulesDir = join(root, ".agents", "rules");
        const back = relative(rulesDir, resolved);
        if (back !== "" && !back.startsWith("..")) continue;
      } catch {
        return cur;
      }
    }
    return cur;
  }
  return null;
}

export function directoryHasEntries(path: string): boolean {
  try {
    return existsSync(path) && readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

export interface McpDetectResult {
  detected: boolean;
  reason: string;
}

export function detectMcpTarget(
  def: AgentsInitMcpTargetDef,
  roots: { projectRoot: string; homeDir: string },
): McpDetectResult {
  const path = resolveMcpConfigPath(def, roots);
  const base = def.scope === "user-global" ? roots.homeDir : roots.projectRoot;
  const hostDir = join(base, ...mcpHostDirSegments(def));
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = readJsonFile(path);
    } catch {
      return { detected: false, reason: "config exists but cannot be parsed" };
    }
    if (isPlainObject(parsed)) {
      const map =
        def.format === "vscode-servers"
          ? (parsed as VsCodeMcpFile).servers
          : (parsed as McpServersFile).mcpServers;
      if (isPlainObject(map) && Object.keys(map).length > 0) {
        return { detected: true, reason: "existing MCP config" };
      }
    }
    return { detected: false, reason: "config has no MCP servers" };
  }
  return directoryHasEntries(hostDir)
    ? { detected: true, reason: "host directory is non-empty" }
    : { detected: false, reason: "no existing setup" };
}

export type CodemapMcpEntryState =
  | { state: "absent" }
  | { state: "unparseable"; detail: string }
  | {
      state: "present";
      entry: (McpServerEntry & { type?: string }) | undefined;
    };

export function readCodemapMcpEntry(
  path: string,
  format: McpConfigFormat,
): CodemapMcpEntryState {
  if (!existsSync(path)) return { state: "absent" };
  let parsed: unknown;
  try {
    parsed = readJsonFile(path);
  } catch (err) {
    return { state: "unparseable", detail: String(err) };
  }
  if (!isPlainObject(parsed)) {
    return { state: "unparseable", detail: "top level is not a JSON object" };
  }
  const key = format === "vscode-servers" ? "servers" : "mcpServers";
  const map = parsed[key];
  if (!isPlainObject(map)) return { state: "present", entry: undefined };
  return {
    state: "present",
    entry: map[CODEMAP_MCP_SERVER_KEY] as
      | (McpServerEntry & { type?: string })
      | undefined,
  };
}

export type RemoveCodemapMcpResult =
  | { status: "removed" | "deleted" | "absent"; detail: string }
  | { status: "kept"; detail: string };

function isCodemapEntryCommand(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  const command = entry.command;
  if (typeof command === "string" && command.includes("codemap")) return true;
  const args = entry.args;
  return (
    Array.isArray(args) &&
    args.some((a) => typeof a === "string" && a.includes("codemap"))
  );
}

function removeKeyFromMcpFile(opts: {
  path: string;
  label: string;
  format: McpConfigFormat;
}): RemoveCodemapMcpResult {
  if (!existsSync(opts.path)) {
    return { status: "absent", detail: "no MCP config file" };
  }
  let parsed: unknown;
  try {
    parsed = readJsonFile(opts.path);
  } catch {
    return {
      status: "kept",
      detail: `${opts.label} is not plain JSON (comments or syntax) — kept unchanged`,
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      status: "kept",
      detail: `${opts.label} is not a JSON object — kept unchanged`,
    };
  }
  const mapKey = opts.format === "vscode-servers" ? "servers" : "mcpServers";
  const map = parsed[mapKey];
  if (
    map === undefined ||
    (isPlainObject(map) && !(CODEMAP_MCP_SERVER_KEY in map))
  ) {
    return { status: "absent", detail: "no codemap entry" };
  }
  if (!isPlainObject(map)) {
    return {
      status: "kept",
      detail: `${opts.label} ${mapKey} is not a JSON object — kept unchanged`,
    };
  }
  if (!isCodemapEntryCommand(map[CODEMAP_MCP_SERVER_KEY])) {
    return {
      status: "kept",
      detail: `${opts.label} codemap entry runs a different command — kept unchanged`,
    };
  }
  const nextMap = { ...map };
  delete nextMap[CODEMAP_MCP_SERVER_KEY];
  const next: Record<string, unknown> = { ...parsed };
  if (Object.keys(nextMap).length === 0) {
    delete next[mapKey];
  } else {
    next[mapKey] = nextMap;
  }
  if (Object.keys(next).length === 0) {
    rmSync(opts.path, { force: true });
    return {
      status: "deleted",
      detail: `${opts.label} removed (codemap was its only entry)`,
    };
  }
  writeFileSync(opts.path, stableJson(next), "utf-8");
  return { status: "removed", detail: `${opts.label}: codemap entry removed` };
}

export function removeCodemapMcpEntry(opts: {
  projectRoot: string;
  homeDir?: string | undefined;
  target: AgentsInitMcpTarget;
}): RemoveCodemapMcpResult[] {
  const def = getAgentsInitMcpTargetDef(opts.target);
  const roots = {
    projectRoot: opts.projectRoot,
    homeDir: opts.homeDir ?? homedir(),
  };
  const configPath = resolveMcpConfigPath(def, roots);
  const base = def.scope === "user-global" ? roots.homeDir : roots.projectRoot;
  const results = [
    foreignSymlinkOnPath(base, configPath) !== null
      ? {
          status: "kept" as const,
          detail: `${def.label} is behind a symlink — kept unchanged`,
        }
      : removeKeyFromMcpFile({
          path: configPath,
          label: def.label,
          format: def.format,
        }),
  ];
  if (opts.target === "claude-code") {
    results.push(removeClaudeCodemapPermission(opts.projectRoot));
  }
  return results;
}

export function removeClaudeCodemapPermission(
  projectRoot: string,
): RemoveCodemapMcpResult {
  const path = join(projectRoot, ".claude", "settings.json");
  const label = ".claude/settings.json (Codemap MCP permissions)";
  if (foreignSymlinkOnPath(projectRoot, path) !== null) {
    return {
      status: "kept",
      detail: `${label} is behind a symlink — kept unchanged`,
    };
  }
  if (!existsSync(path)) {
    return { status: "absent", detail: "no Claude settings file" };
  }
  let parsed: unknown;
  try {
    parsed = readJsonFile(path);
  } catch {
    return {
      status: "kept",
      detail: `${label} is not plain JSON — kept unchanged`,
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      status: "kept",
      detail: `${label} is not a JSON object — kept unchanged`,
    };
  }
  const file = parsed as ClaudeSettingsFile & Record<string, unknown>;
  const allow = file.permissions?.allow;
  if (!Array.isArray(allow) || !allow.includes(CODEMAP_MCP_PERMISSION_ALLOW)) {
    return { status: "absent", detail: "no codemap permission" };
  }
  const nextAllow = allow.filter((x) => x !== CODEMAP_MCP_PERMISSION_ALLOW);
  const nextPerms: Record<string, unknown> = { ...file.permissions };
  if (nextAllow.length === 0) {
    delete nextPerms.allow;
  } else {
    nextPerms.allow = nextAllow;
  }
  const next: Record<string, unknown> = { ...file };
  if (Object.keys(nextPerms).length === 0) {
    delete next.permissions;
  } else {
    next.permissions = nextPerms;
  }
  if (Object.keys(next).length === 0) {
    rmSync(path, { force: true });
    return { status: "deleted", detail: `${label} removed` };
  }
  writeFileSync(path, stableJson(next), "utf-8");
  return { status: "removed", detail: `${label}: codemap permission removed` };
}

export async function printAgentsInitMcp(opts: {
  projectRoot: string;
  targets?: AgentsInitMcpTarget[] | undefined;
  homeDir?: string | undefined;
}): Promise<void> {
  const targets = opts.targets ?? [...DEFAULT_AGENTS_INIT_MCP_TARGETS];
  if (targets.length === 0) {
    console.log(
      "  Skipped MCP config — no MCP-capable integrations in selection.",
    );
    return;
  }
  const invocation = await resolveCodemapCliInvocation({
    projectRoot: opts.projectRoot,
  });
  console.log(
    `  MCP CLI: ${formatCodemapExec(invocation)} (${invocation.installMethod})`,
  );
  console.log(
    "  MCP config (not written — re-run with --mcp --write to write):",
  );
  for (const id of targets) {
    const def = getAgentsInitMcpTargetDef(id);
    const entry = buildMcpServerEntryForDef(def, invocation);
    const preview =
      def.format === "vscode-servers"
        ? { servers: { [CODEMAP_MCP_SERVER_KEY]: { type: "stdio", ...entry } } }
        : { mcpServers: { [CODEMAP_MCP_SERVER_KEY]: entry } };
    console.log(`  ${def.label}:`);
    for (const line of JSON.stringify(preview, null, 2).split("\n")) {
      console.log(`    ${line}`);
    }
    if (id === "claude-code") {
      console.log(
        `    plus .claude/settings.json permissions.allow += ${CODEMAP_MCP_PERMISSION_ALLOW}`,
      );
    }
    if (def.postWriteNote !== undefined) {
      console.log(`  Note: ${def.postWriteNote}`);
    }
  }
}

export interface ApplyAgentsInitMcpOptions {
  projectRoot: string;
  force?: boolean | undefined;
  targets?: AgentsInitMcpTarget[] | undefined;
  /** Defaults to `os.homedir()` for user-global MCP configs. */
  homeDir?: string | undefined;
  /** When false, print the config instead of writing it. Defaults to true. */
  write?: boolean | undefined;
}

/**
 * Write MCP config for selected integrations. Cursor and VS Code get
 * `${workspaceFolder}` root injection; other cwd-based clients omit `--root`.
 */
export async function applyAgentsInitMcp(
  opts: ApplyAgentsInitMcpOptions,
): Promise<void> {
  if (opts.write === false) {
    await printAgentsInitMcp({
      projectRoot: opts.projectRoot,
      targets: opts.targets,
      homeDir: opts.homeDir,
    });
    return;
  }
  const targets = opts.targets ?? [...DEFAULT_AGENTS_INIT_MCP_TARGETS];
  if (targets.length === 0) {
    console.log(
      "  Skipped MCP config — no MCP-capable integrations in selection.",
    );
    return;
  }
  const force = opts.force === true;
  const roots = {
    projectRoot: opts.projectRoot,
    homeDir: opts.homeDir ?? homedir(),
  };
  const invocation = await resolveCodemapCliInvocation({
    projectRoot: opts.projectRoot,
  });
  console.log(
    `  MCP CLI: ${formatCodemapExec(invocation)} (${invocation.installMethod})`,
  );

  for (const id of targets) {
    const def = getAgentsInitMcpTargetDef(id);
    const entry = buildMcpServerEntryForDef(def, invocation);
    const path = resolveMcpConfigPath(def, roots);
    const base =
      def.scope === "user-global" ? roots.homeDir : roots.projectRoot;
    if (foreignSymlinkOnPath(base, path) !== null) {
      console.log(`  Kept ${def.label} — symlink on the path; skipping`);
      continue;
    }

    if (def.format === "vscode-servers") {
      upsertVsCodeMcpFile({
        path,
        label: def.label,
        entry,
      });
    } else {
      upsertMcpServersFile({
        path,
        label: def.label,
        entry,
      });
    }

    if (id === "claude-code") {
      upsertClaudeSettingsPermissions({
        projectRoot: opts.projectRoot,
        force,
      });
    }

    if (def.postWriteNote !== undefined) {
      console.log(`  Note: ${def.postWriteNote}`);
    }
  }
}
