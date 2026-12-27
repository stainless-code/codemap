import { parseScript } from "../parse-script";
import type { ScriptLang } from "../parser";
import { readScriptCode, scriptPartKind } from "../script-parts";
import type { ScriptCode } from "../script-parts";

const CODE = /\.[cm]?[jt]sx?$/;
const LOADS_A_FILE =
  /^\*[^]*(?:\bimport\(|@import\b)|^\/\s*<reference\b|@(?:jest|vitest)-environment\b/;
const MARKUP = /\.(?:x?html?|svg|xml)$/;
const HEADER_COMMENT = /\s*(\/\/[^\n]*|\/\*[^]*?\*\/)/gy;
const HTML_COMMENT = /<!--[^]*?-->/g;
const BLOCK_COMMENT = /(?<=^|\s)\/\*\*?\s[^]*?\*\//gm;
const COMMENTED_LINE = /^\s*(?:\/\/|#(?!!))/;
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'|\`[^\`]*\``;
const COMMENT_AFTER_CODE = new RegExp(
  String.raw`^(?:[^"'\`]|${QUOTED}){0,1000}?\s(?:#|\/\/)\s`,
);

interface Span {
  start: number;
  end: number;
}

export function createCommentCheck(
  path: string,
  text: string,
): (index: number) => boolean {
  if (CODE.test(path)) return createCodeCheck(path, text);
  const spans = findComments(path, text);
  const isRead = spans !== undefined;
  const comments =
    spans ?? findSpans(text, MARKUP.test(path) ? HTML_COMMENT : BLOCK_COMMENT);
  return (index) => {
    if (isInside(comments, index)) return true;
    if (isRead) return false;
    const line = lineBefore(text, index);
    return COMMENTED_LINE.test(line) || COMMENT_AFTER_CODE.test(line);
  };
}

function createCodeCheck(path: string, text: string) {
  const firstBlock = text.indexOf("/*");
  const header = [...text.matchAll(HEADER_COMMENT)];
  const last = header.at(-1);
  const headerEnd = last === undefined ? 0 : last.index + last[0].length;
  const inHeader = header
    .filter(({ 1: comment = "" }) => !LOADS_A_FILE.test(comment.slice(2)))
    .map(({ 0: match, index }) => ({
      start: index,
      end: index + match.length,
    }));
  let comments: Span[] | undefined;
  return (index: number): boolean => {
    if (index < headerEnd) return isInside(inHeader, index);
    const isAfterMark =
      (firstBlock !== -1 && firstBlock < index) ||
      lineBefore(text, index + 1).includes("//");
    if (!isAfterMark) return false;
    comments ??= findComments(path, text) ?? [];
    return isInside(comments, index);
  };
}

const isInside = (spans: readonly Span[], index: number): boolean =>
  spans.some(({ start, end }) => start <= index && index < end);

const lineBefore = (text: string, index: number): string =>
  text.slice(text.lastIndexOf("\n", index - 1) + 1, index);

function findComments(path: string, text: string): Span[] | undefined {
  const script = readScript(path, text);
  if (script === undefined) return undefined;
  const comments = parseComments(script.code, script.lang);
  return CODE.test(path)
    ? comments
    : [...comments, ...findSpans(text, HTML_COMMENT)];
}

export function readScript(path: string, text: string): ScriptCode | undefined {
  const kind = scriptPartKind(path);
  if (kind !== undefined) return readScriptCode(kind, text);
  if (!CODE.test(path)) return undefined;
  const isTyped = /\.[cm]?ts$/.test(path);
  const lang = isTyped ? "ts" : path.endsWith(".tsx") ? "tsx" : "jsx";
  return { code: text, lang };
}

function parseComments(code: string, lang: ScriptLang): Span[] {
  const { comments, errors } = parseScript("a", code, { lang });
  if (errors.length > 0) return [];
  return comments.filter(({ value }) => !LOADS_A_FILE.test(value));
}

const findSpans = (text: string, pattern: RegExp): Span[] =>
  [...text.matchAll(pattern)].map(({ 0: match, index }) => ({
    start: index,
    end: index + match.length,
  }));
