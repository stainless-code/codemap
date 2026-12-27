import { posix } from "node:path";

import type {
  CallExpression,
  Expression,
  ImportExpression,
  Node,
} from "oxc-parser";

import { oxcParser } from "../lazy-packages";
import { parseScript } from "../parse-script";
import { readScript } from "./comments";

export interface PatternUse {
  index: number;
  places: string[][];
  isNamed?: (path: string) => boolean;
}

interface Call {
  node: CallExpression | ImportExpression;
  name: string;
  args: readonly Node[];
}

const VARIABLE = "\0";
const ENDING = ".{ts,tsx,js,jsx,mts,mjs,cts,cjs}";

const COMMAND =
  /(?<![\w.-])(?:node|nodemon|bun|deno|tsx|ts-node|esbuild|tsup)[ \t"',[]+([^\n`&|;<>]*)/g;
const HANDLER = /\bhandler["']?:\s*["']?([\w@./-]+)\.\w+/gi;

const LOADS_A_VARIABLE =
  /\((?:(?<=\brequire\.context\()|(?<=\b(?:import|require)\()\s*(?:\/\*[^*]*\*\/\s*)?(?:`[^`]*\$|["'][^"'\n]*["']\s*\+))/;
const JOINS_A_VARIABLE =
  /\b(?:join|resolve)\([^()]*,\s*(?:[\w.]+\s*[,)+]|`[^`]*\$)/;
const USED_META = /import\.meta\.(?:glob|dirname)/;

export function* findCommandWords(text: string) {
  for (const { 1: rest = "", index } of text.matchAll(COMMAND)) {
    for (const part of rest.split(/\s+/)) {
      const word = /^["'\\[]*([\w./*{@][^"'\\]*)/.exec(part)?.[1];
      if (word !== undefined) yield { index, word };
    }
  }
}

export const findHandlers = (text: string) =>
  [...text.matchAll(HANDLER)].map(({ 1: word = "", index }) => ({
    index,
    word,
  }));

export const mayUsePatterns = (code: string): boolean =>
  (code.includes("import.meta.") && USED_META.test(code)) ||
  (code.includes("__dirname") && JOINS_A_VARIABLE.test(code)) ||
  LOADS_A_VARIABLE.test(code);

export function findPatterns(
  ...file: Parameters<typeof readPatterns>
): PatternUse[] {
  try {
    return readPatterns(...file);
  } catch (error) {
    // External: V8 and JavaScriptCore throw a RangeError when code nests too deep to walk.
    if (error instanceof RangeError) return [];
    throw error;
  }
}

function readPatterns(
  path: string,
  text: string,
  packageFolder: string,
): PatternUse[] {
  const script = readScript(path, text);
  if (script === undefined) return [];
  const { program } = parseScript("a", script.code, { lang: script.lang });
  const calls: Call[] = [];
  const constants = new Map<string, Expression | null>();
  new (oxcParser().Visitor)({
    CallExpression: (node) => {
      calls.push({ node, name: nameOf(node.callee), args: node.arguments });
    },
    ImportExpression: (node) => {
      calls.push({ node, name: "import", args: [node.source] });
    },
    VariableDeclarator: ({ id, init }) => {
      if (id.type !== "Identifier") return;
      constants.set(id.name, constants.has(id.name) ? null : init);
    },
  }).visit(program);
  const reader = createReader(constants);
  const folder = posix.dirname(path);
  const toPlaces = (glob: string) => placesOf(glob, folder, packageFolder);
  return calls.flatMap((call) =>
    readCall(call, reader, toPlaces, folder).map((use) => ({
      index: call.node.start,
      ...use,
    })),
  );
}

function readCall(
  { node, name, args: [first, second, third] }: Call,
  { textOf, valueOf }: ReturnType<typeof createReader>,
  toPlaces: (glob: string) => string[],
  folder: string,
): Omit<PatternUse, "index">[] {
  if (first === undefined) return [];
  if (/^import\.meta\.glob(?:Eager)?$/.test(name)) {
    const list = valueOf(first);
    const items = list?.type === "ArrayExpression" ? list.elements : [first];
    const globs = items.map((item) => belowVariable(textOf(item)));
    const excluded = globs
      .filter((glob) => glob.startsWith("!"))
      .flatMap((glob) => toPlaces(glob.slice(1)).map((place) => `!${place}`));
    return globs.map((glob) => ({
      places: toPlaces(glob).map((place) => [place, ...excluded]),
    }));
  }
  if (name === "require.context") {
    const text = textOf(first);
    const isDeep = !(second?.type === "Literal" && second.value === false);
    const names = third?.type === "Literal" ? third.value : undefined;
    const start = posix.join(
      text.startsWith(".")
        ? posix.join("/", folder, text)
        : text.replace(/^[^/]*/, ""),
      "/",
    );
    const nameIn = (path: string) =>
      `./${path.slice(path.indexOf(start) + start.length)}`;
    return [
      {
        places: toPlaces(asGlob(text)).map((place) => [
          `${place}/${isDeep ? "**" : "*"}`,
        ]),
        isNamed: (path) =>
          !(names instanceof RegExp) || nameIn(`/${path}`).search(names) !== -1,
      },
    ];
  }
  if (first.type !== "Literal" && /^(?:import|require)$/.test(name)) {
    return [{ places: toPlaces(asGlob(textOf(first))).map(withEndings) }];
  }
  const joined = isJoin(name) ? textOf(node) : "";
  return /^\.[^]*\w/.test(joined)
    ? [{ places: toPlaces(asGlob(joined)).map(withEndings) }]
    : [];
}

function createReader(constants: ReadonlyMap<string, Expression | null>) {
  function valueOf(node: Node | null | undefined, depth = 0): Node | undefined {
    if (node == null || depth > 9) return undefined;
    if (node.type === "Identifier") {
      return valueOf(constants.get(node.name), depth + 1);
    }
    if (node.type !== "MemberExpression") return node;
    const object = valueOf(node.object, depth + 1);
    if (object?.type !== "ObjectExpression") return undefined;
    for (const one of object.properties) {
      if (one.type === "Property" && nameOf(one.key) === nameOf(node.property))
        return valueOf(one.value, depth + 1);
    }
    return undefined;
  }

  function textOf(from: Node | null | undefined, depth = 0): string {
    if (from == null || depth > 9) return VARIABLE;
    if (/^(?:__dirname|import\.meta\.dirname)$/.test(nameOf(from))) return ".";
    const node = valueOf(from);
    const read = (part: Node | undefined) => textOf(part, depth + 1);
    switch (node?.type) {
      case "Literal": {
        return typeof node.value === "string" ? node.value : VARIABLE;
      }
      case "TemplateLiteral": {
        const { quasis, expressions } = node;
        return quasis
          .map(
            ({ value }, i) =>
              value.cooked +
              (i < expressions.length ? read(expressions[i]) : ""),
          )
          .join("");
      }
      case "BinaryExpression": {
        return node.operator === "+"
          ? read(node.left) + read(node.right)
          : VARIABLE;
      }
      case "CallExpression": {
        return isJoin(nameOf(node.callee))
          ? node.arguments.map(read).join("/")
          : VARIABLE;
      }
      default: {
        return VARIABLE;
      }
    }
  }

  return { textOf, valueOf };
}

function nameOf(node: Node): string {
  switch (node.type) {
    case "Identifier": {
      return node.name;
    }
    case "MetaProperty": {
      return "import.meta";
    }
    case "MemberExpression": {
      return `${nameOf(node.object)}.${node.computed ? "?" : nameOf(node.property)}`;
    }
    default: {
      return "?";
    }
  }
}

const isJoin = (name: string): boolean =>
  /(?:^|\.)(?:join|resolve)$/.test(name);

function belowVariable(glob: string): string {
  const variable = glob.indexOf(VARIABLE);
  if (variable === -1) return glob;
  const start = glob.slice(0, glob.lastIndexOf("/", variable) + 1);
  return /^[^!]/.test(start) ? `${start}**` : "";
}

const escapeGlob = (text: string): string =>
  text.replace(/[()[\]{}!*?+@|\\]/g, "\\$&");

const asGlob = (text: string): string =>
  escapeGlob(text).replaceAll(VARIABLE, "*").replace(/\*+/g, "*");

const withEndings = (glob: string): string[] => {
  if (/\.[cm]?tsx?$/.test(glob)) return [glob];
  const start = glob.replace(/\.[cm]?jsx?$/, "");
  return [start + ENDING, `${start}/index${ENDING}`];
};

function placesOf(
  glob: string,
  folder: string,
  packageFolder: string,
): string[] {
  const inPackage = escapeGlob(packageFolder);
  if (glob.startsWith(".")) return [posix.join(escapeGlob(folder), glob)];
  if (glob.startsWith("/")) return [posix.join(inPackage, glob), glob.slice(1)];
  if (glob.startsWith("**")) return [glob];
  const aliased = /^\\?[@~#$][^/]*(\/.+)$/.exec(glob)?.[1];
  if (aliased === undefined) return [];
  return ["src", "", "**"].map((start) =>
    posix.join(inPackage, start, aliased),
  );
}
