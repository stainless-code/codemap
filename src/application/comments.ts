import { oxcParser } from "../lazy-packages";
import type { ScriptLang } from "../parser";
import { readScriptCode, scriptPartKind } from "../script-parts";

const CODE = /\.[cm]?[jt]sx?$/;
const LOADS_A_FILE =
  /^\*[^]*(?:\bimport\(|@import\b)|^\/\s*<reference\b|@(?:jest|vitest)-environment\b/;
const MARKUP = /\.(?:x?html?|svg|xml)$/;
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
  const spans = findComments(path, text);
  const isRead = spans !== undefined;
  const comments =
    spans ?? findSpans(text, MARKUP.test(path) ? HTML_COMMENT : BLOCK_COMMENT);
  return (index) => {
    if (comments.some(({ start, end }) => start <= index && index < end)) {
      return true;
    }
    if (isRead) return false;
    const line = text.slice(text.lastIndexOf("\n", index - 1) + 1, index);
    return COMMENTED_LINE.test(line) || COMMENT_AFTER_CODE.test(line);
  };
}

function findComments(path: string, text: string): Span[] | undefined {
  const kind = scriptPartKind(path);
  if (kind !== undefined) {
    const { code, lang } = readScriptCode(kind, text);
    return [...parseComments(code, lang), ...findSpans(text, HTML_COMMENT)];
  }
  if (!CODE.test(path)) return undefined;
  const isTyped = /\.[cm]?ts$/.test(path);
  const lang = isTyped ? "ts" : path.endsWith(".tsx") ? "tsx" : "jsx";
  return parseComments(text, lang);
}

function parseComments(code: string, lang: ScriptLang): Span[] {
  const { comments, errors } = oxcParser().parseSync("a", code, { lang });
  if (errors.length > 0) return [];
  return comments.filter(({ value }) => !LOADS_A_FILE.test(value));
}

const findSpans = (text: string, pattern: RegExp): Span[] =>
  [...text.matchAll(pattern)].map(({ 0: match, index }) => ({
    start: index,
    end: index + match.length,
  }));
