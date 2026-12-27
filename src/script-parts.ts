import { oxcParser } from "./lazy-packages";
import type { ScriptLang } from "./parser";

export const SCRIPT_PART_KINDS = ["astro", "mdx", "svelte", "vue"] as const;

export type ScriptPartKind = (typeof SCRIPT_PART_KINDS)[number];

export const hasScriptParts = (path: string): boolean =>
  scriptPartKind(path) !== undefined;

export interface ScriptCode {
  code: string;
  lang: ScriptLang;
}

interface Part {
  start: number;
  text: string;
}

interface Script extends Part {
  tagStart: number;
  end: number;
  attributes: ReadonlyMap<string, string>;
  srcStart: number;
}

const TAG_REST = `(?:"[^"]*"|'[^']*'|[^"'>])*`;
const HTML_COMMENT = "<!--[^]*?-->";
const LEADING_COMMENTS = new RegExp(`^(?:\\s|${HTML_COMMENT})*`);
const JSX_COMMENT = "\\{\\s*/\\*[^]*?\\*/";
const QUOTED = [`"`, "'", "`"]
  .map((quote) => `${quote}(?:\\\\[^]|[^${quote}\\\\])*${quote}`)
  .join("|");
const TEXT_IN_BRACES = `\\{\\s*(?:@html\\s*)?(?:${QUOTED})\\s*\\}`;
const ATTRIBUTE =
  /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const OPENING_TAG = `<([a-z][\\w:.-]*)(${TAG_REST})>`;

export function scriptPartKind(path: string): ScriptPartKind | undefined {
  const ending = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return SCRIPT_PART_KINDS.find((kind) => kind === ending);
}

export function readScriptCode(
  kind: ScriptPartKind,
  source: string,
): ScriptCode {
  if (kind === "mdx") {
    return { code: keepPlaces(source, findMdxCode(source)), lang: "jsx" };
  }
  if (kind === "astro") {
    return { code: keepPlaces(source, findAstroCode(source)), lang: "ts" };
  }
  const scripts = findTopLevelScripts(source);
  return {
    code: keepPlaces(
      source,
      scripts.flatMap((script) => toParts(source, script)),
    ),
    lang: readLang(scripts),
  };
}

const blank = (text: string): string => text.replace(/[^\n]/g, " ");

function keepPlaces(source: string, parts: readonly Part[]): string {
  let code = "";
  for (const { start, text } of parts) {
    code += blank(source.slice(code.length, start)) + text;
    if (source[code.length] !== "\n") code += ";";
  }
  return code;
}

function readLang(scripts: readonly Script[]): ScriptLang {
  const lang = scripts
    .map(({ attributes }) => attributes.get("lang"))
    .find((value) => value !== undefined);
  if (lang === "typescript") return "ts";
  return lang === "ts" || lang === "tsx" || lang === "jsx" ? lang : "js";
}

function toParts(
  source: string,
  { tagStart, start, text: code, attributes, srcStart }: Script,
): Part[] {
  const src = attributes.get("src");
  if (src === undefined) return [{ start, text: code }];
  if (!isModulePath(src)) return [];
  const keyword = "import";
  const between = source.slice(tagStart + keyword.length, srcStart - 1);
  const text = `${keyword}${blank(between)}"${src}"`;
  return [{ start: tagStart, text }];
}

const isModulePath = (src: string): boolean =>
  /^(?!\/|[a-z][a-z+.-]*:)[^"'{\\\n]+$/i.test(src);

function readScript(source: string, tag: RegExpExecArray): Script {
  const rest = tag[2]!;
  const start = tag.index + tag[0].length;
  const closing = /<\/script/gi;
  closing.lastIndex = start;
  const end = rest.endsWith("/")
    ? start
    : (closing.exec(source)?.index ?? source.length);
  return {
    tagStart: tag.index,
    start,
    end,
    text: source.slice(start, end),
    attributes: new Map(
      [...rest.matchAll(ATTRIBUTE)].map(([, name, ...values]) => [
        name!,
        values.find((value) => value !== undefined) ?? "",
      ]),
    ),
    srcStart:
      tag.index +
      "<script".length +
      rest.search(/(?<=\ssrc\s*=\s*["']?)[^\s"'=]/),
  };
}

function findTopLevelScripts(source: string): Script[] {
  const scripts: Script[] = [];
  const tags = new RegExp(
    `${HTML_COMMENT}|${TEXT_IN_BRACES}|${OPENING_TAG}`,
    "gi",
  );
  for (let tag = tags.exec(source); tag !== null; tag = tags.exec(source)) {
    const [, name, rest] = tag;
    if (name === undefined) continue;
    if (name === "script") {
      const script = readScript(source, tag);
      scripts.push(script);
      tags.lastIndex = script.end;
    } else if (!rest!.endsWith("/")) {
      tags.lastIndex = findElementEnd(source, name, tags.lastIndex);
    }
  }
  return scripts;
}

function findElementEnd(source: string, name: string, from: number): number {
  const tags = new RegExp(
    `${HTML_COMMENT}|<(/?)${name}(?=[\\s/>])(${TAG_REST})>`,
    "gi",
  );
  tags.lastIndex = from;
  let depth = 1;
  for (let tag = tags.exec(source); tag !== null; tag = tags.exec(source)) {
    const [, slash, rest] = tag;
    if (slash === "/") depth--;
    else if (rest !== undefined && !rest.endsWith("/")) depth++;
    if (depth === 0) return tags.lastIndex;
  }
  return from;
}

/** External: Astro bundles a script only when it has no attribute but `src`. https://docs.astro.build/en/guides/client-side-scripts/#script-processing */
function findAstroCode(source: string): Part[] {
  const parts: Part[] = [];
  const tags = new RegExp(
    `${HTML_COMMENT}|${JSX_COMMENT}|${TEXT_IN_BRACES}|<(script)(?=[\\s/>])(${TAG_REST})>|<[a-z](?:"[^"\\n]*"|'[^'\\n]*'|[^"'<>])*>`,
    "gi",
  );
  const frontmatter = /---([^]*?)(?:\n[ \t]*---|$)/y;
  frontmatter.lastIndex = LEADING_COMMENTS.exec(source)![0].length;
  const start = frontmatter.lastIndex + "---".length;
  const [, text] = frontmatter.exec(source) ?? [];
  if (text !== undefined) {
    parts.push({ start, text });
    tags.lastIndex = frontmatter.lastIndex;
  }
  for (let tag = tags.exec(source); tag !== null; tag = tags.exec(source)) {
    if (tag[1] === undefined) continue;
    const script = readScript(source, tag);
    tags.lastIndex = script.end;
    if ([...script.attributes.keys()].every((name) => name === "src")) {
      parts.push(...toParts(source, script));
    }
  }
  return parts;
}

const MDX_FRONTMATTER =
  /^\uFEFF?---[ \t]*\r?\n(?:[^]*?\n)?---[ \t]*(?:\r?\n|$)/;
const MDX_CODE = /(?:import|export)\s/y;
const MDX_FENCE =
  "(?:(?:[-*+>]|\\d+[.)])[ \\t]+)*(`{3,}(?![^\\n]*`)|~{3,})(?:[^]*?\\n[ \\t>]*\\1[`~]*[ \\t]*\\r?$|[^]*)";
const MDX_BLOCK = new RegExp(
  `[ \\t]*(?:${MDX_FENCE}|(?:${HTML_COMMENT}|${JSX_COMMENT})[^\\n]*)|[^\\n]*`,
  "my",
);
const MDX_PARAGRAPH =
  /^(?!\s*(?:$|#{1,6}\s|[<{]|`{3}|~{3}|:::|=+\s*$|(?:[*_-][ \t]*){3,}$))/;

function findMdxCode(source: string): Part[] {
  const parts: Part[] = [];
  const byteOrderMark = source.startsWith("\uFEFF") ? 1 : 0;
  let at = MDX_FRONTMATTER.exec(source)?.[0].length ?? byteOrderMark;
  let isInParagraph = false;
  while (at < source.length) {
    MDX_CODE.lastIndex = at;
    MDX_BLOCK.lastIndex = at;
    let text = "";
    if (!isInParagraph && MDX_CODE.test(source)) {
      text = readMdxCode(source, at);
      parts.push({ start: at, text });
    } else {
      text = MDX_BLOCK.exec(source)?.[0] ?? "";
      isInParagraph = MDX_PARAGRAPH.test(text);
    }
    at += text.length + 1;
  }
  return parts;
}

/** External: MDX ends such a block at the first blank line where the code is complete. https://github.com/micromark/micromark-extension-mdxjs-esm#syntax */
function readMdxCode(source: string, start: number): string {
  const blankLines = /\r?\n[ \t]*(?=\r?\n|$)/g;
  blankLines.lastIndex = start;
  let text: string;
  do {
    text = source.slice(start, blankLines.exec(source)?.index);
  } while (start + text.length < source.length && !isComplete(text));
  return text;
}

const isComplete = (code: string): boolean =>
  oxcParser().parseSync("block.jsx", code, { lang: "jsx" }).errors.length === 0;
