import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { TextDecoder } from "node:util";

import {
  isWithinProjectRoot,
  pathTraversesSymlinkOutsideRoot,
} from "../path-containment";
import { projectRepoPrefix, resolveProjectPath } from "../repo-paths";
import type { ApplyInputRow } from "./apply-engine";

/**
 * Rows express only existing-line replacements with no line-count or
 * line-ending change: every contiguous `-`/`+` block must have equal
 * counts, the hunk's old/new positions must match, and context/removed
 * lines must match the file. Anything else (insertions, deletions,
 * new/deleted/renamed files, mode or binary changes) is refused before
 * any write with the file, hunk and a `git apply` hint.
 */
export function parseUnifiedDiffToRows(
  diffText: string,
  projectRoot?: string,
): ApplyInputRow[] {
  const sections = parseSections(diffText);
  if (sections.length === 0) {
    throw diffFailure(
      "--diff-input input is not a unified diff. Use `git apply` for unsupported diffs.",
    );
  }

  const rows: ApplyInputRow[] = [];
  const stateByPath = new Map<string, DiskLine[] | undefined>();
  const resolvedRoot =
    projectRoot === undefined ? undefined : resolve(projectRoot);
  for (const section of sections) {
    let filePath = sectionFilePath(section);
    if (projectRoot !== undefined && !hasGitMetadataSegment(filePath)) {
      const resolved = resolveProjectPath(projectRoot, filePath);
      if (resolved.ambiguous) {
        const prefix = projectRepoPrefix(projectRoot);
        const stripped = filePath.slice(prefix.length + 1);
        throw diffFailure(
          `--diff-input path "${filePath}" matches both "${filePath}" and "${stripped}" inside the project at ${projectRoot}; refusing to guess.`,
        );
      }
      filePath = resolved.path;
    }
    if (section.unsupported !== undefined) {
      throw fileFailure(filePath, section.unsupported);
    }
    if (section.hunks.length === 0) {
      throw diffFailure(
        "--diff-input input is not a unified diff (no hunks). Use `git apply` for unsupported diffs.",
      );
    }
    if (hasGitMetadataSegment(filePath)) {
      throw hunkFailure(
        filePath,
        section.hunks[0]!.header,
        "path targets Git metadata",
      );
    }
    let diskLines: DiskLine[] | undefined;
    if (projectRoot !== undefined && resolvedRoot !== undefined) {
      const key = resolve(resolvedRoot, filePath);
      if (!stateByPath.has(key)) {
        stateByPath.set(key, readDiffTargetLines(projectRoot, filePath));
      }
      diskLines = stateByPath.get(key);
    }
    for (const hunk of section.hunks) {
      const hunkRows = rowsFromHunk(filePath, hunk, diskLines);
      rows.push(...hunkRows);
    }
  }
  if (rows.length === 0) {
    throw diffFailure(
      "--diff-input contains no applicable changes. Use `git apply` for empty or unsupported diffs.",
    );
  }
  return rows;
}

interface ContentLine {
  kind: " " | "-" | "+";
  text: string;
  cr: boolean;
  noNewline: boolean;
}

interface ParsedHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ContentLine[];
}

interface ParsedSection {
  oldPath?: string;
  newPath?: string;
  renameFrom?: string;
  renameTo?: string;
  diffGitLine?: string;
  unsupported?: string;
  inBinary?: boolean;
  hunks: ParsedHunk[];
}

function diffFailure(message: string): Error {
  return new Error(`codemap apply: ${message}`);
}

function hunkFailure(filePath: string, header: string, reason: string): Error {
  return diffFailure(
    `cannot apply unified diff hunk ${header} in ${filePath}: ${reason}. Use \`git apply\` instead.`,
  );
}

function fileFailure(filePath: string, reason: string): Error {
  return diffFailure(
    `cannot apply unified diff for ${filePath}: unsupported file-level change (no hunk can express it): ${reason}. Use \`git apply\` instead.`,
  );
}

function splitDiffLines(diffText: string): string[] {
  if (diffText.length === 0) return [];
  const raw = diffText.split("\n");
  if (raw[raw.length - 1] === "") raw.pop();
  return raw;
}

function headerLine(raw: string): string {
  return raw.endsWith("\r") ? raw.slice(0, -1) : raw;
}

function parseSections(diffText: string): ParsedSection[] {
  const lines = splitDiffLines(diffText);
  const sections: ParsedSection[] = [];
  let section: ParsedSection | undefined;
  const startSection = (): ParsedSection => {
    section = { hunks: [] };
    sections.push(section);
    return section;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = headerLine(lines[i]!);
    if (section?.inBinary === true) {
      if (line.startsWith("diff --git ")) {
        section = undefined;
        i--;
        continue;
      }
      continue;
    }

    if (line.startsWith("diff --git ")) {
      section = { diffGitLine: line, hunks: [] };
      sections.push(section);
      continue;
    }

    if (line.startsWith("--- ")) {
      if (section?.oldPath !== undefined) section = startSection();
      const s = section ?? startSection();
      const parsed = parseHeaderPath(line.slice(4), "a/");
      if (parsed.devNull) {
        s.unsupported ??= "new files are not supported";
      } else {
        s.oldPath = parsed.path;
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const s = section ?? startSection();
      const parsed = parseHeaderPath(line.slice(4), "b/");
      if (parsed.devNull) {
        s.unsupported ??= "deleted files are not supported";
      } else {
        s.newPath = parsed.path;
      }
      continue;
    }

    if (section === undefined) {
      if (line.startsWith("@@")) section = startSection();
      else continue;
    }
    const s = section;
    if (line.startsWith("new file mode ")) {
      s.unsupported ??= "new files are not supported";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      s.unsupported ??= "deleted files are not supported";
      continue;
    }
    if (line.startsWith("old mode ") || line.startsWith("new mode ")) {
      s.unsupported ??= "mode changes are not supported";
      continue;
    }
    if (
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ")
    ) {
      s.unsupported ??= "renames are not supported";
      if (line.startsWith("rename from ")) {
        s.renameFrom = parsePathToken(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        s.renameTo = parsePathToken(line.slice("rename to ".length));
      }
      continue;
    }
    if (line.startsWith("copy from ") || line.startsWith("copy to ")) {
      s.unsupported ??= "file copies are not supported";
      continue;
    }
    if (line.startsWith("Binary files ")) {
      s.unsupported ??= "binary files are not supported";
      continue;
    }
    if (line === "GIT binary patch") {
      s.unsupported ??= "binary files are not supported";
      s.inBinary = true;
      continue;
    }

    if (line.startsWith("@@")) {
      const filePath = sectionFilePath(s);
      const header = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (header === null) {
        throw hunkFailure(filePath, line.trim(), "malformed hunk header");
      }
      const headerText = header[0];
      const oldStart = Number.parseInt(header[1]!, 10);
      const oldCount =
        header[2] === undefined ? 1 : Number.parseInt(header[2], 10);
      const newStart = Number.parseInt(header[3]!, 10);
      const newCount =
        header[4] === undefined ? 1 : Number.parseInt(header[4], 10);
      const hunkLines: ContentLine[] = [];
      let oldSeen = 0;
      let newSeen = 0;
      let last: ContentLine | undefined;
      let next = i + 1;
      for (; next < lines.length; next++) {
        const raw = lines[next]!;
        if (raw.startsWith("\\")) {
          if (last === undefined) {
            throw hunkFailure(
              filePath,
              headerText,
              "no-newline marker has no preceding line",
            );
          }
          last.noNewline = true;
          continue;
        }
        if (oldSeen >= oldCount && newSeen >= newCount) break;
        const prefix = raw === "" ? " " : raw[0];
        if (prefix !== " " && prefix !== "-" && prefix !== "+") {
          throw hunkFailure(
            filePath,
            headerText,
            "malformed or truncated hunk body",
          );
        }
        const rest = raw === "" ? "" : raw.slice(1);
        const cr = rest.endsWith("\r");
        const entry: ContentLine = {
          kind: prefix,
          text: cr ? rest.slice(0, -1) : rest,
          cr,
          noNewline: false,
        };
        hunkLines.push(entry);
        last = entry;
        if (prefix === "-") oldSeen++;
        else if (prefix === "+") newSeen++;
        else {
          oldSeen++;
          newSeen++;
        }
      }
      if (oldSeen !== oldCount || newSeen !== newCount) {
        throw hunkFailure(
          filePath,
          headerText,
          `hunk header counts (${oldCount} old, ${newCount} new) do not match its body (${oldSeen} old, ${newSeen} new)`,
        );
      }
      s.hunks.push({
        header: headerText,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: hunkLines,
      });
      i = next - 1;
      continue;
    }

    if (line === "-- ") continue;
    if (
      s.hunks.length > 0 &&
      (line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))
    ) {
      throw hunkFailure(
        sectionFilePath(s),
        s.hunks[s.hunks.length - 1]!.header,
        "hunk body has extra lines after the header counts were satisfied",
      );
    }
  }
  return sections;
}

function sectionFilePath(section: ParsedSection): string {
  if (
    section.oldPath !== undefined &&
    section.newPath !== undefined &&
    section.oldPath !== section.newPath
  ) {
    section.unsupported ??= "file renames are not supported";
  }
  const fallback = parseDiffGitHeader(section.diffGitLine);
  return (
    section.oldPath ??
    section.newPath ??
    section.renameFrom ??
    section.renameTo ??
    fallback.oldPath ??
    fallback.newPath ??
    "(unknown file)"
  );
}

function parseDiffGitHeader(line: string | undefined): {
  oldPath?: string;
  newPath?: string;
} {
  if (line === undefined) return {};
  const rest = line.slice("diff --git ".length);
  const first = parsePathTokenAndRest(rest);
  if (first === undefined) return {};
  const afterFirst = first.rest.trimStart();
  const oldPath = stripPrefix(first.token, "a/");
  if (afterFirst.length === 0) {
    return { oldPath };
  }
  const newToken = afterFirst.startsWith('"')
    ? parsePathToken(afterFirst)
    : afterFirst;
  return {
    oldPath,
    newPath: stripPrefix(newToken, "b/"),
  };
}

function parseHeaderPath(
  raw: string,
  prefix: string,
): { devNull: false; path: string } | { devNull: true } {
  const decoded = parsePathToken(raw);
  if (decoded === "/dev/null") return { devNull: true };
  return { devNull: false, path: stripPrefix(decoded, prefix) };
}

function parsePathToken(raw: string): string {
  let token = raw;
  if (token.startsWith('"')) {
    let escaped = false;
    let end = 1;
    for (; end < token.length; end++) {
      const ch = token[end]!;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        end++;
        break;
      }
    }
    token = token.slice(0, end);
  } else {
    const tab = token.indexOf("\t");
    if (tab !== -1) token = token.slice(0, tab);
  }
  return unquoteGitPath(token);
}

function parsePathTokenAndRest(
  raw: string,
): { token: string; rest: string } | undefined {
  if (raw.length === 0) return undefined;
  if (!raw.startsWith('"')) {
    const separator = raw.lastIndexOf(" b/");
    if (separator > 0) {
      return { token: raw.slice(0, separator), rest: raw.slice(separator + 1) };
    }
    return { token: raw, rest: "" };
  }
  let escaped = false;
  let end = 1;
  for (; end < raw.length; end++) {
    const ch = raw[end]!;
    if (escaped) escaped = false;
    else if (ch === "\\") escaped = true;
    else if (ch === '"') {
      end++;
      break;
    }
  }
  return { token: raw.slice(0, end), rest: raw.slice(end) };
}

function stripPrefix(path: string, prefix: string): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function unquoteGitPath(token: string): string {
  if (!token.startsWith('"')) return token;
  const bytes: number[] = [];
  for (let i = 1; i < token.length;) {
    const codePoint = token.codePointAt(i)!;
    const ch = String.fromCodePoint(codePoint);
    i += ch.length;
    if (ch === '"') break;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = token[i];
    if (next === undefined) break;
    i++;
    if (/[0-7]/.test(next)) {
      let octal = next;
      for (let n = 0; n < 2; n++) {
        const digit = token[i];
        if (digit !== undefined && /[0-7]/.test(digit)) {
          octal += digit;
          i++;
        } else break;
      }
      bytes.push(Number.parseInt(octal, 8));
    } else if (next === "x" && /^[0-9a-fA-F]{2}$/.test(token.slice(i, i + 2))) {
      bytes.push(Number.parseInt(token.slice(i, i + 2), 16));
      i += 2;
    } else {
      const escapes: Record<string, number> = {
        a: 7,
        b: 8,
        f: 12,
        n: 10,
        r: 13,
        t: 9,
        v: 11,
        "\\": 92,
        '"': 34,
      };
      const mapped = escapes[next];
      if (mapped === undefined) bytes.push(...Buffer.from(next, "utf8"));
      else bytes.push(mapped);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(bytes),
    );
  } catch {
    throw diffFailure("unified diff contains a path that is not valid UTF-8.");
  }
}

function rowsFromHunk(
  filePath: string,
  hunk: ParsedHunk,
  diskLines: DiskLine[] | undefined,
): ApplyInputRow[] {
  const rows: ApplyInputRow[] = [];
  let oldLine = hunk.oldStart;
  let i = 0;
  while (i < hunk.lines.length) {
    const line = hunk.lines[i]!;
    if (line.kind === " ") {
      oldLine++;
      i++;
      continue;
    }
    const minus: ContentLine[] = [];
    const plus: ContentLine[] = [];
    while (i < hunk.lines.length && hunk.lines[i]!.kind !== " ") {
      const entry = hunk.lines[i]!;
      if (entry.kind === "-") minus.push(entry);
      else plus.push(entry);
      i++;
    }
    if (minus.length !== plus.length) {
      throw hunkFailure(
        filePath,
        hunk.header,
        `changes ${minus.length} removed line(s) to ${plus.length} added line(s); line insertions and deletions are not supported`,
      );
    }
    for (let n = 0; n < minus.length; n++) {
      const before = minus[n]!;
      const after = plus[n]!;
      if (before.text.length === 0) {
        throw hunkFailure(
          filePath,
          hunk.header,
          "an empty removed line cannot be expressed as an apply row",
        );
      }
      if (before.cr !== after.cr) {
        throw hunkFailure(
          filePath,
          hunk.header,
          "changing a line ending is not supported",
        );
      }
      if (before.noNewline !== after.noNewline) {
        throw hunkFailure(
          filePath,
          hunk.header,
          "adding or removing the final newline is not supported",
        );
      }
      rows.push({
        file_path: filePath,
        line_start: oldLine + n,
        before_pattern: before.text,
        after_pattern: after.text,
      });
    }
    oldLine += minus.length;
  }
  if (hunk.oldStart !== hunk.newStart) {
    throw hunkFailure(
      filePath,
      hunk.header,
      "line numbers shift between the old and new file",
    );
  }
  if (diskLines !== undefined) {
    validateHunkAgainstDisk(filePath, hunk, diskLines);
    for (const row of rows) {
      const line = diskLines[row.line_start - 1];
      if (line !== undefined) line.text = row.after_pattern;
    }
  }
  return rows;
}

function hasGitMetadataSegment(filePath: string): boolean {
  return filePath.split(/[\\/]/).some((part) => part.toLowerCase() === ".git");
}

interface DiskLine {
  text: string;
  cr: boolean;
  eol: string;
}

function readDiffTargetLines(
  projectRoot: string,
  filePath: string,
): DiskLine[] | undefined {
  const resolvedRoot = resolve(projectRoot);
  if (
    isAbsolute(filePath) ||
    !isWithinProjectRoot(resolvedRoot, filePath) ||
    filePath.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")
  ) {
    return undefined;
  }
  const absPath = resolve(resolvedRoot, filePath);
  if (pathTraversesSymlinkOutsideRoot(resolvedRoot, absPath)) return undefined;
  try {
    if (lstatSync(absPath).isSymbolicLink()) return undefined;
    const bytes = readFileSync(absPath);
    let source: string;
    try {
      source = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
    } catch {
      return undefined;
    }
    return splitDiskLines(source);
  } catch {
    return undefined;
  }
}

function splitDiskLines(source: string): DiskLine[] {
  if (source.length === 0) return [];
  const parts = source.split("\n");
  const lines: DiskLine[] = [];
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    if (last && parts[i] === "" && source.endsWith("\n")) break;
    let text = parts[i]!;
    let cr = false;
    let eol = last ? "" : "\n";
    if (!last && text.endsWith("\r")) {
      text = text.slice(0, -1);
      cr = true;
      eol = "\r\n";
    }
    lines.push({ text, cr, eol });
  }
  return lines;
}

function validateHunkAgainstDisk(
  filePath: string,
  hunk: ParsedHunk,
  diskLines: DiskLine[],
): void {
  const first = hunk.lines[0];
  const last = hunk.lines[hunk.lines.length - 1];
  if (hunk.oldStart > 1 && first?.kind !== " ") {
    throw hunkFailure(
      filePath,
      hunk.header,
      "hunk has no leading context line and is not at the start of the file",
    );
  }
  if (
    hunk.oldStart + hunk.oldCount - 1 < diskLines.length &&
    last?.kind !== " "
  ) {
    throw hunkFailure(
      filePath,
      hunk.header,
      "hunk has no trailing context line and is not at the end of the file",
    );
  }
  let lineNo = hunk.oldStart;
  for (const line of hunk.lines) {
    if (line.kind === "+") continue;
    const disk = diskLines[lineNo - 1];
    if (
      disk === undefined ||
      disk.text !== line.text ||
      disk.cr !== line.cr ||
      (disk.eol === "") !== line.noNewline
    ) {
      throw hunkFailure(
        filePath,
        hunk.header,
        `context or removed line ${lineNo} does not match the file`,
      );
    }
    lineNo++;
  }
}
