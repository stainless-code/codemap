import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { ResolverFactory } from "oxc-resolver";

import { NEAREST_TSCONFIG } from "./constants";

/** The effective `paths` and `baseUrl` of one tsconfig, as absolute paths. */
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
  outputs: string[] | undefined;
  allowJs: boolean | undefined;
}

/** Absolute paths and patterns that say which files belong to a tsconfig. */
type FileSet = Pick<
  TsconfigFile,
  "files" | "include" | "exclude" | "outputs" | "allowJs"
>;

interface MergedTsconfig extends FileSet {
  paths: TsconfigFile["paths"];
  pathsDirectory: string;
  baseUrl: string | undefined;
  conditions: string[] | undefined;
}

/** A tsconfig that can hold a file, with its `customConditions`. */
interface Project {
  path: string;
  conditions: readonly string[];
}

export type TsconfigReader = ReturnType<typeof createTsconfigReader>;

/**
 * Reads tsconfig files with a cache for its own lifetime. A file that is
 * missing or malformed counts as empty, so one broken `extends` doesn't hide
 * the rest.
 *
 * @param setting an absolute path, {@link NEAREST_TSCONFIG}, or `null` for none
 */
export function createTsconfigReader(setting: string | null) {
  const parsed = new Map<string, TsconfigFile | undefined>();
  const mergedConfigs = new Map<string, MergedTsconfig>();
  const mappings = new Map<string, PathMapping>();
  const projects = new Map<string, Project[]>();
  /** Per nearest tsconfig, or per file where its projects differ. */
  const conditionsOf = new Map<string, readonly string[]>();
  const applicable = new Map<string, PathMapping[]>();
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
      // Like TypeScript: a specifier without `.json` prefers `<path>.json`, so
      // a same-named directory (`./base/`) never shadows `./base.json`.
      const path = resolve(directory, specifier);
      if (path.endsWith(".json")) return path;
      const withJson = `${path}.json`;
      return !isFile(withJson) && isFile(path) ? path : withJson;
    }
    const key = `${directory}\0${specifier}`;
    if (!packageBases.has(key)) {
      packageResolver ??= new ResolverFactory({
        extensions: [".json"],
        mainFields: ["tsconfig"],
        mainFiles: ["tsconfig.json"],
        conditionNames: ["node", "require"],
      });
      packageBases.set(key, packageResolver.sync(directory, specifier).path);
    }
    return packageBases.get(key);
  }

  function basesOf(path: string): string[] {
    return (read(path)?.extends ?? [])
      .map((base) => resolveBase(dirname(path), base))
      .filter((base) => base !== undefined);
  }

  function referencesOf(path: string): string[] {
    return (read(path)?.references ?? []).map((reference) => {
      const target = resolve(dirname(path), reference);
      return target.endsWith(".json") ? target : join(target, "tsconfig.json");
    });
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
      outputs: undefined,
      allowJs: undefined,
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
      merged.allowJs = inherited.allowJs ?? merged.allowJs;
      for (const key of FILE_LISTS) {
        merged[key] = inherited[key] ?? merged[key];
      }
    }
    const absolute = (target: string): string =>
      target.startsWith("${configDir}") ? target : resolve(directory, target);
    if (file.baseUrl !== undefined) merged.baseUrl = absolute(file.baseUrl);
    merged.conditions = file.conditions ?? merged.conditions;
    merged.allowJs = file.allowJs ?? merged.allowJs;
    for (const key of FILE_LISTS) {
      merged[key] = file[key]?.map(absolute) ?? merged[key];
    }
    // TypeScript replaces the entire paths map, including with an empty map.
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

  /** A config and the ones beside it that it references (`tsconfig.app.json`). */
  function withSiblings(path: string): string[] {
    return [
      path,
      ...referencesOf(path).filter(
        (reference) =>
          reference !== path && dirname(reference) === dirname(path),
      ),
    ];
  }

  /** The nearest configs of a file; also those further up with `all`. */
  function mappingsFor(file: string, all = false): PathMapping[] {
    if (setting === null) return [];
    if (setting !== NEAREST_TSCONFIG) return [mappingOf(setting)];
    return mappingsIn(dirname(file), all);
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

  /**
   * `customConditions` for the imports of a file, from the nearest tsconfig
   * that includes it, itself or through `references`. A file that none
   * includes, such as a test, gets the ones of the nearest tsconfig.
   */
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
        (project) => project.conditions.join() === first!.conditions.join(),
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
        .map((config) => mergedOf(config).conditions ?? NO_CONDITIONS)
        .find((conditions) => conditions.length > 0) ??
      NO_CONDITIONS
    );
  }

  function includes(config: string, file: string): boolean {
    const { files, include, exclude, outputs = [], allowJs } = mergedOf(config);
    const directory = dirname(config);
    const fill = (target: string): string =>
      resolve(target.replace("${configDir}", () => directory));
    if (files?.some((target) => fill(target) === file)) return true;
    if (files !== undefined && include === undefined) return false;
    if (/\.[cm]?jsx?$/i.test(file) && allowJs !== true) return false;
    const matches = (patterns: string[], isExclude: boolean): boolean =>
      patterns.some((pattern) =>
        filePattern(fill(pattern), isExclude).test(file.replaceAll("\\", "/")),
      );
    return (
      matches(include ?? [join(directory, "**/*")], false) &&
      !matches(exclude ?? [join(directory, "node_modules"), ...outputs], true)
    );
  }

  /**
   * `true` when `specifier` matches a `paths` pattern of a tsconfig above
   * `file`. A bare `*` matches every package name, so it says nothing.
   */
  function isAlias(file: string, specifier: string): boolean {
    return mappingsFor(file, true).some(({ paths }) => {
      const pattern = matchingPattern(paths, specifier);
      return pattern !== undefined && pattern !== "*";
    });
  }

  /**
   * Every file that `configs` read: themselves, what they extend and, in
   * {@link NEAREST_TSCONFIG} mode, what they reference. Real paths, also of
   * files that don't exist.
   */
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

  return { mappingsFor, conditionsFor, isAlias, inputsOf };
}

const NO_CONDITIONS: readonly string[] = [];
const FILE_LISTS = ["files", "include", "exclude", "outputs"] as const;

/** A TypeScript file pattern; a folder stands for everything in it. */
function filePattern(pattern: string, isExclude: boolean): RegExp {
  const path = pattern.replaceAll("\\", "/");
  const source = path
    .split("/")
    .map((segment) =>
      segment === "**"
        ? "**"
        : segment
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replaceAll("*", "[^/]*")
            .replaceAll("?", "[^/]"),
    )
    .join("/")
    .replaceAll("/**/", "/(?:.*/)?")
    .replace(/\/\*\*$/, "/.*");
  const isFolder = isExclude || !/[*?.]/.test(path.split("/").at(-1)!);
  return new RegExp(`^${source}${isFolder ? "(?:/.*)?" : ""}$`);
}

/** Absolute paths that `paths`, then `baseUrl`, give for a module name. */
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

/** TypeScript takes an exact pattern, else the one with the longest prefix. */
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

function readTsconfig(path: string): TsconfigFile | undefined {
  let config: Record<string, unknown>;
  try {
    config = record(
      JSON.parse(
        stripJsonCommentsAndTrailingCommas(readFileSync(path, "utf8")),
      ),
    );
  } catch {
    return undefined;
  }
  const options = record(config.compilerOptions);
  const list = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? strings(value) : undefined;
  const outputs = strings([options.outDir, options.declarationDir]);
  return {
    extends: strings([config.extends].flat()),
    references: strings(
      Array.isArray(config.references)
        ? config.references.map((reference) => record(reference).path)
        : [],
    ),
    baseUrl: strings([options.baseUrl])[0],
    // `null` removes what an extended config says.
    conditions:
      options.customConditions === null ? [] : list(options.customConditions),
    files: list(config.files),
    include: list(config.include),
    exclude: list(config.exclude),
    outputs: outputs.length > 0 ? outputs : undefined,
    allowJs: [options.allowJs, options.checkJs].find(
      (value) => typeof value === "boolean",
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

/** Tolerant JSONC reader — tsconfig allows comments and trailing commas. */
function stripJsonCommentsAndTrailingCommas(text: string): string {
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
