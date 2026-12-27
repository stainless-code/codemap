import { oxcParser } from "./lazy-packages";
import type { ScriptLang } from "./parser";

export const SCRIPT_PART_KINDS = ["astro", "mdx", "svelte", "vue"] as const;

export type ScriptPartKind = (typeof SCRIPT_PART_KINDS)[number];

const SCRIPT_PART_FILE = new RegExp(
  `\\.(?:${SCRIPT_PART_KINDS.join("|")})$`,
  "i",
);

export const hasScriptParts = (path: string): boolean =>
  SCRIPT_PART_FILE.test(path);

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
const JSX_COMMENT = "\\{\\s*/\\*[^]*?\\*/";
const ATTRIBUTE =
  /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const OPENING_TAG = `<([a-z][\\w:.-]*)(${TAG_REST})>`;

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
    code: keepPlaces(source, scripts.flatMap(toParts)),
    lang: readLang(scripts),
  };
}

function keepPlaces(source: string, parts: readonly Part[]): string {
  let code = "";
  for (const { start, text } of parts) {
    code += source.slice(code.length, start).replace(/[^\n]/g, " ") + text;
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

function toParts({
  tagStart,
  start,
  text,
  attributes,
  srcStart,
}: Script): Part[] {
  const src = attributes.get("src");
  if (src === undefined) return [{ start, text }];
  if (!isModulePath(src)) return [];
  const importStart = "import".padEnd(srcStart - 1 - tagStart);
  return [{ start: tagStart, text: `${importStart}"${src}"` }];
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
  const tags = new RegExp(`${HTML_COMMENT}|${OPENING_TAG}`, "gi");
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
    `${HTML_COMMENT}|${JSX_COMMENT}|\\{\\s*\`[^\`]*\`\\s*\\}|<(script)(?=[\\s/>])(${TAG_REST})>`,
    "gi",
  );
  const frontmatter = /^((?:\s|<!--[^]*?-->)*---)([^]*?)(?:\n[ \t]*---|$)/.exec(
    source,
  );
  if (frontmatter !== null) {
    parts.push({ start: frontmatter[1]!.length, text: frontmatter[2]! });
    tags.lastIndex = frontmatter[0].length;
  }
  for (let tag = tags.exec(source); tag !== null; tag = tags.exec(source)) {
    if (tag[1] === undefined) continue;
    const script = readScript(source, tag);
    tags.lastIndex = script.end;
    if ([...script.attributes.keys()].every((name) => name === "src")) {
      parts.push(...toParts(script));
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
  let at = MDX_FRONTMATTER.exec(source)?.[0].length ?? 0;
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
