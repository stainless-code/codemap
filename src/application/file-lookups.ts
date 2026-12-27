import { posix } from "node:path";

import { FILE_FOLDER, VARIABLE, WORKING_FOLDER } from "./path-text";

const BUILT_ENDING = /\.[cm]?jsx?$/;
const ANY_ENDING = ".{ts,tsx,js,jsx,mts,mjs,cts,cjs}";
const ENDING = String.raw`\.[cm]?[jt]sx?`;
const ALL_BELOW = /(?:^|\/)\*+(?:\/\*+(?:\.[^./]*)?)*$/;
const BUILD_FOLDER = /^(?:build|cjs|dist|esm|lib|out)\//;

type Check = (path: string) => boolean;

export type FileLookup =
  | { path: string }
  | { pattern: RegExp; matches?: Check }
  | { globs: string[]; matches?: Check };

export type LookupsInOrder = FileLookup[];

export interface Home {
  folder: string;
  packageFolder: string;
  packageOf: (path: string) => string;
}

export type SeenFrom = "module" | "process";

type Place = [folder: string, rest: string];

export const isGlob = (text: string): boolean => /[*?{[]/.test(text);

const escapeGlob = (text: string): string =>
  text.replace(/[()[\]{}!*?+@|\\]/g, "\\$&");

const sourceOf = (path: string): string =>
  path
    .replace(/[$()*+.?[\\\]^{|}]/g, "\\$&")
    .replaceAll(String.raw`\*\*/`, "(?:.*/)?")
    .replaceAll(VARIABLE, "[^/]*");

export const lookUpPath = (
  text: string,
  home: Home,
  from: SeenFrom,
): LookupsInOrder =>
  locate(text, home, from).map(([folder, rest]) => {
    const path = posix.join(folder, rest);
    if (!rest.includes(VARIABLE)) return { path };
    const start = sourceOf(path.replace(BUILT_ENDING, ""));
    return { pattern: new RegExp(`^${start}(?:(?:/index)?${ENDING})?$`) };
  });

export function lookUpGlob(
  text: string,
  home: Home,
  from: SeenFrom,
): LookupsInOrder {
  const variable = text.indexOf(VARIABLE);
  if (variable !== -1) {
    const start = text.slice(0, text.lastIndexOf("/", variable) + 1);
    if (start === "") return [];
    return from === "module"
      ? lookUpContext(start, home, true)
      : lookUpFolder(start, home);
  }
  const places = locate(text, home, from);
  if (from === "module") {
    return places.map(([folder, rest]) => ({ globs: [globOf(folder, rest)] }));
  }
  const all = text.includes("**") ? ALL_BELOW.exec(text) : null;
  const startOf = ([folder, rest]: Place) =>
    posix.join(folder, rest.replace(ALL_BELOW, ""));
  if (all && places.some((place) => holdsPackage(startOf(place), home))) {
    return [];
  }
  return places.map((place) => ({
    globs: [withSourceEnding(globOf(...place))],
    ...(all && { matches: isInPackageOf(startOf(place), home) }),
  }));
}

export function lookUpGlobs(texts: readonly string[], home: Home) {
  const isExcluding = (text: string) => text.startsWith("!");
  const excluded = texts
    .filter(isExcluding)
    .flatMap((text) => lookUpGlob(text.slice(1), home, "module"))
    .flatMap((lookup) => ("globs" in lookup ? lookup.globs : []))
    .map((glob) => `!${glob}`);
  return texts
    .filter((text) => !isExcluding(text))
    .map((text) =>
      lookUpGlob(text, home, "module").map((lookup) =>
        "globs" in lookup ? { globs: [...lookup.globs, ...excluded] } : lookup,
      ),
    );
}

export const lookUpFolder = (text: string, home: Home): LookupsInOrder =>
  locate(text, home, "process").map(([folder, rest]) => {
    const start = posix.join(folder, rest);
    return {
      pattern: inFolder(start, !holdsPackage(start, home)),
      matches: isInPackageOf(start, home),
    };
  });

export const lookUpContext = (
  text: string,
  home: Home,
  isDeep: boolean,
  names?: RegExp,
): LookupsInOrder =>
  locate(text, home, "module").map(([folder, rest]) => {
    const start = posix.join(folder, rest);
    return {
      pattern: inFolder(start, isDeep),
      ...(names && {
        matches: (path: string) =>
          names.test(`./${path.replace(inFolder(start, true), "")}`),
      }),
    };
  });

const inFolder = (folder: string, isDeep: boolean): RegExp =>
  new RegExp(
    `^${folder === "." ? "" : `${sourceOf(folder)}/`}${isDeep ? "" : "[^/]*$"}`,
  );

const holdsPackage = (folder: string, { packageFolder }: Home): boolean =>
  folder === "." || `${packageFolder}/`.startsWith(`${folder}/`);

function isInPackageOf(folder: string, { packageOf }: Home) {
  const own = packageOf(`${folder}/_`);
  return (path: string) => packageOf(path) === own;
}

const withSourceEnding = (glob: string): string =>
  glob.replace(BUILT_ENDING, ANY_ENDING);

const globOf = (folder: string, rest: string): string =>
  posix.join(escapeGlob(folder), rest);

function locate(text: string, home: Home, from: SeenFrom): Place[] {
  return candidates(text, home, from).flatMap(([folder, path]): Place[] => {
    let rest = posix.normalize(path || ".").replace(/(?<=.)\/$/, "");
    let start = folder;
    while (rest === ".." || rest.startsWith("../")) {
      if (start === ".") return [];
      start = posix.dirname(start);
      rest = rest.slice(3) || ".";
    }
    return [[start, rest]];
  });
}

function candidates(
  text: string,
  { folder, packageFolder }: Home,
  from: SeenFrom,
): Place[] {
  const rest = text.slice(1);
  switch (text[0]) {
    case undefined:
    case VARIABLE: {
      return [];
    }
    case FILE_FOLDER: {
      return [[folder, `.${rest}`]];
    }
    case WORKING_FOLDER: {
      return inWorkingFolder(rest.replace(/^\//, ""), packageFolder);
    }
  }
  if (from === "process") {
    if (text.startsWith("/")) return [];
    return [...inWorkingFolder(text, packageFolder), [folder, text]];
  }
  if (/^\.\.?(?:\/|$)/.test(text)) return [[folder, text]];
  if (text.startsWith("/"))
    return [
      [packageFolder, rest],
      [".", rest],
    ];
  if (text.startsWith("**")) return [[".", text]];
  const aliased = /^[@~#$][^/]*\/(.+)$/.exec(text)?.[1];
  if (aliased === undefined) return [];
  return [
    [posix.join(packageFolder, "src"), aliased],
    [packageFolder, aliased],
    [packageFolder, `**/${aliased}`],
  ];
}

function inWorkingFolder(path: string, packageFolder: string): Place[] {
  const own = path.replace(/^\.\//, "");
  const paths = BUILD_FOLDER.test(own)
    ? [own, own.replace(BUILD_FOLDER, "src/"), own.replace(BUILD_FOLDER, "")]
    : [own];
  return [packageFolder, "."].flatMap((folder) =>
    paths.map((one): Place => [folder, one]),
  );
}
