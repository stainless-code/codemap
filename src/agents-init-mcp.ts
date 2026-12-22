import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import {
  appendToStringArray,
  parseJsonc,
  setObjectMember,
} from "./agents-init-jsonc";
import {
  DEFAULT_AGENTS_INIT_MCP_TARGETS,
  getAgentsInitMcpTargetDef,
  resolveMcpConfigPath,
} from "./agents-init-mcp-registry";
import type {
  AgentsInitMcpTarget,
  AgentsInitMcpTargetDef,
} from "./agents-init-mcp-registry";
import {
  buildCodemapMcpSpawn,
  formatCodemapExec,
  resolveCodemapCliInvocation,
} from "./codemap-invocation";
import type {
  CodemapInvocationMode,
  ResolvedCodemapInvocation,
} from "./codemap-invocation";
import { canonicalFsPath, isWithinProjectRoot } from "./path-containment";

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

/** Order-insensitive deep equality for comparing a stored entry with ours. */
function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalValue).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalValue(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return canonicalValue(a) === canonicalValue(b);
}

const MAX_LINK_HOPS = 10;

function isSymbolicLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * On POSIX, `linked/../x` starts in the folder that `linked` points to, so the
 * system resolves the parent. Windows drops `linked/..` from the text first.
 */
function linkTarget(link: string): string {
  if (process.platform === "win32") {
    return resolve(dirname(link), readlinkSync(link));
  }
  const to = readlinkSync(link);
  const raw = isAbsolute(to) ? to : `${dirname(link)}${sep}${to}`;
  const slash = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf(sep));
  try {
    return join(
      realpathSync.native(raw.slice(0, slash) || sep),
      raw.slice(slash + 1),
    );
  } catch {
    return resolve(raw);
  }
}

/**
 * Refuse when the real target of `path` lies outside `boundaryRoot` (the
 * project, or the home directory for user-global configs). Real paths are
 * compared on both sides (`canonicalFsPath` resolves linked parent folders
 * and, for a file that does not exist yet, its nearest existing parent), so
 * linked folders, link chains and a boundary reached through a link are all
 * judged by where the write would really land. Links that stay inside keep
 * working.
 */
export function assertNoOutsideSymlink(
  path: string,
  boundaryRoot: string,
  label: string,
): void {
  let target = resolve(path);
  // Follow a link chain hop by hop first: canonicalFsPath alone stops at a
  // broken final link, whose target may still be outside.
  for (let hop = 0; isSymbolicLink(target); hop++) {
    if (hop === MAX_LINK_HOPS) {
      throw new Error(
        `Codemap: ${label} (${path}) goes through more than ${MAX_LINK_HOPS} links. Nothing was written through it.`,
      );
    }
    target = linkTarget(target);
  }
  const targetReal = canonicalFsPath(target);
  if (isWithinProjectRoot(canonicalFsPath(boundaryRoot), targetReal)) {
    return;
  }
  throw new Error(
    `Codemap: ${label} (${path}) resolves to ${targetReal}, which is outside ${boundaryRoot} — replace the link with a real file inside it, then re-run. Nothing was written through it.`,
  );
}

const CODEMAP_WRITTEN_ENTRY_KEYS = new Set([
  "command",
  "args",
  "type",
  "transportType",
  "disabled",
  "timeout",
]);

/**
 * Spec suffixes codemap writes: `@latest`, or a full semver (a pinned or
 * declared version, optionally with `^`/`~`). Other tags (`@next`, `@1`)
 * are never written.
 */
const CODEMAP_SPEC_VERSION_RE =
  /^(?:latest|[~^]?(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}(-[\dA-Za-z-]+(\.[\dA-Za-z-]+)*)?(\+[\dA-Za-z-]+(\.[\dA-Za-z-]+)*)?)$/;

function isCodemapPackageSpec(spec: string): boolean {
  const prefix = "@stainless-code/codemap@";
  if (!spec.startsWith(prefix)) return false;
  return CODEMAP_SPEC_VERSION_RE.test(spec.slice(prefix.length));
}

/** Extra keys codemap writes only for Amazon Q IDE, with these values. */
const CODEMAP_AMAZON_Q_EXTRAS: Record<string, unknown> = {
  transportType: "stdio",
  disabled: false,
  timeout: 60,
};

/** The only tail codemap writes after its runner form (`buildCodemapMcpSpawn`). */
function hasCodemapWrittenTail(args: readonly string[]): boolean {
  if (args[0] !== "mcp" || args[1] !== "--watch") return false;
  if (args.length === 2) return true;
  return (
    args.length === 4 &&
    args[2] === "--root" &&
    args[3] === "${workspaceFolder}"
  );
}

/**
 * Length of the runner prefix codemap writes (today and in released
 * versions), or -1: bare `codemap` (global or the local
 * `node_modules/.bin` form), `npx`/`bunx`/`bun x` with `codemap` or a
 * codemap package spec, `pnpm`/`yarn` `exec codemap`, `pnpm`/`yarn` `dlx`
 * with a codemap package spec.
 */
function codemapRunnerPrefix(command: string, args: readonly string[]): number {
  const bare = command.replace(/\.(cmd|exe|ps1|bat)$/i, "");
  const hasSeparator = command.includes("/") || command.includes("\\");
  if (bare === "codemap") {
    if (!hasSeparator) return 0;
    // The local install form: `<project>/node_modules/.bin/codemap`.
    return /(^|[\\/])node_modules[\\/]\.bin[\\/]codemap(\.(cmd|exe|bat|ps1))?$/i.test(
      command,
    )
      ? 0
      : -1;
  }
  // Runners are written bare only (`npx`, `pnpm`, …): a runner given by
  // path (`/Users/me/.nvm/…/npx`, `./npx`) is the user's own pinning.
  if (hasSeparator || command !== bare) return -1;
  if (bare === "npx" || bare === "bunx") {
    const first = args[0] ?? "";
    return first === "codemap" || isCodemapPackageSpec(first) ? 1 : -1;
  }
  if (bare === "bun") {
    const second = args[1] ?? "";
    return args[0] === "x" &&
      (second === "codemap" || isCodemapPackageSpec(second))
      ? 2
      : -1;
  }
  if (bare === "pnpm" || bare === "yarn") {
    if (args[0] === "exec") return args[1] === "codemap" ? 2 : -1;
    if (args[0] === "dlx") {
      return isCodemapPackageSpec(args[1] ?? "") ? 2 : -1;
    }
  }
  return -1;
}

/**
 * True only when a stored `codemap` entry is exactly a form codemap itself
 * writes: a runner form above followed by `mcp --watch` and optionally the
 * `--root ${workspaceFolder}` pair, with no `env` and no unknown keys.
 * Anything else — a `node` script, the user's own path, extra flags — is
 * the user's entry and must be kept without `--force`.
 */
export function entryIsCodemapWritten(
  existing: unknown,
  opts?: { amazonQExtras?: boolean | undefined },
): boolean {
  if (!isPlainObject(existing)) return false;
  if ("env" in existing) return false;
  if ("type" in existing && existing.type !== "stdio") return false;
  if (!Object.keys(existing).every((k) => CODEMAP_WRITTEN_ENTRY_KEYS.has(k))) {
    return false;
  }
  // `disabled`/`timeout`/`transportType` count as ours only with codemap's
  // values and only for Amazon Q IDE, the one tool codemap writes them for.
  // A user's `"disabled": true` must never be switched back on silently.
  for (const key of Object.keys(CODEMAP_AMAZON_Q_EXTRAS)) {
    if (!(key in existing)) continue;
    if (opts?.amazonQExtras !== true) return false;
    if (!valuesEqual(existing[key], CODEMAP_AMAZON_Q_EXTRAS[key])) {
      return false;
    }
  }
  const command = existing.command;
  const args = existing.args;
  if (typeof command !== "string") return false;
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
    return false;
  }
  const prefix = codemapRunnerPrefix(command, args as string[]);
  if (prefix < 0) return false;
  return hasCodemapWrittenTail((args as string[]).slice(prefix));
}

export type UpsertMcpResult = "wrote" | "unchanged" | "kept-foreign";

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

/** Tolerant read for verification: comments/trailing commas/BOM are allowed. */
function readJsonFile(path: string): unknown {
  return parseJsonc(readFileSync(path, "utf-8"));
}

/**
 * Strict UTF-8 read for editing: invalid bytes (a Latin-1 comment, say)
 * refuse the file instead of being silently replaced when written back.
 * A byte-order mark is kept as U+FEFF, like `readFileSync(…, "utf-8")`.
 */
function readUtf8Strict(path: string): string {
  const buf = readFileSync(path);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  const hasBom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  return hasBom && !text.startsWith("\uFEFF") ? `\uFEFF${text}` : text;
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
  if (!valuesEqual(written, opts.expectedEntry)) {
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
    !valuesEqual(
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

interface UpsertServersFileOpts {
  path: string;
  label: string;
  /** Top-level map key: `mcpServers` or `servers`. */
  mapKey: "mcpServers" | "servers";
  /** Entry value stored under the codemap key. */
  desired: unknown;
  force?: boolean | undefined;
  /** Symlink boundary (project root, or home for user-global configs). */
  boundaryRoot?: string | undefined;
  /** Amazon Q IDE target: `disabled`/`timeout`/`transportType` may be ours. */
  amazonQExtras?: boolean | undefined;
  validate: (parsed: unknown) => void;
  createFresh: () => unknown;
  verify: () => void;
}

/**
 * Shared body for the `mcpServers` and VS Code `servers` upserts: edit only
 * the codemap entry's value span in place; a foreign entry is kept unless
 * `force` is set.
 */
function upsertServersFile(opts: UpsertServersFileOpts): UpsertMcpResult {
  if (opts.boundaryRoot !== undefined) {
    assertNoOutsideSymlink(opts.path, opts.boundaryRoot, opts.label);
  }
  mkdirSync(dirname(opts.path), { recursive: true });
  if (!existsSync(opts.path)) {
    writeJsonIfChanged(opts.path, opts.createFresh(), opts.label);
    opts.verify();
    return "wrote";
  }
  let parsed: unknown;
  let text: string;
  try {
    text = readUtf8Strict(opts.path);
    parsed = parseJsonc(text);
  } catch (err) {
    throw new Error(
      `Codemap: could not parse ${opts.label} — fix JSON manually, then re-run init --mcp --write (${String(err)})`,
      { cause: err },
    );
  }
  opts.validate(parsed);
  const map = isPlainObject(parsed) ? parsed[opts.mapKey] : undefined;
  const existingEntry = isPlainObject(map)
    ? map[CODEMAP_MCP_SERVER_KEY]
    : undefined;
  if (existingEntry !== undefined && valuesEqual(existingEntry, opts.desired)) {
    // Already ours, byte for byte: leave the stored form (comments, key
    // order, compactness) exactly as it is.
    console.log(`  ${opts.label} already up to date`);
    opts.verify();
    return "unchanged";
  }
  if (
    existingEntry !== undefined &&
    !entryIsCodemapWritten(existingEntry, {
      amazonQExtras: opts.amazonQExtras === true,
    }) &&
    opts.force !== true
  ) {
    return "kept-foreign";
  }
  let next: string;
  try {
    next = setObjectMember(
      text,
      [opts.mapKey, CODEMAP_MCP_SERVER_KEY],
      opts.desired,
    );
  } catch (err) {
    throw new Error(
      `Codemap: could not parse ${opts.label} — fix JSON manually, then re-run init --mcp --write (${String(err)})`,
      { cause: err },
    );
  }
  if (next === text) {
    console.log(`  ${opts.label} already up to date`);
  } else {
    writeFileSync(opts.path, next, "utf-8");
    console.log(`  Wrote ${opts.label}`);
  }
  opts.verify();
  return next === text ? "unchanged" : "wrote";
}

export interface UpsertMcpServersFileOpts {
  path: string;
  label: string;
  entry: McpServerEntry;
  force?: boolean | undefined;
  /** Symlink boundary (project root, or home for user-global configs). */
  boundaryRoot?: string | undefined;
  /** Amazon Q IDE target: `disabled`/`timeout`/`transportType` may be ours. */
  amazonQExtras?: boolean | undefined;
}

/**
 * Merge the codemap MCP server into a JSON file with top-level `mcpServers`.
 * Preserves unrelated servers; replaces only the `codemap` entry.
 */
export function upsertMcpServersFile(
  opts: UpsertMcpServersFileOpts,
): UpsertMcpResult {
  return upsertServersFile({
    path: opts.path,
    label: opts.label,
    mapKey: "mcpServers",
    desired: opts.entry,
    force: opts.force,
    boundaryRoot: opts.boundaryRoot,
    amazonQExtras: opts.amazonQExtras,
    validate: (parsed) => {
      normalizeExistingMcpServersFile(parsed, { label: opts.label });
    },
    createFresh: () => mergeCodemapMcpServer({}, opts.entry),
    verify: () => {
      verifyCodemapMcpServersFile({
        path: opts.path,
        label: opts.label,
        expectedEntry: opts.entry,
      });
    },
  });
}

/** Merge codemap into VS Code / Copilot `.vscode/mcp.json` (`servers` key). */
export function upsertVsCodeMcpFile(
  opts: UpsertMcpServersFileOpts,
): UpsertMcpResult {
  return upsertServersFile({
    path: opts.path,
    label: opts.label,
    mapKey: "servers",
    desired: { type: "stdio" as const, ...opts.entry },
    force: opts.force,
    boundaryRoot: opts.boundaryRoot,
    validate: (parsed) => {
      normalizeExistingVsCodeMcpFile(parsed, { label: opts.label });
    },
    createFresh: () => mergeCodemapVsCodeServer({}, opts.entry),
    verify: () => {
      verifyCodemapVsCodeMcpFile({
        path: opts.path,
        label: opts.label,
        expectedEntry: opts.entry,
      });
    },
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
}): "wrote" | "unchanged" {
  const path = join(opts.projectRoot, ".claude", "settings.json");
  const label = ".claude/settings.json (Codemap MCP permissions)";
  assertNoOutsideSymlink(path, opts.projectRoot, ".claude/settings.json");
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) {
    writeJsonIfChanged(path, mergeClaudeCodemapPermissions({}), label);
    verifyClaudeCodemapPermissions({ path, label });
    return "wrote";
  }
  let parsed: unknown;
  let text: string;
  try {
    text = readUtf8Strict(path);
    parsed = parseJsonc(text);
  } catch (err) {
    throw new Error(
      `Codemap: could not parse .claude/settings.json — fix JSON manually, then re-run init --mcp --write (${String(err)})`,
      { cause: err },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      "Codemap: .claude/settings.json is not a JSON object — fix JSON manually, then re-run init --mcp --write.",
    );
  }
  const candidate = parsed as ClaudeSettingsFile;
  const allow = candidate.permissions?.allow;
  const parseError = (err: unknown): Error =>
    new Error(
      `Codemap: could not parse .claude/settings.json — fix JSON manually, then re-run init --mcp --write (${String(err)})`,
      { cause: err },
    );
  let next: string;
  if (candidate.permissions === null) {
    // `"permissions": null` gets a real permissions object, as before.
    try {
      next = setObjectMember(text, ["permissions"], {
        allow: [CODEMAP_MCP_PERMISSION_ALLOW],
      });
    } catch (err) {
      throw parseError(err);
    }
  } else if (
    allow !== undefined &&
    (!Array.isArray(allow) || allow.some((x) => typeof x !== "string"))
  ) {
    if (!opts.force) {
      throw new Error(
        "Codemap: .claude/settings.json permissions.allow must be a string[] — use --force to coerce invalid entries.",
      );
    }
    const filtered = Array.isArray(allow)
      ? allow.filter((x): x is string => typeof x === "string")
      : [];
    if (!filtered.includes(CODEMAP_MCP_PERMISSION_ALLOW)) {
      filtered.push(CODEMAP_MCP_PERMISSION_ALLOW);
    }
    try {
      next = setObjectMember(text, ["permissions", "allow"], filtered);
    } catch (err) {
      throw parseError(err);
    }
  } else {
    try {
      next = appendToStringArray(
        text,
        ["permissions", "allow"],
        CODEMAP_MCP_PERMISSION_ALLOW,
      );
    } catch (err) {
      throw parseError(err);
    }
  }
  if (next === text) {
    console.log(`  ${label} already up to date`);
  } else {
    writeFileSync(path, next, "utf-8");
    console.log(`  Wrote ${label}`);
  }
  verifyClaudeCodemapPermissions({ path, label });
  return next === text ? "unchanged" : "wrote";
}

export interface ApplyAgentsInitMcpOptions {
  projectRoot: string;
  force?: boolean | undefined;
  targets?: AgentsInitMcpTarget[] | undefined;
  /** Test hook — defaults to `os.homedir()` for user-global MCP configs. */
  homeDir?: string | undefined;
  /** When false, print the config instead of writing it. Defaults to true. */
  write?: boolean | undefined;
  invocation?: CodemapInvocationMode | undefined;
}

function logInvocationSummary(invocation: ResolvedCodemapInvocation): void {
  console.log(
    `  MCP CLI: ${formatCodemapExec(invocation)} (${invocation.installMethod})`,
  );
  if (invocation.installMethod === "global") {
    if (invocation.globalFound === true) {
      console.log("  MCP invocation: global (codemap found on PATH)");
    } else {
      console.log(
        "  Warning: no codemap on PATH — these configs need one: install it globally (`npm install -g @stainless-code/codemap` or `brew install stainless-code/tap/codemap`) on every machine that uses them.",
      );
    }
  }
}

export async function printAgentsInitMcp(opts: {
  projectRoot: string;
  targets?: AgentsInitMcpTarget[] | undefined;
  invocation?: CodemapInvocationMode | undefined;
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
    invocation: opts.invocation,
  });
  logInvocationSummary(invocation);
  console.log(
    "  MCP config (not written — re-run the same command with --write to write):",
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
      invocation: opts.invocation,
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
    invocation: opts.invocation,
  });
  logInvocationSummary(invocation);

  const failures: string[] = [];
  const keptForeign: string[] = [];
  const written: string[] = [];
  const upToDate: string[] = [];
  for (const id of targets) {
    const def = getAgentsInitMcpTargetDef(id);
    const entry = buildMcpServerEntryForDef(def, invocation);
    const path = resolveMcpConfigPath(def, roots);
    const boundaryRoot =
      def.scope === "user-global" ? roots.homeDir : roots.projectRoot;

    let entryWritten = false;
    let claudeEntryOurs = id !== "claude-code";
    try {
      const result =
        def.format === "vscode-servers"
          ? upsertVsCodeMcpFile({
              path,
              label: def.label,
              entry,
              force,
              boundaryRoot,
            })
          : upsertMcpServersFile({
              path,
              label: def.label,
              entry,
              force,
              boundaryRoot,
              amazonQExtras: def.format === "amazon-q-ide",
            });
      if (result === "kept-foreign") {
        claudeEntryOurs = false;
        keptForeign.push(def.label);
        console.log(
          `  Keeping your existing codemap entry in ${def.label} — it was not written by codemap, so it stays as it is. Codemap would write:`,
        );
        printHandEntrySnippet(def, entry);
        console.log(
          `  Re-run with --force to replace your entry with the one above.`,
        );
      } else if (result === "wrote") {
        entryWritten = true;
        claudeEntryOurs = true;
        written.push(def.label);
      } else {
        claudeEntryOurs = true;
        upToDate.push(def.label);
      }
    } catch (err) {
      claudeEntryOurs = false;
      failures.push(def.label);
      console.log(
        `  Could not write ${def.label} (${path}): ${err instanceof Error ? err.message : String(err)}`,
      );
      console.log(`  Add the codemap entry to ${def.label} by hand:`);
      printHandEntrySnippet(def, entry);
    }

    if (id === "claude-code" && !claudeEntryOurs) {
      console.log(
        `  Skipped the ${CODEMAP_MCP_PERMISSION_ALLOW} permission in .claude/settings.json — codemap did not write the entry in .mcp.json.`,
      );
    } else if (id === "claude-code") {
      const settingsLabel = ".claude/settings.json (Codemap MCP permissions)";
      try {
        const settingsResult = upsertClaudeSettingsPermissions({
          projectRoot: opts.projectRoot,
          force,
        });
        if (settingsResult === "wrote") {
          written.push(settingsLabel);
        } else {
          upToDate.push(settingsLabel);
        }
      } catch (err) {
        failures.push(settingsLabel);
        console.log(
          `  Could not write ${settingsLabel}: ${err instanceof Error ? err.message : String(err)}`,
        );
        console.log(
          `  Add "${CODEMAP_MCP_PERMISSION_ALLOW}" to permissions.allow in .claude/settings.json by hand.`,
        );
      }
    }

    if (def.postWriteNote !== undefined && entryWritten) {
      console.log(`  Note: ${def.postWriteNote}`);
    }
  }

  if (failures.length > 0 || keptForeign.length > 0) {
    const summary = [
      `  MCP config written for: ${written.length > 0 ? written.join(", ") : "nothing yet"}.`,
    ];
    if (upToDate.length > 0) {
      summary.push(`already up to date: ${upToDate.join(", ")}.`);
    }
    if (keptForeign.length > 0) {
      summary.push(`kept: ${keptForeign.join(", ")}.`);
    }
    if (failures.length > 0) {
      summary.push(`failed: ${failures.join(", ")}.`);
    }
    console.log(summary.join(" "));
  }
  if (failures.length > 0) {
    throw new Error(
      `codemap: could not write MCP config for ${failures.join(", ")} — see above for what to add by hand.`,
    );
  }
}

function printHandEntrySnippet(
  def: Pick<AgentsInitMcpTargetDef, "format">,
  entry: McpServerEntry,
): void {
  const preview =
    def.format === "vscode-servers"
      ? { servers: { [CODEMAP_MCP_SERVER_KEY]: { type: "stdio", ...entry } } }
      : { mcpServers: { [CODEMAP_MCP_SERVER_KEY]: entry } };
  for (const line of JSON.stringify(preview, null, 2).split("\n")) {
    console.log(`    ${line}`);
  }
}
