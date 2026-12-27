import { posix } from "node:path";

import { packageNameOfSpecifier } from "../own-packages";
import { isRecord } from "./package-manifests";
import type { Manifest } from "./package-manifests";
import {
  commandPlacesIn,
  commandPlacesInYaml,
  isScript,
  isYamlWithScripts,
  withoutComments,
} from "./script-commands";

export type SoughtNames = ReadonlySet<string>;

export interface FoundName {
  line: number | null;
  stands: "in a setting" | "as a command" | "in other text";
}
export type FoundNames = ReadonlyMap<string, FoundName>;

const CODE = /\.[cm]?[jt]sx?$/;
const NO_CONFIG =
  /(?:\.(?:md|mdx|mdc|txt|lock|vue|svelte|astro)|^(?:package-lock|npm-shrinkwrap)\.json|^pnpm-(?:lock|workspace)\.yaml|^\.yarnrc\.yml)$/i;

export function isConfigFile(
  path: string,
  isIndexed: (path: string) => boolean,
): boolean {
  const name = posix.basename(path);
  if (NO_CONFIG.test(name)) return false;
  if (name.endsWith(".css")) return true;
  const folder = posix.dirname(path);
  return (
    folder === "." ||
    isScript(path) ||
    isConfigName(name) ||
    /(?:^|\/)\./.test(folder) ||
    isIndexed(`${folder}/package.json`)
  );
}

function isConfigName(name: string): boolean {
  return /^\.|config/i.test(name);
}

const FIELDS_WITHOUT_USE: ReadonlySet<string> = new Set([
  "name",
  "version",
  "description",
  "keywords",
  "author",
  "contributors",
  "license",
  "homepage",
  "repository",
  "bugs",
  "funding",
  "engines",
  "packageManager",
  "files",
  "main",
  "module",
  "types",
  "typings",
  "exports",
  "bin",
  "workspaces",
  "catalog",
  "catalogs",
  "publishConfig",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "peerDependenciesMeta",
  "dependenciesMeta",
  "bundledDependencies",
  "bundleDependencies",
  "resolutions",
  "overrides",
  "pnpm",
]);

const WORD = /@?[\w.][\w./@-]*/g;
const PACKAGE_OR_SCOPE =
  /^(?:@[\w.~-]+|(?:@[\w.~-]+\/)?(?=.*[a-z])[a-z\d][\w.-]*)$/i;
const ONE_LINE_STRING =
  /"([^"\\\n]*(?:\\.[^"\\\n]*)*)"|'([^'\\\n]*(?:\\.[^'\\\n]*)*)'|`([^`\\\n]*(?:\\.[^`\\\n]*)*)`/g;
const STRING_OR_KEY = new RegExp(
  `${ONE_LINE_STRING.source}|(?<![\\w$])([\\w$]+)(?=\\s*:)`,
  "g",
);
const CSS_PLUGIN = /@plugin\s+(?:"([^"\n]+)"|'([^'\n]+)')/g;
const RUNNER_AND_COMMAND = /^\s*\S+(?:\s+\S+)?/;

const TOOL_IN_FILE_NAME =
  /^\.?([\w-]+?)(?:rc(?:\.\w+)*|[.-]config(?:\.\w+)*|\.(?:json|ya?ml|toml))$/;

export function importedName(name: string): string {
  if (name === "bun-types") return "bun";
  return name.startsWith("@types/")
    ? name.slice("@types/".length).replace(/^([^_]+)__/, "@$1/")
    : name;
}

/** External: https://eslint.org/docs/v8.x/use/configure/plugins#naming-convention */
export function shortNameOf(name: string): string | null {
  const [, scope, tool, rest] =
    /^(?:(@[^/]+)\/)?([a-z\d]+)-[a-z\d]+(?:-(.+))?$/.exec(name) ?? [];
  const shortName = [scope, rest].filter(Boolean).join("/");
  return shortName === "" ? null : `${tool}:${shortName}`;
}

function toolOf(name: string): string | undefined {
  return /^\.?(?!config\b)([a-z\d]+?)(?:rc(?![a-z])|[^a-z\d]|$)/.exec(
    name,
  )?.[1];
}

export function namesInConfigFile(
  path: string,
  text: string,
  sought: SoughtNames,
): FoundNames {
  const found = new Map<string, FoundName>();
  const name = posix.basename(path);
  const tool =
    isConfigName(name) || name.endsWith(".json") ? toolOf(name) : undefined;
  const lineAt = createForwardLineCounter(text);
  const commandPlaces = isScript(path)
    ? commandPlacesIn(text)
    : isYamlWithScripts(path)
      ? commandPlacesInYaml(text)
      : undefined;
  for (const { part, start } of partsOf(name, text)) {
    addNames(found, sought, part, {
      tool,
      commandPlaces,
      lineOf: (index) => lineAt(start + index),
    });
  }
  const namedAfter = name.startsWith("tsconfig.")
    ? "typescript"
    : TOOL_IN_FILE_NAME.exec(name)?.[1];
  if (
    namedAfter !== undefined &&
    sought.has(namedAfter) &&
    !found.has(namedAfter)
  ) {
    found.set(namedAfter, { line: null, stands: "in a setting" });
  }
  return found;
}

export function namesInManifest(
  { text, fields }: Manifest,
  sought: SoughtNames,
): FoundNames {
  const found = new Map<string, FoundName>();
  for (const [field, value] of Object.entries(fields)) {
    if (FIELDS_WITHOUT_USE.has(field)) continue;
    const lineAt = createForwardLineCounter(text);
    let from = findField(text, field, value);
    const add = (
      string: string,
      part: string,
      meaning: Pick<Part, "tool" | "commandPlaces">,
    ): void => {
      const at = text.indexOf(JSON.stringify(string), from);
      if (at !== -1) from = at;
      addNames(found, sought, part, {
        ...meaning,
        lineOf: () => (at === -1 ? null : lineAt(at)),
      });
    };
    if (field === "scripts") {
      const scripts = isRecord(value) ? Object.values(value) : [];
      for (const script of stringsIn(scripts)) {
        add(script, script, { commandPlaces: commandPlacesIn(script) });
      }
      continue;
    }
    for (const string of stringsIn(value)) {
      add(string, RUNNER_AND_COMMAND.exec(string)?.[0] ?? "", {
        tool: toolOf(field),
      });
    }
  }
  return found;
}

function findField(text: string, field: string, value: unknown): number {
  const key = JSON.stringify(field);
  const opening =
    typeof value === "string"
      ? JSON.stringify(value)
      : Array.isArray(value)
        ? "["
        : "{";
  let at = text.indexOf(key);
  while (at !== -1) {
    const rest = text.slice(at + key.length).replace(/^\s*:\s*/, "");
    if (rest.startsWith(opening)) return at;
    at = text.indexOf(key, at + 1);
  }
  return 0;
}

interface Part {
  tool?: string | undefined;
  commandPlaces?: ReadonlySet<number> | undefined;
  lineOf: (index: number) => number | null;
}

function addNames(
  found: Map<string, FoundName>,
  sought: SoughtNames,
  part: string,
  { tool, commandPlaces, lineOf }: Part,
): void {
  const add = (name: string, index: number): void => {
    if (!sought.has(name)) return;
    const stands = placeOf(index, commandPlaces);
    const known = found.get(name)?.stands;
    if (
      known === undefined ||
      (known === "in other text" && stands !== known)
    ) {
      found.set(name, { line: lineOf(index), stands });
    }
  };
  for (const { 0: word, index } of part.matchAll(WORD)) {
    const name = packageNameIn(word);
    if (
      !PACKAGE_OR_SCOPE.test(name) ||
      part.startsWith("://", index + word.length) ||
      (commandPlaces !== undefined && isAbsolutePath(part, word, index))
    ) {
      continue;
    }
    add(name, index);
    if (tool === undefined) continue;
    add(`${tool}:${name}`, index);
    if (name.startsWith("@")) add(`${tool}:${name.split("/")[0]}`, index);
  }
}

function placeOf(
  index: number,
  commandPlaces: ReadonlySet<number> | undefined,
): FoundName["stands"] {
  if (commandPlaces === undefined) return "in a setting";
  return commandPlaces.has(index) ? "as a command" : "in other text";
}

function isAbsolutePath(part: string, word: string, index: number): boolean {
  return part[index - 1] === "/" && !word.includes("node_modules/");
}

function packageNameIn(word: string): string {
  if (!/[/@]/.test(word)) return word;
  const installed = word.lastIndexOf("node_modules/");
  const path =
    installed === -1
      ? word
      : word.slice(installed + "node_modules/".length).replace(/^\.bin\//, "");
  return packageNameOfSpecifier(path).replace(/(?<=.)@.*$/, "");
}

function* partsOf(
  name: string,
  text: string,
): Generator<{ part: string; start: number }> {
  const isCode = CODE.test(name);
  if (name.endsWith(".css")) {
    yield* matchesOf(text, CSS_PLUGIN);
  } else if (isCode && !isConfigName(name)) {
    for (const found of matchesOf(text, ONE_LINE_STRING)) {
      if (!/\s/.test(found.part)) yield found;
    }
  } else if (isCode || name.endsWith(".json")) {
    for (const { part, start } of matchesOf(text, STRING_OR_KEY)) {
      yield { part: RUNNER_AND_COMMAND.exec(part)?.[0] ?? "", start };
    }
  } else {
    yield { part: withoutComments(text), start: 0 };
  }
}

function* matchesOf(
  text: string,
  pattern: RegExp,
): Generator<{ part: string; start: number }> {
  for (const match of text.matchAll(pattern)) {
    const part = match.slice(1).find((group) => group !== undefined) ?? "";
    yield { part, start: match.index };
  }
}

function* stringsIn(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  if (typeof value !== "object" || value === null) return;
  for (const [key, inner] of Object.entries(value)) {
    if (!Array.isArray(value)) yield key;
    yield* stringsIn(inner);
  }
}

function createForwardLineCounter(text: string): (index: number) => number {
  let line = 1;
  let next = text.indexOf("\n");
  return (index) => {
    while (next !== -1 && next < index) {
      line++;
      next = text.indexOf("\n", next + 1);
    }
    return line;
  };
}
