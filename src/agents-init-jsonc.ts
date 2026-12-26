import { readFileSync } from "node:fs";

interface JsoncMember {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

function fail(offset: number, what: string): never {
  throw new Error(`invalid JSONC at offset ${offset}: ${what}`);
}

function skipTrivia(text: string, start: number): number {
  let i = start;
  for (;;) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) fail(i, "unterminated comment");
      i = end + 2;
      continue;
    }
    return i;
  }
}

function scanStringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') return i + 1;
    if (c === "\n") fail(start, "unterminated string");
    i++;
  }
  return fail(start, "unterminated string");
}

function scanValueEnd(text: string, start: number): number {
  const c = text[start];
  if (c === '"') return scanStringEnd(text, start);
  if (c === "{") return scanObject(text, start).closeBrace + 1;
  if (c === "[") {
    let i = start + 1;
    for (;;) {
      i = skipTrivia(text, i);
      if (text[i] === "]") return i + 1;
      i = skipTrivia(text, scanValueEnd(text, i));
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") return i + 1;
      fail(i, "expected ',' or ']' in array");
    }
  }
  let i = start;
  while (i < text.length) {
    const ch = text[i] as string;
    if (
      ch === "," ||
      ch === "}" ||
      ch === "]" ||
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r"
    )
      break;
    if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) break;
    i++;
  }
  if (i === start) fail(start, "expected a value");
  return i;
}

function scanObject(
  text: string,
  objStart: number,
): { members: JsoncMember[]; closeBrace: number } {
  const members: JsoncMember[] = [];
  let i = objStart + 1;
  for (;;) {
    i = skipTrivia(text, i);
    if (text[i] === "}") return { members, closeBrace: i };
    if (text[i] !== '"') fail(i, "expected an object member key");
    const keyStart = i;
    const keyEnd = scanStringEnd(text, i);
    let key: string;
    try {
      key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    } catch {
      return fail(keyStart, "bad member key");
    }
    i = skipTrivia(text, keyEnd);
    if (text[i] !== ":") fail(i, "expected ':' after member key");
    const valueStart = skipTrivia(text, i + 1);
    const valueEnd = scanValueEnd(text, valueStart);
    members.push({ key, keyStart, valueStart, valueEnd });
    i = skipTrivia(text, valueEnd);
    if (text[i] === ",") {
      i++;
      continue;
    }
    if (text[i] === "}") return { members, closeBrace: i };
    fail(i, "expected ',' or '}' in object");
  }
}

/**
 * External: last member wins, matching how `JSON.parse` reads duplicate keys.
 */
function lastMember(
  members: readonly JsoncMember[],
  key: string,
): JsoncMember | undefined {
  for (let i = members.length - 1; i >= 0; i--) {
    if (members[i]?.key === key) return members[i];
  }
  return undefined;
}

function rootObjectStart(text: string): number {
  const start = skipTrivia(text, text.charCodeAt(0) === 0xfeff ? 1 : 0);
  if (text[start] !== "{") fail(start, "top level is not an object");
  return start;
}

function indentOfLineAt(text: string, pos: number): string {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const prefix = text.slice(lineStart, pos);
  return /^[ \t]*$/.test(prefix) ? prefix : "";
}

export function detectJsonEol(text: string): "\n" | "\r\n" {
  const nl = text.indexOf("\n");
  return nl > 0 && text[nl - 1] === "\r" ? "\r\n" : "\n";
}

export function detectJsonIndentUnit(text: string): string {
  for (const m of text.matchAll(/\n([ \t]+)\S/g)) {
    // A line that only continues a block comment is not a nesting level.
    if (
      m[1] !== undefined &&
      !text.slice(m.index + m[0].length).startsWith("*")
    ) {
      return m[1];
    }
  }
  return "  ";
}

function renderValue(
  value: unknown,
  unit: string,
  eol: string,
  indent: string,
  inline: boolean,
): string {
  if (inline) return JSON.stringify(value);
  const raw = JSON.stringify(value, null, unit);
  return raw
    .split("\n")
    .map((line, idx) => (idx === 0 ? line : indent + line))
    .join(eol);
}

function memberSeparator(text: string, member: JsoncMember): string {
  const colon = text.indexOf(":", member.keyStart);
  const sep = text.slice(colon + 1, member.valueStart);
  return /^[ \t]{0,2}$/.test(sep) ? sep : " ";
}

interface SameLineTrailing {
  end: number;
  commentStart: number;
  hasComment: boolean;
}

function scanSameLineTrailing(text: string, from: number): SameLineTrailing {
  let i = from;
  let commentStart = -1;
  for (;;) {
    while (text[i] === " " || text[i] === "\t") i++;
    if (text[i] === "/" && text[i + 1] === "/") {
      if (commentStart < 0) commentStart = i;
      // Stop before `\r` too: in a CRLF file the comment ends before the
      // `\r\n`, not between them.
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
      return { end: i, commentStart, hasComment: true };
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      if (commentStart < 0) commentStart = i;
      const close = text.indexOf("*/", i + 2);
      if (close === -1) fail(i, "unterminated comment");
      i = close + 2;
      continue;
    }
    break;
  }
  return { end: i, commentStart, hasComment: commentStart >= 0 };
}

function insertAfterMemberWithTrailingComment(
  text: string,
  valueEnd: number,
  commaText: string,
  memberText: string,
): string {
  const trailing = scanSameLineTrailing(text, valueEnd);
  const afterTrailing = skipTrivia(text, trailing.end);
  if (text[afterTrailing] === ",") {
    const afterComma = scanSameLineTrailing(text, afterTrailing + 1);
    const at = afterComma.hasComment ? afterComma.end : afterTrailing + 1;
    return text.slice(0, at) + memberText + text.slice(at);
  }
  if (trailing.hasComment) {
    const withMember =
      text.slice(0, trailing.end) + memberText + text.slice(trailing.end);
    const commaAt = valueEnd;
    return withMember.slice(0, commaAt) + commaText + withMember.slice(commaAt);
  }
  return (
    text.slice(0, valueEnd) + commaText + memberText + text.slice(valueEnd)
  );
}

function insertMember(
  text: string,
  objStart: number,
  key: string,
  value: unknown,
  unit: string,
  eol: string,
  ownerIndent?: string,
): string {
  const { members, closeBrace } = scanObject(text, objStart);
  const inner = text.slice(objStart + 1, closeBrace);
  const outerIndent = ownerIndent ?? indentOfLineAt(text, objStart);
  const inline = !inner.includes("\n");
  const last = members[members.length - 1];
  if (last === undefined) {
    const memberIndent = outerIndent + unit;
    const rendered = renderValue(value, unit, eol, memberIndent, inline);
    const memberText = `${JSON.stringify(key)}:${inline ? "" : " "}${rendered}`;
    if (inline) {
      return text.slice(0, closeBrace) + memberText + text.slice(closeBrace);
    }
    const kept = inner.replace(/[ \t]+$/, "");
    const glue = kept === "" || kept.endsWith("\n") ? "" : eol;
    return (
      text.slice(0, objStart + 1) +
      kept +
      glue +
      `${memberIndent}${memberText}${eol}${outerIndent}` +
      text.slice(closeBrace)
    );
  }
  const sep = memberSeparator(text, last);
  if (inline) {
    const rendered = renderValue(value, unit, eol, "", true);
    const memberOnly = `${JSON.stringify(key)}:${sep}${rendered}`;
    const trailing = scanSameLineTrailing(text, last.valueEnd);
    const afterTrailing = skipTrivia(text, trailing.end);
    const commaComment =
      text[afterTrailing] === ","
        ? scanSameLineTrailing(text, afterTrailing + 1).hasComment
        : false;
    if (trailing.hasComment || commaComment) {
      return insertAfterMemberWithTrailingComment(
        text,
        last.valueEnd,
        ",",
        memberOnly,
      );
    }
    const at = last.valueEnd;
    return text.slice(0, at) + "," + memberOnly + text.slice(at);
  }
  let memberIndent = indentOfLineAt(text, last.keyStart);
  if (memberIndent === "") memberIndent = outerIndent + unit;
  const rendered = renderValue(value, unit, eol, memberIndent, false);
  const memberText = `${eol}${memberIndent}${JSON.stringify(key)}:${sep}${rendered}`;
  return insertAfterMemberWithTrailingComment(
    text,
    last.valueEnd,
    ",",
    memberText,
  );
}

interface NavResult {
  objStart: number;
  ownerIndent: string;
  missingAt: number;
}

function navigate(text: string, path: readonly string[]): NavResult {
  let objStart = rootObjectStart(text);
  let ownerIndent = "";
  for (let depth = 0; depth < path.length - 1; depth++) {
    const member = lastMember(
      scanObject(text, objStart).members,
      path[depth] as string,
    );
    if (member === undefined)
      return { objStart, ownerIndent, missingAt: depth };
    const valueStart = skipTrivia(text, member.valueStart);
    if (text[valueStart] !== "{") {
      fail(member.valueStart, `"${path[depth]}" is not an object`);
    }
    ownerIndent = indentOfLineAt(text, member.keyStart);
    objStart = valueStart;
  }
  return { objStart, ownerIndent, missingAt: -1 };
}

export function setObjectMember(
  text: string,
  path: readonly string[],
  value: unknown,
): string {
  const unit = detectJsonIndentUnit(text);
  const eol = detectJsonEol(text);
  for (let guard = 0; guard < path.length + 1; guard++) {
    const nav = navigate(text, path);
    if (nav.missingAt >= 0) {
      text = insertMember(
        text,
        nav.objStart,
        path[nav.missingAt] as string,
        {},
        unit,
        eol,
        nav.ownerIndent,
      );
      continue;
    }
    const key = path[path.length - 1] as string;
    const member = lastMember(scanObject(text, nav.objStart).members, key);
    if (member === undefined) {
      return insertMember(
        text,
        nav.objStart,
        key,
        value,
        unit,
        eol,
        nav.ownerIndent,
      );
    }
    const { closeBrace } = scanObject(text, nav.objStart);
    const inline = !text.slice(nav.objStart + 1, closeBrace).includes("\n");
    const indent = indentOfLineAt(text, member.keyStart);
    const rendered = renderValue(value, unit, eol, indent, inline);
    return (
      text.slice(0, member.valueStart) + rendered + text.slice(member.valueEnd)
    );
  }
  return fail(0, "cannot create member path");
}

export function appendToArray(
  text: string,
  path: readonly string[],
  value: unknown,
): string {
  const unit = detectJsonIndentUnit(text);
  const eol = detectJsonEol(text);
  const nav = navigate(text, path);
  if (nav.missingAt >= 0) return setObjectMember(text, path, [value]);
  const key = path[path.length - 1] as string;
  const member = lastMember(scanObject(text, nav.objStart).members, key);
  if (member === undefined) return setObjectMember(text, path, [value]);
  const arrStart = skipTrivia(text, member.valueStart);
  if (text[arrStart] !== "[")
    fail(member.valueStart, `"${key}" is not an array`);

  const elements: { start: number; end: number }[] = [];
  let i = arrStart + 1;
  for (;;) {
    i = skipTrivia(text, i);
    if (text[i] === "]") break;
    const start = i;
    const end = scanValueEnd(text, i);
    elements.push({ start, end });
    i = skipTrivia(text, end);
    if (text[i] === ",") {
      i++;
      continue;
    }
    if (text[i] === "]") break;
    fail(i, "expected ',' or ']' in array");
  }
  const closeBracket = i;
  for (const el of elements) {
    const raw = text.slice(el.start, el.end);
    if (raw.startsWith('"')) {
      try {
        if (JSON.parse(raw) === value) return text;
      } catch {
        fail(el.start, "bad string element");
      }
    }
  }
  const first = elements[0];
  const last = elements[elements.length - 1];
  if (first === undefined || last === undefined) {
    const inner = text.slice(arrStart + 1, closeBracket);
    if (!inner.includes("\n")) {
      return (
        text.slice(0, closeBracket) +
        JSON.stringify(value) +
        text.slice(closeBracket)
      );
    }
    const keyIndent = indentOfLineAt(text, member.keyStart);
    const elemIndent = keyIndent + unit;
    const rendered = renderValue(value, unit, eol, elemIndent, false);
    let insertAt = arrStart + 1;
    for (let scan = arrStart + 1; scan < closeBracket;) {
      if (text[scan] === "/" && text[scan + 1] === "/") {
        let end = scan + 2;
        while (end < closeBracket && text[end] !== "\n" && text[end] !== "\r") {
          end++;
        }
        insertAt = end;
        scan = end;
      } else if (text[scan] === "/" && text[scan + 1] === "*") {
        const close = text.indexOf("*/", scan + 2);
        insertAt =
          close === -1 || close + 2 > closeBracket ? closeBracket : close + 2;
        scan = insertAt;
      } else {
        scan++;
      }
    }
    return (
      text.slice(0, insertAt) +
      `${eol}${elemIndent}${rendered}${eol}${keyIndent}` +
      text.slice(closeBracket)
    );
  }
  const inner = text.slice(arrStart + 1, closeBracket);
  if (!inner.includes("\n")) {
    const rendered = JSON.stringify(value);
    const trailing = scanSameLineTrailing(text, last.end);
    const afterTrailing = skipTrivia(text, trailing.end);
    const commaComment =
      text[afterTrailing] === ","
        ? scanSameLineTrailing(text, afterTrailing + 1).hasComment
        : false;
    if (trailing.hasComment || commaComment) {
      return insertAfterMemberWithTrailingComment(
        text,
        last.end,
        ",",
        ` ${rendered}`,
      );
    }
    return text.slice(0, last.end) + `, ${rendered}` + text.slice(last.end);
  }
  let elemIndent = indentOfLineAt(text, first.start);
  if (elemIndent === "") elemIndent = nav.ownerIndent + unit;
  return insertAfterMemberWithTrailingComment(
    text,
    last.end,
    ",",
    `${eol}${elemIndent}${renderValue(value, unit, eol, elemIndent, false)}`,
  );
}

export function parseJsonc(text: string): unknown {
  let out = "";
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"') {
      const end = scanStringEnd(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) fail(i, "unterminated comment");
      out += " ";
      i = end + 2;
      continue;
    }
    if (c === ",") {
      const next = skipTrivia(text, i + 1);
      if (text[next] !== "}" && text[next] !== "]") out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return JSON.parse(out) as unknown;
}

/**
 * Strict UTF-8 read for editing: invalid bytes (a Latin-1 comment, say) refuse
 * the file instead of being silently replaced when written back.
 */
export function readUtf8Strict(path: string): string {
  const buf = readFileSync(path);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  const hasBom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  return hasBom && !text.startsWith("\uFEFF") ? `\uFEFF${text}` : text;
}
