#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";

import { parseSync } from "oxc-parser";

const USAGE = `usage: bun rust/tasks/shake-files.ts <folder> <list> <out> <first seed> <count>

Takes files of a project and breaks them: cut off, mixed, with emoji, other line
breaks, strange spaces, and syntax that nobody writes on purpose. The same seed
gives the same file. Compare them with \`compare-files.ts <out> <out>/list\`.`;

const [root, list, out, firstSeed, count] = process.argv.slice(2);
if (count === undefined) {
  console.error(USAGE);
  process.exit(2);
}
/** Syntax that real projects rarely have. */
function sourcesOf(cases: string): string[] {
  const file = join(
    import.meta.dir,
    `../crates/codemap_js/tests/cases/${cases}.jsonl`,
  );
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  return [
    ...new Set(
      lines.map((line) => (JSON.parse(line) as { source: string }).source),
    ),
  ];
}
const SNIPPETS = sourcesOf("syntax");
const PART_SNIPPETS = sourcesOf("scripts");
const LARGEST = 40_000;
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cjs", ".d.ts"];
const WITH_PARTS = [".vue", ".svelte", ".astro", ".mdx"];
const NAMES = [
  "test",
  "require",
  "this",
  "undefined",
  "default",
  "global",
  "Object",
  "Promise",
  "vi",
  "process",
  "const",
  "constructor",
  "__proto__",
];
const TOKENS = [
  ..."(){}[]<>,;:?!.=+-*/%&|^~@#`'\"\\$",
  ..."--- ``` ~~~~ <script </script> <script> <style> </style> /> src= lang= {/* */} {@html".split(
    " ",
  ),
  ..."=> ?. ... ?? && || == === ++ -- ** += ??= <!-- --> // /* */ /** ${".split(
    " ",
  ),
  ..."async await yield function class extends implements interface type enum namespace module declare abstract static readonly private public protected override accessor get set new delete typeof void in of instanceof as satisfies is asserts infer keyof unique import export default from return throw try catch finally if else for while do switch case break continue var let const using null undefined true false 0 1n 1_000 0x1f 1e999 /x/g /(/ this super".split(
    " ",
  ),
];
const SPACES = [
  "\u00A0",
  "\u2028",
  "\u2029",
  "\uFEFF",
  "\u3000",
  "\u000B",
  "\u000C",
  "\u0085",
  "\u180E",
  "\r",
  "\t",
];
const WIDE = [
  "😀",
  "é",
  "日本",
  "\u{1F468}\u200D\u{1F469}",
  "ß",
  "\uD83D",
  "ª",
];

/** The same numbers for the same seed. */
function createRandom(seed: number): (below: number) => number {
  let state = seed * 2_654_435_761 + 1;
  return (below) => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

type Random = ReturnType<typeof createRandom>;

const pick = <T>(random: Random, items: readonly T[]): T =>
  items[random(items.length)]!;

const TOKEN = /[\w$]+|"[^"\n]*"|'[^'\n]*'|[^\s\w$]/g;

function randomToken(random: Random, text: string): RegExpExecArray | null {
  TOKEN.lastIndex = random(text.length + 1);
  return TOKEN.exec(text) as RegExpExecArray | null;
}

function replaceAt(text: string, at: number, length: number, by: string) {
  return text.slice(0, at) + by + text.slice(at + length);
}

const CHANGES: readonly ((
  text: string,
  random: Random,
  other: string,
) => string)[] = [
  (text, random) => text.slice(0, random(text.length)),
  (text, random) => text.slice(random(text.length)),
  (text, random, other) => {
    const from = random(other.length);
    const part = other.slice(from, from + random(800));
    return replaceAt(text, random(text.length + 1), random(40), part);
  },
  (text) => text.replaceAll("\n", "\r\n"),
  (text) => text.replaceAll("\n", "\r"),
  (text, random) => `\uFEFF${text.slice(random(3))}`,
  (text, random) =>
    replaceAt(text, random(text.length + 1), 0, pick(random, SPACES)),
  (text, random) => {
    const space = pick(random, SPACES);
    return text.replaceAll(/ /g, () => (random(6) === 0 ? space : " "));
  },
  (text, random) =>
    replaceAt(text, random(text.length + 1), 0, pick(random, WIDE)),
  (text, random) => {
    const wide = pick(random, WIDE);
    return text.replaceAll(/(["'`])(?=\w)/g, (quote) =>
      random(4) === 0 ? quote + wide : quote,
    );
  },
  (text, random) => {
    const token = randomToken(random, text);
    return token ? replaceAt(text, token.index, token[0].length, "") : text;
  },
  (text, random) => {
    const token = randomToken(random, text);
    const by = pick(random, random(3) === 0 ? NAMES : TOKENS);
    return token ? replaceAt(text, token.index, token[0].length, by) : text;
  },
  (text, random) => {
    const [a, b] = [randomToken(random, text), randomToken(random, text)];
    return a && b ? replaceAt(text, a.index, a[0].length, b[0]) : text;
  },
  (text, random) =>
    replaceAt(text, random(text.length + 1), 0, ` ${pick(random, TOKENS)} `),
  (text, random) => {
    const token = randomToken(random, text);
    if (!token || !/^[a-z]/i.test(token[0])) return text;
    const escaped = `\\u{${token[0].codePointAt(0)!.toString(16)}}${token[0].slice(1)}`;
    return replaceAt(text, token.index, token[0].length, escaped);
  },
];

function isReadable(text: string, extension: string): boolean {
  if (WITH_PARTS.includes(extension)) return true;
  try {
    return parseSync(`a${extension}`, text).program.body.length > 0;
  } catch {
    return false;
  }
}

/** oxc reads nothing of a file with a fatal error, so most of those are taken back. */
function changed(
  text: string,
  extension: string,
  random: Random,
  change: (text: string) => string,
): string {
  const next = change(text);
  return isReadable(next, extension) || random(12) === 0 ? next : text;
}

function withSnippet(
  text: string,
  snippets: readonly string[],
  random: Random,
) {
  const lines = text.split("\n");
  lines.splice(random(lines.length + 1), 0, pick(random, snippets));
  return lines.join("\n");
}

const paths = readFileSync(list!, "utf8").trimEnd().split("\n");
const read = (random: Random) =>
  readFileSync(join(root!, pick(random, paths)), "utf8").slice(0, LARGEST);

const written: string[] = [];
for (let i = 0; i < Number(count); i++) {
  const seed = Number(firstSeed) + i;
  const random = createRandom(seed);
  const path = pick(random, paths);
  const hasParts = WITH_PARTS.includes(extname(path));
  const extensions = hasParts ? WITH_PARTS : EXTENSIONS;
  const snippets = hasParts ? PART_SNIPPETS : SNIPPETS;
  const extension = random(3) === 0 ? pick(random, extensions) : extname(path);
  const isFile = random(4) > 0;
  let text = isFile ? readFileSync(join(root!, path), "utf8") : "";
  text = text.slice(0, LARGEST);
  const change = (by: (text: string) => string) => {
    text = changed(text, extension, random, by);
  };
  for (let i = random(isFile ? 8 : 20); i > 0; i--) {
    change((before) => withSnippet(before, snippets, random));
  }
  for (let i = random(6); i > 0; i--) {
    change((before) => pick(random, CHANGES)(before, random, read(random)));
  }
  const folder = pick(random, ["src", "src/__tests__", "types"]);
  const name = `${folder}/${seed}${extension}`;
  mkdirSync(dirname(join(out!, name)), { recursive: true });
  writeFileSync(join(out!, name), text);
  written.push(name);
}
writeFileSync(join(out!, "list"), written.join("\n"));
