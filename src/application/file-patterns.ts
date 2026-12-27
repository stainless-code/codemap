import type {
  Argument,
  CallExpression,
  Expression,
  ImportExpression,
  NewExpression,
  Node,
  Program,
} from "oxc-parser";

import { oxcParser } from "../lazy-packages";
import { parseScript } from "../parse-script";
import { readScript } from "./comments";
import {
  isGlob,
  lookUpContext,
  lookUpFolder,
  lookUpGlob,
  lookUpGlobs,
  lookUpPath,
} from "./file-lookups";
import type { LookupsInOrder, Home } from "./file-lookups";
import {
  createPathText,
  isJoin,
  nameOf,
  VARIABLE,
  withFolder,
} from "./path-text";
import type { PathText } from "./path-text";

export interface PatternPlace {
  index: number;
  lookups: LookupsInOrder;
}

interface Call {
  index: number;
  name: string;
  args: readonly Argument[];
  node: CallExpression | NewExpression | ImportExpression;
}

interface Setting {
  index: number;
  name: string;
  value: Node;
}

const CODE_ENDING = /\.[cm]?[jt]sx?$/;
const SETTING =
  "entities|entitiesTs|migrations|subscribers|seeds|seeders|factories|entry|entryPoints";
const FOLDER_LOADER =
  "requireAll|requireDir|requireDirectory|loadFiles|loadFilesSync";
const RUNNER =
  "node|nodemon|bun|deno|tsx|ts-node(?:-esm|-dev|-script)?|babel-node|swc-node|vite-node|jiti|zx|esbuild|tsup|tsdown";

const PLAIN_NAME = String.raw`\s*(?:\/\*[^*]*\*\/\s*)?(?:["'][^"'\n]*["']\s*[),]|\))`;
const LOADER = String.raw`(?:import|require)(?=\((?!${PLAIN_NAME}))|require\.context|fork|Worker|jiti|tsImport|${FOLDER_LOADER}|(?:spawn|execFile)(?:Sync)?(?=\(\s*(?:process\.|["'\`](?:${RUNNER})["'\`]))|cwd(?=\(\)\s*(?:,\s*["'\`]|[}+]))|dirname(?=\(__filename)`;
const AFTER_LOADER = String.raw`(?<=\b(?:${LOADER})\()`;
const COMMAND_TEXT = String.raw`\s*["'\`](?:${RUNNER})(?:["'],\s*\[?\s*["']|[ \t][^"'\`\n]*\/)`;
const PATH_SETTING = String.raw`(?<=\b(?:handler|${SETTING})["']?\s*:)\s*(?:[[{][^\]}]{0,300}?)?["'\`][^"'\`\n]*\/`;

// External: JavaScriptCore finds one character much faster than one of many words, so these start with one.
const LOADER_CALL = new RegExp(String.raw`\(${AFTER_LOADER}`);
const LOADER_SETTING = new RegExp(`:${PATH_SETTING}`);
const ANY_CALL = new RegExp(
  String.raw`\((?:${AFTER_LOADER}|(?=${COMMAND_TEXT}))`,
);
const ANY_SETTING = new RegExp(`:(?:${PATH_SETTING}|${COMMAND_TEXT})`);
const HANDLER =
  /:(?<=\b[Hh]andler["']?:)[ \t]*["']?([\w@./-]*[\w@-])\.\w+["']?(?=[\s,}]|$)/g;
const IS_PATH = /^[^\s:()]+$/;
const USED_META = /import\.meta\.(?:glob|webpackContext|url|dir|filename|path)/;
const LOADED_SETTING = new RegExp(`^(?:${SETTING})$`);
const LOADS_FOLDER = new RegExp(`^(?:${FOLDER_LOADER})$`);
const LOADS_MODULE = /^(?:import|require(?:\.resolve)?|jiti|tsImport)$/;
const STARTS_FILE = /^(?:(?:\w+\.)?fork|Worker)$/;
const STARTS_PROCESS = /^(?:\w+\.)?(?:execFile|spawn)(?:Sync)?$/;
const READS_FOLDER = /(?:^|\.)(?:opendir|readdir)(?:Sync)?$/;
const READS_GLOB =
  /(?:^|\.)(?:fg|fastGlob|glob|globby|globbySync|globSync)(?:\.\w+)?$/;
const SCANS_GLOB = /\.scan(?:Sync)?$/;
const CONFIG_OF_A_CHECKER = /(?:^|\/)\.?knip\.[^/]*$/;
const IS_RUNNER = new RegExp(`^(?:${RUNNER})$`);
const COMMAND = new RegExp(
  String.raw`(?<![\w.-])(?:${RUNNER})(?:["'],\s*\[?\s*["']([^"'\n]*)["']|[ \t]+(?:\\?["'])?([^\n"'\`&|;<>]*))`,
  "g",
);

export const mayLoadFiles = (code: string): boolean =>
  code.includes("__dirname") ||
  code.includes("child_process") ||
  (code.includes("import.meta.") && USED_META.test(code)) ||
  ANY_CALL.test(code) ||
  ANY_SETTING.test(code);

const mayLoadByPattern = (code: string): boolean =>
  code.includes("__dirname") ||
  USED_META.test(code) ||
  LOADER_CALL.test(code) ||
  LOADER_SETTING.test(code);

export function* findInText(
  text: string,
  home: Home,
  isPathOnly: boolean,
): Generator<PatternPlace> {
  for (const { 1: argument, 2: rest = "", index } of text.matchAll(COMMAND)) {
    for (const word of (argument ?? rest).split(/[\s\\]+/)) {
      if (word.startsWith("-") || !IS_PATH.test(word)) continue;
      if (isPathOnly && !word.includes("/")) continue;
      const lookUp = isGlob(word) ? lookUpGlob : lookUpPath;
      yield { index, lookups: lookUp(word, home, "process") };
    }
  }
  for (const { 1: path = "", index } of text.matchAll(HANDLER)) {
    if (isPathOnly && !path.includes("/")) continue;
    yield { index, lookups: lookUpPath(path, home, "process") };
  }
}

export function findInCode(
  path: string,
  source: string,
  home: Home,
): PatternPlace[] {
  if (CONFIG_OF_A_CHECKER.test(path) || !mayLoadByPattern(source)) return [];
  const script = readScript(path, source);
  if (script === undefined) return [];
  const { program, errors } = parseScript("a", script.code, {
    lang: script.lang,
  });
  if (errors.length > 0) return [];
  const { calls, settings, constants } = collect(program);
  const read = createPathText(constants);
  const isLoader = calls.some((call) => loadsAnyFile(call, read));
  const isAutoloader = source.includes("autoload");
  return [
    ...calls.flatMap((call) =>
      [
        ...findLoaded(call, read, home),
        ...(isLoader ? findRead(call, read, home) : []),
      ].map((lookups) => ({ index: call.index, lookups })),
    ),
    ...settings
      .filter(
        ({ name }) =>
          LOADED_SETTING.test(name) || (isAutoloader && name === "dir"),
      )
      .flatMap(({ index, value }) =>
        findInSetting(value, read, home).map((lookups) => ({ index, lookups })),
      ),
  ];
}

function collect(program: Program) {
  const calls: Call[] = [];
  const settings: Setting[] = [];
  const constants = new Map<string, Expression | null>();
  const onCall = (node: CallExpression | NewExpression): void => {
    const { start: index, arguments: args } = node;
    calls.push({ index, name: nameOf(node.callee), args, node });
  };
  new (oxcParser().Visitor)({
    CallExpression: onCall,
    NewExpression: onCall,
    ImportExpression: (node) => {
      const { start: index, source } = node;
      calls.push({ index, name: "import", args: [source], node });
    },
    Property: ({ start: index, key, value }) => {
      const name = key.type === "Literal" ? String(key.value) : nameOf(key);
      settings.push({ index, name, value });
    },
    VariableDeclaration: ({ kind, declarations }) => {
      for (const { id, init } of declarations) {
        if (id.type !== "Identifier") continue;
        const isOnlyOne = kind === "const" && !constants.has(id.name);
        constants.set(id.name, isOnlyOne ? init : null);
      }
    },
  }).visit(program);
  return { calls, settings, constants };
}

function loadsAnyFile({ name, args: [first] }: Call, read: PathText): boolean {
  if (first === undefined) return false;
  const text = read.text(first);
  if (LOADS_MODULE.test(name) || STARTS_FILE.test(name)) {
    return text === undefined || text.includes(VARIABLE);
  }
  return (
    STARTS_PROCESS.test(name) &&
    (nameOf(first) === "process.execPath" ||
      (text !== undefined && IS_RUNNER.test(text)))
  );
}

function findLoaded(
  { name, args, node }: Call,
  read: PathText,
  home: Home,
): LookupsInOrder[] {
  const [first, second, third] = args;
  if (name.startsWith("import.meta.glob")) {
    const base = read.text(read.option(second, "base"));
    const texts = read.texts(first);
    return lookUpGlobs(
      base === undefined ? texts : texts.map((text) => inBase(base, text)),
      home,
    );
  }
  if (name === "require.context") {
    return findInContext(first, second, third, read, home);
  }
  if (name === "import.meta.webpackContext") {
    const isDeep = read.option(second, "recursive");
    return findInContext(
      first,
      isDeep,
      read.option(second, "regExp"),
      read,
      home,
    );
  }
  if (LOADS_FOLDER.test(name)) {
    return args
      .flatMap((arg) => read.texts(arg))
      .map((text) =>
        isGlob(text)
          ? lookUpGlob(text, home, "process")
          : lookUpFolder(text, home),
      );
  }
  if (LOADS_MODULE.test(name)) {
    const text = first?.type === "Literal" ? undefined : read.text(first);
    return text === undefined ? [] : [lookUpPath(text, home, "module")];
  }
  if (STARTS_FILE.test(name)) {
    const text = read.text(first);
    return text === undefined ? [] : [lookUpPath(text, home, "process")];
  }
  if (isJoin(name) || name === "URL") {
    const text = read.text(node);
    if (text === undefined) return [];
    if (text.includes(VARIABLE) && !CODE_ENDING.test(text)) return [];
    return [lookUpPath(text, home, "process")];
  }
  return [];
}

function findInContext(
  folder: Node | undefined,
  isDeep: Node | undefined,
  names: Node | undefined,
  read: PathText,
  home: Home,
): LookupsInOrder[] {
  const text = read.text(folder);
  if (text === undefined) return [];
  const deep = read.valueOf(isDeep);
  const pattern = read.valueOf(names);
  return [
    lookUpContext(
      text,
      home,
      !(deep?.type === "Literal" && deep.value === false),
      pattern?.type === "Literal" && pattern.value instanceof RegExp
        ? new RegExp(pattern.value.source, pattern.value.flags.replace("g", ""))
        : undefined,
    ),
  ];
}

function findRead(
  { name, args: [first, second], node }: Call,
  read: PathText,
  home: Home,
): LookupsInOrder[] {
  if (READS_FOLDER.test(name)) {
    const text = read.text(first);
    return text === undefined ? [] : [lookUpFolder(text, home)];
  }
  if (isJoin(name)) {
    const text = read.text(node);
    return text?.includes(VARIABLE) ? [lookUpPath(text, home, "process")] : [];
  }
  const base = read.text(read.option(second, "cwd"));
  if (SCANS_GLOB.test(name) && node.type === "CallExpression") {
    const glob =
      node.callee.type === "MemberExpression"
        ? read.text(node.callee.object)
        : undefined;
    const folder = read.text(first) ?? read.text(read.option(first, "cwd"));
    return glob === undefined
      ? []
      : [lookUpGlob(inBase(folder, glob), home, "process")];
  }
  if (!READS_GLOB.test(name) || node.type !== "CallExpression") return [];
  return read
    .texts(first)
    .map((text) => lookUpGlob(inBase(base, text), home, "process"));
}

function findInSetting(
  value: Node,
  read: PathText,
  home: Home,
): LookupsInOrder[] {
  return read.texts(value).flatMap((text) => {
    if (!text.includes("/")) return [];
    if (isGlob(text)) return [lookUpGlob(text, home, "process")];
    if (CODE_ENDING.test(text)) return [];
    return [lookUpFolder(text, home)];
  });
}

const inBase = (folder: string | undefined, glob: string): string => {
  if (folder === undefined) return glob;
  return glob.startsWith("!")
    ? `!${withFolder(folder, glob.slice(1))}`
    : withFolder(folder, glob);
};
