import { parseScript } from "../parse-script";
import type { ScriptLang } from "../parser";
import { readScriptCode, scriptPartKind } from "../script-parts";
import type { ScriptCode } from "../script-parts";

const CODE = /\.[cm]?[jt]sx?$/;
const LOADS_A_FILE =
  /^\*[^]*(?:\bimport\(|@import\b)|^\/\s*<reference\b|@(?:jest|vitest)-environment\b/;
const MARKUP = /\.(?:x?html?|svg|xml)$/;
const HEADER_COMMENT = /\s*(?:\/\/[^\n]*|\/\*[^]*?\*\/)/gy;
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
  const header = CODE.test(path) ? findSpans(text, HEADER_COMMENT) : [];
  const headerEnd = header.at(-1)?.end ?? 0;
  const notes = header.filter(
    ({ start, end }) =>
      !LOADS_A_FILE.test(text.slice(start, end).trim().slice(2)),
  );
  let isComment: ((index: number) => boolean) | undefined;
  return (index) => {
    if (index < headerEnd) return isInside(notes, index);
    isComment ??= createFullCheck(path, text);
    return isComment(index);
  };
}

function createFullCheck(
  path: string,
  text: string,
): (index: number) => boolean {
  const spans = findComments(path, text);
  const isRead = spans !== undefined;
  const comments =
    spans ?? findSpans(text, MARKUP.test(path) ? HTML_COMMENT : BLOCK_COMMENT);
  return (index) => {
    if (isInside(comments, index)) return true;
    if (isRead) return false;
    const line = text.slice(text.lastIndexOf("\n", index - 1) + 1, index);
    return COMMENTED_LINE.test(line) || COMMENT_AFTER_CODE.test(line);
  };
}

const isInside = (spans: readonly Span[], index: number): boolean =>
  spans.some(({ start, end }) => start <= index && index < end);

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
