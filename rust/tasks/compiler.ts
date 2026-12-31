/** What `tsc` says about a project, one file at a time and with its own settings. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import ts from "typescript";

export const CODE = /\.(?:[cm]?[jt]sx?)$/;

/** A copy of the project with an index, if there is none in this place. */
export function makeCopy(project: string, root: string, program: string): void {
  if (existsSync(root)) return;
  mkdirSync(dirname(root), { recursive: true });
  const clone =
    process.platform === "darwin" ? ["-cR"] : ["-R", "--reflink=auto"];
  execFileSync("cp", [...clone, resolve(project), root]);
  execFileSync(program, ["--full"], { cwd: root, stdio: "ignore" });
}

interface Sources extends Map<
  string,
  { changed: number; file: ts.SourceFile }
> {}

export class Compiler {
  readonly #root: string;
  readonly #own: ts.CompilerOptions;
  #optionsOf = new Map<string, ts.CompilerOptions>();
  /** What a file looks like depends on the settings. */
  readonly #sourcesOf = new Map<ts.CompilerOptions, Sources>();
  readonly #lastPrograms = new Map<ts.CompilerOptions, ts.Program>();
  #mixed = new Map<ts.CompilerOptions, Map<unknown, ts.CompilerOptions>>();

  constructor(root: string, own: ts.CompilerOptions = {}) {
    this.#root = root;
    this.#own = own;
  }

  /** After a change in a tsconfig. */
  forget(): void {
    this.#optionsOf.clear();
    this.#mixed.clear();
  }

  optionsFor(file: string): ts.CompilerOptions {
    const config = ts.findConfigFile(
      dirname(join(this.#root, file)),
      ts.sys.fileExists,
    );
    const known = this.#optionsOf.get(config ?? "");
    if (known) return known;
    const read = config && ts.readConfigFile(config, ts.sys.readFile).config;
    const parsed = ts.parseJsonConfigFileContent(
      { ...read, files: [], include: [], references: undefined },
      ts.sys,
      config ? dirname(config) : this.#root,
      {},
      config,
    );
    const options = {
      ...parsed.options,
      allowJs: true,
      noEmit: true,
      skipLibCheck: true,
      incremental: false,
      composite: false,
      noCheck: false,
      importHelpers: false,
      rootDir: undefined,
      ...this.#own,
    };
    this.#optionsOf.set(config ?? "", options);
    return options;
  }

  /** The same settings, with the aliases that `file` has. */
  withAliasesOf(options: ts.CompilerOptions, file: string): ts.CompilerOptions {
    const { baseUrl, configFilePath, paths, pathsBasePath } =
      this.optionsFor(file);
    const known =
      this.#mixed.get(options) ?? new Map<unknown, ts.CompilerOptions>();
    this.#mixed.set(options, known);
    const both = known.get(configFilePath) ?? {
      ...options,
      baseUrl,
      configFilePath,
      paths,
      pathsBasePath,
    };
    known.set(configFilePath, both);
    return both;
  }

  /**
   * The errors in these files, as `line code text`. With the same settings before
   * and after a change, only the change can make a new one.
   */
  errorsIn(
    files: ReadonlyMap<string, ts.CompilerOptions>,
  ): Map<string, string[]> {
    const groups = new Map<ts.CompilerOptions, string[]>();
    for (const [file, options] of files) {
      if (!CODE.test(file)) continue;
      groups.set(options, [...(groups.get(options) ?? []), file]);
    }
    return new Map(
      [...groups].flatMap(([options, group]) => [
        ...this.#errorsWith(options, group),
      ]),
    );
  }

  #errorsWith(
    options: ts.CompilerOptions,
    files: readonly string[],
  ): Map<string, string[]> {
    const paths = files.map((file) => join(this.#root, file));
    if (paths.length === 0) return new Map();
    const sources: Sources = this.#sourcesOf.get(options) ?? new Map();
    this.#sourcesOf.set(options, sources);
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (path, ...more) => {
      const changed = ts.sys.getModifiedTime!(path)?.getTime() ?? 0;
      const known = sources.get(path);
      if (known?.changed === changed) return known.file;
      const file = read(path, ...more);
      if (file) sources.set(path, { changed, file });
      return file;
    };
    const program = ts.createProgram(
      paths,
      options,
      host,
      this.#lastPrograms.get(options),
    );
    this.#lastPrograms.set(options, program);
    return new Map(
      paths.map((path) => {
        const file = program.getSourceFile(path);
        const errors = file
          ? [
              ...program.getSyntacticDiagnostics(file),
              ...program.getSemanticDiagnostics(file),
            ]
          : [];
        const lines = errors.map(({ start = 0, code, messageText }) => {
          const { line } = ts.getLineAndCharacterOfPosition(file!, start);
          const text = ts.flattenDiagnosticMessageText(messageText, " ");
          return `${line + 1} TS${code} ${text}`;
        });
        return [relative(this.#root, path), lines];
      }),
    );
  }
}
