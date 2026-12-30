import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { ResolverFactory } from "oxc-resolver";

import { NEAREST_TSCONFIG } from "./constants";
import { oxcResolver } from "./lazy-packages";
import { applyPathRemaps } from "./path-containment";
import type { PathRemap } from "./path-containment";

interface PathMapping {
  paths: Record<string, string[]>;
  baseUrl: string | undefined;
}

interface TsconfigFile {
  extends: string[];
  references: string[];
  baseUrl: string | undefined;
  paths: Record<string, string[]> | undefined;
  conditions: string[] | undefined;
  files: string[] | undefined;
  include: string[] | undefined;
  exclude: string[] | undefined;
  options: Record<string, unknown>;
}

interface MergedTsconfig extends Omit<TsconfigFile, "extends" | "references"> {
  pathsDirectory: string;
}

interface Project {
  path: string;
  conditions: readonly string[];
}

export type TsconfigReader = ReturnType<typeof createTsconfigReader>;

export function createTsconfigReader(
  setting: string | null,
  remapPrefixes?: readonly PathRemap[],
) {
  const parsed = new Map<string, TsconfigFile | undefined>();
  const references = new Map<string, string[]>();
  const mergedConfigs = new Map<string, MergedTsconfig>();
  const mappings = new Map<string, PathMapping>();
  const projects = new Map<string, Project[]>();
  const conditionsOf = new Map<string, readonly string[]>();
  const applicable = new Map<string, PathMapping[]>();
  const referenced = new Map<string, PathMapping[]>();
  const inclusions = new Map<string, (file: string) => boolean>();
  const nearest = new Map<string, string | undefined>();
  const packageBases = new Map<string, string | undefined>();
  let packageResolver: ResolverFactory | undefined;

  function read(path: string): TsconfigFile | undefined {
    if (!parsed.has(path)) parsed.set(path, readTsconfig(path));
    return parsed.get(path);
  }

  function resolveBase(directory: string, base: string): string | undefined {
    const specifier = base.replaceAll("\\", "/");
    if (isAbsolute(specifier) || /^\.\.?(?:\/|$)/.test(specifier)) {
      // External: TypeScript prefers `<path>.json` over a same-named directory
      // for a specifier without `.json`.
      const path = resolve(directory, specifier);
      if (path.endsWith(".json")) return path;
      const withJson = `${path}.json`;
      return !isFile(withJson) && isFile(path) ? path : withJson;
    }
    const key = `${directory}\0${specifier}`;
    if (!packageBases.has(key)) {
      packageResolver ??= new (oxcResolver().ResolverFactory)({
        extensions: [".json"],
        mainFields: ["tsconfig"],
        mainFiles: ["tsconfig.json"],
        conditionNames: ["node", "require"],
      });
      const resolved = packageResolver.sync(directory, specifier).path;
      packageBases.set(
        key,
        resolved === undefined || remapPrefixes === undefined
          ? resolved
          : applyPathRemaps(resolved, remapPrefixes),
      );
    }
    return packageBases.get(key);
  }

  function basesOf(path: string): string[] {
    return (read(path)?.extends ?? [])
      .map((base) => resolveBase(dirname(path), base))
      .filter((base) => base !== undefined);
  }

  function referencesOf(path: string): string[] {
    let found = references.get(path);
    if (found === undefined) {
      found = (read(path)?.references ?? []).map((reference) => {
        const target = resolve(dirname(path), reference);
        return target.endsWith(".json")
          ? target
          : join(target, "tsconfig.json");
      });
      references.set(path, found);
    }
    return found;
  }

  function merge(path: string, active: ReadonlySet<string>): MergedTsconfig {
    const directory = dirname(path);
    const merged: MergedTsconfig = {
      paths: undefined,
      baseUrl: undefined,
      pathsDirectory: directory,
      conditions: undefined,
      files: undefined,
      include: undefined,
      exclude: undefined,
      options: {},
    };
    const identity = realPath(path);
    const file = read(path);
    if (file === undefined || active.has(identity)) return merged;
    for (const base of basesOf(path)) {
      const inherited = merge(base, new Set([...active, identity]));
      merged.baseUrl = inherited.baseUrl ?? merged.baseUrl;
      if (inherited.paths !== undefined) {
        merged.paths = inherited.paths;
        merged.pathsDirectory = inherited.pathsDirectory;
      }
      merged.conditions = inherited.conditions ?? merged.conditions;
      Object.assign(merged.options, inherited.options);
      for (const key of FILE_LISTS) {
        merged[key] = inherited[key] ?? merged[key];
      }
    }
    const absolute = (target: string): string =>
      target.startsWith("${configDir}") ? target : resolve(directory, target);
    if (file.baseUrl !== undefined) merged.baseUrl = absolute(file.baseUrl);
    merged.conditions = file.conditions ?? merged.conditions;
    for (const key of FILE_LISTS) {
      merged[key] = file[key]?.map(absolute) ?? merged[key];
    }
    Object.assign(merged.options, file.options);
    for (const key of [...OUTPUT_OPTIONS, "rootDir"]) {
      const output = file.options[key];
      if (typeof output === "string") merged.options[key] = absolute(output);
    }
    // External: TypeScript replaces the entire `paths` map, including with an
    // empty map.
    if (file.paths !== undefined) {
      merged.paths = file.paths;
      merged.pathsDirectory = directory;
    }
    return merged;
  }

  function mergedOf(path: string): MergedTsconfig {
    let merged = mergedConfigs.get(path);
    if (merged === undefined) {
      merged = merge(path, new Set());
      mergedConfigs.set(path, merged);
    }
    return merged;
  }

  function mappingOf(path: string): PathMapping {
    let mapping = mappings.get(path);
    if (mapping === undefined) {
      const { paths = {}, baseUrl, pathsDirectory } = mergedOf(path);
      const fill = (target: string): string =>
        target.replace("${configDir}", () => dirname(path));
      const base = baseUrl === undefined ? undefined : resolve(fill(baseUrl));
      mapping = {
        baseUrl: base,
        paths: Object.fromEntries(
          Object.entries(paths).map(([pattern, targets]) => [
            pattern,
            targets.map((target) =>
              resolve(base ?? pathsDirectory, fill(target)),
            ),
          ]),
        ),
      };
      mappings.set(path, mapping);
    }
    return mapping;
  }

  function nearestTo(directory: string): string | undefined {
    if (!nearest.has(directory)) {
      const path = join(directory, "tsconfig.json");
      const parent = dirname(directory);
      nearest.set(
        directory,
        isFile(path)
          ? path
          : parent === directory
            ? undefined
            : nearestTo(parent),
      );
    }
    return nearest.get(directory);
  }

  function withSiblings(path: string): string[] {
    return [
      path,
      ...referencesOf(path).filter(
        (reference) =>
          reference !== path && dirname(reference) === dirname(path),
      ),
    ];
  }

  function mappingsFor(file: string, all = false): PathMapping[] {
    if (setting === null) return [];
    if (setting !== NEAREST_TSCONFIG) return [mappingOf(setting)];
    return [...mappingsIn(dirname(file), all), ...referencedMappings(file)];
  }

  /** External: Nuxt references configs in `.nuxt`, and TypeScript itself never looks for `.vue` files in their `include`. https://nuxt.com/docs/4.x/directory-structure/tsconfig */
  function referencedMappings(file: string): PathMapping[] {
    let found = referenced.get(file);
    if (found === undefined) {
      const path = nearestTo(dirname(file));
      if (path === undefined) return [];
      found = referencesOf(path)
        .filter((reference) => dirname(reference) !== dirname(path))
        .filter((reference) => includes(reference, file))
        .map(mappingOf);
      referenced.set(file, found);
    }
    return found;
  }

  function mappingsIn(directory: string, all: boolean): PathMapping[] {
    const path = nearestTo(directory);
    if (path === undefined) return [];
    const key = `${path}\0${all}`;
    let found = applicable.get(key);
    if (found === undefined) {
      found = withSiblings(path).map(mappingOf);
      const parent = dirname(dirname(path));
      if (all && parent !== dirname(path)) {
        found.push(...mappingsIn(parent, all));
      }
      applicable.set(key, found);
    }
    return found;
  }

  function projectsFrom(path: string): Project[] {
    let found = projects.get(path);
    if (found === undefined) {
      const seen = new Set<string>();
      const visit = (config: string): Project[] => {
        const identity = realPath(config);
        if (seen.has(identity)) return [];
        seen.add(identity);
        return [
          { path: config, conditions: mergedOf(config).conditions ?? [] },
          ...referencesOf(config).flatMap(visit),
        ];
      };
      const above = dirname(dirname(path));
      const next = above === dirname(path) ? undefined : nearestTo(above);
      found = [
        ...visit(path),
        ...(next === undefined ? [] : projectsFrom(next)),
      ];
      projects.set(path, found);
    }
    return found;
  }

  function conditionsFor(file: string): readonly string[] {
    if (setting === null) return NO_CONDITIONS;
    if (setting !== NEAREST_TSCONFIG) {
      return mergedOf(setting).conditions ?? NO_CONDITIONS;
    }
    const path = nearestTo(dirname(file));
    if (path === undefined) return NO_CONDITIONS;
    let conditions = conditionsOf.get(path) ?? conditionsOf.get(file);
    if (conditions === undefined) {
      const candidates = projectsFrom(path);
      const [first] = candidates;
      const isSame = candidates.every(
        ({ conditions }) =>
          conditions.length === first!.conditions.length &&
          conditions.every((name, i) => name === first!.conditions[i]),
      );
      conditions = isSame ? first!.conditions : conditionsOfOwner(file, path);
      conditionsOf.set(isSame ? path : file, conditions);
    }
    return conditions;
  }

  function conditionsOfOwner(file: string, path: string): readonly string[] {
    const owner = projectsFrom(path).find((project) =>
      includes(project.path, file),
    );
    return (
      owner?.conditions ??
      withSiblings(path)
        .map((config) => mergedOf(config).conditions)
        .find((conditions) => conditions !== undefined) ??
      NO_CONDITIONS
    );
  }

  function includes(config: string, file: string): boolean {
    let isIncluded = inclusions.get(config);
    if (isIncluded === undefined) {
      isIncluded = createInclusion(mergedOf(config), dirname(config));
      inclusions.set(config, isIncluded);
    }
    return isIncluded(file);
  }

  function optionsFor(
    file: string,
    ...names: string[]
  ): Readonly<Record<string, unknown>> {
    if (setting === null) return {};
    if (setting !== NEAREST_TSCONFIG) return mergedOf(setting).options;
    const path = nearestTo(dirname(file));
    if (path === undefined) return {};
    const owner = projectsFrom(path).find((project) =>
      includes(project.path, file),
    );
    const configs = owner ? [owner.path] : withSiblings(path);
    return (
      configs
        .map((config) => mergedOf(config).options)
        .find((options) => names.some((name) => options[name] !== undefined)) ??
      {}
    );
  }

  function keepsTypeImports(file: string): boolean {
    const options = optionsFor(file, ...IMPORT_OPTIONS);
    return (
      options.verbatimModuleSyntax === true ||
      /^(?:preserve|error)$/i.test(String(options.importsNotUsedAsValues))
    );
  }

  function isAlias(file: string, specifier: string): boolean {
    return mappingsFor(file, true).some(({ paths }) => {
      const pattern = matchingPattern(paths, specifier);
      return pattern !== undefined && pattern !== "*";
    });
  }

  function inputsOf(configs: string[]): Set<string> {
    const inputs = new Set<string>();
    const pending = [...configs];
    while (pending.length > 0) {
      const path = pending.pop()!;
      const identity = realPath(path);
      if (inputs.has(identity)) continue;
      inputs.add(identity);
      pending.push(...basesOf(path));
      if (setting === NEAREST_TSCONFIG) pending.push(...referencesOf(path));
    }
    return inputs;
  }

  function missingInputsFor(files: readonly string[]): string[] {
    const configs = new Set<string>();
    for (const file of files) {
      const path =
        setting === NEAREST_TSCONFIG ? nearestTo(dirname(file)) : setting;
      if (path) configs.add(path);
    }
    return [...inputsOf([...configs])].filter((input) => !isFile(input));
  }

  function sourcesOf(folder: string, output: string): string[] {
    const path = setting === NEAREST_TSCONFIG ? nearestTo(folder) : setting;
    if (path === null || path === undefined) return [];
    const configs =
      setting === NEAREST_TSCONFIG
        ? projectsFrom(path).map((project) => project.path)
        : [path];
    return configs.flatMap((config) => {
      const { options } = mergedOf(config);
      const fill = (option: unknown): string | undefined =>
        typeof option === "string"
          ? resolve(option.replace("${configDir}", () => dirname(config)))
          : undefined;
      const rootDir =
        fill(options.rootDir) ??
        (options.composite === true ? dirname(config) : undefined);
      if (rootDir === undefined) return [];
      return OUTPUT_OPTIONS.flatMap((key) => {
        const directory = fill(options[key]);
        if (directory === undefined) return [];
        const inside = relative(directory, output);
        return inside.startsWith("..") || isAbsolute(inside)
          ? []
          : [join(rootDir, inside)];
      });
    });
  }

  return {
    mappingsFor,
    conditionsFor,
    optionsFor,
    keepsTypeImports,
    isAlias,
    inputsOf,
    missingInputsFor,
    sourcesOf,
  };
}

const NO_CONDITIONS: readonly string[] = [];
const FILE_LISTS = ["files", "include", "exclude"] as const;
const JSX_OPTIONS = [
  "jsx",
  "jsxFactory",
  "jsxFragmentFactory",
  "reactNamespace",
] as const;
const IMPORT_OPTIONS = [
  "verbatimModuleSyntax",
  "importsNotUsedAsValues",
] as const;
const OUTPUT_OPTIONS = ["outDir", "declarationDir"] as const;

const NOT_A_PACKAGE_FOLDER =
  "(?!(?:node_modules|bower_components|jspm_packages)(?:/|$))";

function createInclusion(
  { files, include, exclude, options }: MergedTsconfig,
  directory: string,
): (file: string) => boolean {
  const fill = (target: string): string =>
    resolve(target.replace("${configDir}", () => directory));
  const compile = (patterns: string[], isExclude: boolean): RegExp[] =>
    patterns.flatMap((pattern) => filePattern(fill(pattern), isExclude) ?? []);
  const listed = new Set(files?.map(fill));
  const byDefault = files === undefined ? [join(directory, "**/*")] : [];
  const included = compile(include ?? byDefault, false);
  const outputs = strings(OUTPUT_OPTIONS.map((key) => options[key]));
  const excluded = compile(exclude ?? outputs, true);
  const allowJs = (options.allowJs ?? options.checkJs) === true;
  return (file) => {
    if (listed.has(file)) return true;
    if (!allowJs && /\.[cm]?jsx?$/i.test(file)) return false;
    const path = file.replaceAll("\\", "/");
    const isIn = (pattern: RegExp): boolean => pattern.test(path);
    return included.some(isIn) && !excluded.some(isIn);
  };
}

/**
 * External: TypeScript treats a folder `include` pattern as everything in it,
 * and in `include` a wildcard matches no leading dot, package folder or
 * `.min.js`.
 */
function filePattern(pattern: string, isExclude: boolean): RegExp | undefined {
  const segments = pattern.replaceAll("\\", "/").replace(/\/$/, "").split("/");
  const last = segments.at(-1)!;
  if (!isExclude && last === "**") return undefined;
  if (!/[.*?]/.test(last)) segments.push("**", "*");
  const anyName = isExclude ? "[^/]*" : "(?:[^./]|\\.(?!min\\.js$))*";
  const anyFolders = isExclude
    ? "(?:/.+?)?"
    : `(?:/${NOT_A_PACKAGE_FOLDER}[^/.][^/]*)*?`;
  const translate = (text: string): string =>
    text
      .replace(/\*+/g, "*")
      .replace(/[^\w\s]/g, (char) =>
        char === "*" ? anyName : char === "?" ? "[^/]" : `\\${char}`,
      );
  const source = segments
    .map((segment, index) => {
      if (segment === "**") return anyFolders;
      const slash = index === 0 ? "" : "/";
      if (isExclude) return slash + translate(segment);
      const first = segment[0];
      const start =
        first === "*" ? `(?:[^./]${anyName})?` : first === "?" ? "[^./]" : "";
      const name = start + translate(start ? segment.slice(1) : segment);
      return slash + (name === segment ? "" : NOT_A_PACKAGE_FOLDER) + name;
    })
    .join("");
  return new RegExp(`^${source}${isExclude ? "(?:$|/)" : "$"}`);
}

export function mappedTargets(
  { paths, baseUrl }: PathMapping,
  specifier: string,
): { paths: string[]; baseUrl: string[] } {
  if (/^\.\.?(?:\/|$)/.test(specifier)) return { paths: [], baseUrl: [] };
  const pattern = matchingPattern(paths, specifier);
  const star = pattern?.indexOf("*") ?? -1;
  const capture =
    pattern === undefined || star === -1
      ? ""
      : specifier.slice(star, specifier.length - (pattern.length - star - 1));
  return {
    paths:
      pattern === undefined
        ? []
        : paths[pattern]!.map((target) => target.replace("*", () => capture)),
    baseUrl: baseUrl === undefined ? [] : [resolve(baseUrl, specifier)],
  };
}

/**
 * External: TypeScript takes an exact pattern, else the one with the longest
 * prefix.
 */
function matchingPattern(
  paths: PathMapping["paths"],
  specifier: string,
): string | undefined {
  if (Object.hasOwn(paths, specifier)) return specifier;
  let best: string | undefined;
  for (const pattern of Object.keys(paths)) {
    const star = pattern.indexOf("*");
    if (
      star !== -1 &&
      specifier.length >= pattern.length - 1 &&
      specifier.startsWith(pattern.slice(0, star)) &&
      specifier.endsWith(pattern.slice(star + 1)) &&
      (best === undefined || star > best.indexOf("*"))
    ) {
      best = pattern;
    }
  }
  return best;
}

function readTsconfigObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(
      stripJsonCommentsAndTrailingCommas(readFileSync(path, "utf8")),
    );
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function isReadableTsconfig(path: string): boolean {
  return readTsconfigObject(path) !== undefined;
}

function readTsconfig(path: string): TsconfigFile | undefined {
  const config = readTsconfigObject(path);
  if (config === undefined) return undefined;
  const options = record(config.compilerOptions);
  const list = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? strings(value) : undefined;
  const slashed = (paths: string[] | undefined): string[] | undefined =>
    paths?.map((path) => path.replaceAll("\\", "/"));
  return {
    extends: strings([config.extends].flat()),
    references:
      slashed(
        Array.isArray(config.references)
          ? strings(config.references.map((entry) => record(entry).path))
          : [],
      ) ?? [],
    baseUrl: strings([options.baseUrl])[0],
    // `null` removes what an extended config says.
    conditions:
      options.customConditions === null ? [] : list(options.customConditions),
    files: slashed(list(config.files)),
    include: slashed(list(config.include))?.filter(
      (pattern) => isValidPattern(pattern) && !/(?:^|\/)\*\*\/?$/.test(pattern),
    ),
    exclude: slashed(list(config.exclude))?.filter(isValidPattern),
    options: Object.fromEntries(
      [
        "allowJs",
        "checkJs",
        "composite",
        "rootDir",
        ...JSX_OPTIONS,
        ...IMPORT_OPTIONS,
        ...OUTPUT_OPTIONS,
      ]
        .filter((key) => key in options)
        .map((key) => [key, options[key]]),
    ),
    paths:
      options.paths === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(record(options.paths)).map(([pattern, targets]) => [
              pattern,
              Array.isArray(targets) ? strings(targets) : [],
            ]),
          ),
  };
}

/** External: TypeScript skips an empty pattern and one with `..` after `**`. */
function isValidPattern(pattern: string): boolean {
  return pattern !== "" && !/(?:^|\/)\*\*\/(?:.*\/)?\.\.(?:\/|$)/.test(pattern);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function strings(values: unknown[]): string[] {
  return values.filter((value) => typeof value === "string");
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      out += char;
      if (char === "\\") {
        out += text[i + 1] ?? "";
        i++;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }
    out += char;
  }
  return out
    .trimStart()
    .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (token) =>
      token.startsWith(",") ? "" : token,
    );
}
