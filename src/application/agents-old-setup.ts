import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { readUtf8Strict, removeItem } from "../jsonc";
import {
  canonicalFsPath,
  pathTraversesSymlinkOutsideRoot,
} from "../path-containment";
import {
  reasonOf,
  removeEmptyFolders,
  writeAllOrNothing,
} from "./agents-files";
import {
  cutSection,
  findSection,
  hashPart,
  isEmptyValue,
  memberAt,
} from "./agents-parts";

// External: these are the files and texts that the released versions 0.12 to
// 0.15 of `codemap agents init` wrote, the same ones in each version.
export interface OldFile {
  path: string;
  note?: string;
  isNeverOurs?: boolean;
  remove?: () => void;
}

type Found = Omit<OldFile, "path"> | undefined;

const RULE = ".agents/rules/codemap.md";
const RULE_HASH =
  "7bb0165e8ad46b37978545fcd0ae736f74a48415385d073ba2ab642f7e89c95b";
const RULE_COPIES = [
  ".cursor/rules/codemap.mdc",
  ".windsurf/rules/codemap.md",
  ".continue/rules/codemap.md",
  ".clinerules/codemap.md",
  ".amazonq/rules/codemap.md",
];
const SKILL = ".agents/skills/codemap/SKILL.md";
const SKILL_HASH =
  "b31ec84b384ce914f10f4fa66b6cb4d8b8fc2abea6e1131f73b1280ab8b4642f";
const TEMPLATE_MARKER = "<!-- codemap-init:managed -->";

const SECTION_HASHES: Readonly<Record<string, string>> = {
  "CLAUDE.md":
    "6ab12bfcaa18edb293b36f70a24f53268c55a5131ad60036f3591204748ab754",
  "AGENTS.md":
    "64b7c91412d52d2518232ac68d1475ce9dc519644ed32b8db99dd730ecdb7098",
  "GEMINI.md":
    "2bf44252da914039d4871d806b73dd2737625a379172dde5fe12a8aa06f8fb5f",
  ".github/copilot-instructions.md":
    "434f12ad96165d8591ed25e83700c244ce309a130c6df670912a3672471230aa",
};
const SECTION_MARKERS = {
  begin: "<!-- codemap-pointer:begin -->",
  end: "<!-- codemap-pointer:end -->",
};

const MCP_MAPS: Readonly<Record<string, string>> = {
  ".mcp.json": "mcpServers",
  ".cursor/mcp.json": "mcpServers",
  ".vscode/mcp.json": "servers",
  ".continue/mcpServers/codemap-mcp.json": "mcpServers",
  ".cline/mcp.json": "mcpServers",
  ".gemini/settings.json": "mcpServers",
  ".amazonq/mcp.json": "mcpServers",
  ".amazonq/default.json": "mcpServers",
};
const OLD_COMMAND =
  /^(?:codemap|(?:npx|bunx|pnpm exec|yarn exec) codemap|(?:npx|bunx|pnpm dlx|yarn dlx) @stainless-code\/codemap@(?:latest|[~^]?\d\S*)) mcp --watch(?: --root \$\{workspaceFolder\})?$/;

const CLAUDE_SETTINGS = ".claude/settings.json";
const CLAUDE_PERMISSION = "mcp__codemap__*";

const CHANGED = { note: "it was changed since `agents init` wrote it" };

function isOldEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const {
    command,
    args,
    type = "stdio",
    transportType = "stdio",
    disabled = false,
    timeout = 60,
    ...own
  } = entry as Record<string, unknown>;
  return (
    Array.isArray(args) &&
    OLD_COMMAND.test([command, ...args].join(" ")) &&
    type === "stdio" &&
    transportType === "stdio" &&
    disabled === false &&
    timeout === 60 &&
    Object.keys(own).length === 0
  );
}

function cutMember(
  text: string,
  path: readonly (string | number)[],
  fresh: unknown,
): string | undefined {
  const own = `${JSON.stringify(fresh, null, 2)}\n`;
  if (text.replaceAll("\r\n", "\n") === own) return undefined;
  let rest = removeItem(text, path);
  for (let depth = path.length - 1; depth > 0; depth--) {
    const parent = path.slice(0, depth) as string[];
    if (isEmptyValue(memberAt(rest, parent))) rest = removeItem(rest, parent);
  }
  return rest;
}

export function isOldTemplate(text: string): boolean {
  return text.includes(TEMPLATE_MARKER);
}

function whyKept(entry: unknown): Found {
  const { args } = (entry ?? {}) as { args?: unknown };
  return Array.isArray(args) && args.includes("--watch")
    ? CHANGED
    : {
        note: "its codemap entry isn't one that Codemap wrote",
        isNeverOurs: true,
      };
}

class OldSetup {
  readonly files: OldFile[] = [];

  constructor(private readonly root: string) {}

  private visit(
    path: string,
    look: (text: string, file: string) => Found,
  ): void {
    const file = join(this.root, path);
    if (pathTraversesSymlinkOutsideRoot(this.root, file)) return;
    if (!existsSync(file)) return;
    try {
      const found = look(readUtf8Strict(file), file);
      if (found !== undefined) this.files.push({ path, ...found });
    } catch (error) {
      const isNamed = readFileSync(file, "latin1").includes("codemap");
      if (isNamed) this.files.push({ path, note: reasonOf(error) });
    }
  }

  private write(file: string, content: string | undefined): Found {
    const remove = () => writeAllOrNothing(this.root, [{ file, content }]);
    return { remove };
  }

  template(path: string, hash: string): void {
    this.visit(path, (text, file) => {
      if (!isOldTemplate(text)) return undefined;
      return hashPart(text) === hash ? this.write(file, undefined) : CHANGED;
    });
  }

  ruleCopy(path: string): void {
    const file = join(this.root, path);
    if (pathTraversesSymlinkOutsideRoot(this.root, dirname(file))) return;
    if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      this.template(path, RULE_HASH);
      return;
    }
    const target = resolve(dirname(file), readlinkSync(file));
    if (target !== resolve(this.root, RULE)) return;
    const rule = this.files.find((old) => old.path === RULE);
    if (rule?.remove === undefined && existsSync(target)) {
      const note = `it links to ${RULE}, which stays`;
      if (rule !== undefined) this.files.push({ path, note });
      return;
    }
    const remove = () => {
      rmSync(file);
      removeEmptyFolders(this.root, file);
    };
    this.files.push({ path, remove });
  }

  section(path: string): void {
    const file = join(this.root, path);
    const real = canonicalFsPath(file);
    const isLinkToAnother = Object.keys(SECTION_HASHES).some(
      (other) =>
        other !== path && join(canonicalFsPath(this.root), other) === real,
    );
    if (isLinkToAnother) return;
    this.visit(path, (text) => {
      const section = findSection(text, SECTION_MARKERS);
      if (section === undefined) return undefined;
      const isOurs = Object.values(SECTION_HASHES).includes(hashPart(section));
      if (!isOurs) return CHANGED;
      const rest = cutSection(text, SECTION_MARKERS);
      return this.write(file, rest === "" ? undefined : rest);
    });
  }

  mcpEntry(path: string, map: string): void {
    this.visit(path, (text, file) => {
      const entry = memberAt(text, [map, "codemap"]);
      if (entry === undefined) return undefined;
      if (!isOldEntry(entry)) return whyKept(entry);
      const fresh = { [map]: { codemap: entry } };
      return this.write(file, cutMember(text, [map, "codemap"], fresh));
    });
  }

  claudePermission(): void {
    if (!this.files.some((old) => old.path === ".mcp.json" && old.remove))
      return;
    this.visit(CLAUDE_SETTINGS, (text, file) => {
      const allow = memberAt(text, ["permissions", "allow"]);
      if (!Array.isArray(allow)) return undefined;
      const index = allow.indexOf(CLAUDE_PERMISSION);
      if (index === -1) return undefined;
      const path = ["permissions", "allow", index];
      const fresh = { permissions: { allow: [CLAUDE_PERMISSION] } };
      return this.write(file, cutMember(text, path, fresh));
    });
  }
}

export function findOldSetup(root: string): OldFile[] {
  const old = new OldSetup(root);
  old.template(RULE, RULE_HASH);
  for (const path of RULE_COPIES) old.ruleCopy(path);
  old.template(SKILL, SKILL_HASH);
  for (const path of Object.keys(SECTION_HASHES)) old.section(path);
  for (const [path, map] of Object.entries(MCP_MAPS)) old.mcpEntry(path, map);
  old.claudePermission();
  return old.files;
}

export function findOldUserWideFile(): string | undefined {
  const file = join(homedir(), ".codeium", "windsurf", "mcp_config.json");
  try {
    const entry = memberAt(readUtf8Strict(file), ["mcpServers", "codemap"]);
    return isOldEntry(entry) ? file : undefined;
  } catch {
    return undefined;
  }
}
