/**
 * What the Rust version does better on purpose. Both versions are compared row by
 * row, and each difference has to be one of these, or it is reported.
 */
export type Row = Record<string, unknown>;

/** A row that changed, is gone or is new. */
export interface Difference {
  table: string;
  before?: Row | undefined;
  after?: Row | undefined;
  /** The other version has a row in the same place, but not for this one. */
  hasTwin?: boolean;
}

type Column = (before: unknown, after: unknown, row: Row, old: Row) => boolean;

interface Wanted {
  /** As in the README of the crate, under "Different on purpose". */
  name: string;
  /** None of the projects that are compared has it, so there it would be an error. */
  onlyInCases?: true;
  /** For `table.column`: whether a changed value is this difference. */
  columns?: Record<string, Column>;
  /** For a table: whether a row without a counterpart is. */
  gone?: Record<string, (row: Row, hasTwin: boolean) => boolean>;
  added?: Record<string, (row: Row, hasTwin: boolean) => boolean>;
}

/** Rules for other tables ask what happened in these. */
export const inOrderOfRules = (tables: Iterable<string>): string[] => {
  const first = [
    "dynamic_imports",
    "calls",
    "bindings",
    "symbols",
    "import_specifiers",
    "imports",
    "scopes",
    "function_params",
    "parse_errors",
  ];
  return [...tables].toSorted((a, b) => first.indexOf(b) - first.indexOf(a));
};

/** Strings, names and numbers, and every other character by itself. */
const TOKEN = /"[^"]*"|'[^']*'|`[^`]*`|=>|[\w$]+|[^\s\w$]/g;

/** What `after` has in addition, if all of `before` is still there in its order. */
function addedTokens(before: unknown, after: unknown): string[] | undefined {
  if (typeof after !== "string") return undefined;
  const old = String(before ?? "").match(TOKEN) ?? [];
  let at = 0;
  const added = (after.match(TOKEN) ?? []).filter((token) => {
    if (token !== old[at]) return true;
    at++;
    return false;
  });
  return at === old.length ? added : undefined;
}

/** Only these make a type that had no short text, or one in parentheses. */
const WAS_LOST =
  /^(?:["'`{([?!]|=>|\d|(?:true|false|is|asserts|import|infer|typeof|unique|new)$)/;

/** `[start: number]` and `typeof useTable<Row>`. */
const HAD_NO_PART =
  /\[(?:\.\.\.)?[\w$]+\??: |, (?:\.\.\.)?[\w$]+\??: [^()]*\]|typeof [\w$.]+</;

const isCompleteType: Column = (before, after) => {
  const added = addedTokens(before, after) ?? [];
  return (
    added.some((token) => WAS_LOST.test(token)) ||
    (added.some((token) => /^[:<]$/.test(token)) &&
      HAD_NO_PART.test(String(after))) ||
    // `[A, ...T]`
    (added.includes(".") && /[[,] ?\.\.\.[\w$]+/.test(String(after)))
  );
};

const isLess: Column = (before, after) => Number(before) > Number(after);

const hashBefore = new Map<unknown, unknown>();

/** Two functions that had different hashes never get the same one. */
const separatesMore: Column = (before, after) => {
  if (before === null || after === null) return false;
  if (!hashBefore.has(after)) hashBefore.set(after, before);
  return hashBefore.get(after) === before;
};

const movedParams = new Set<string>();
const placeIn = ({ name, line_start, column_start, name_column_start }: Row) =>
  [name, line_start, column_start ?? name_column_start].join(" ");
/** The key of a reference or symbol: the file, the name, the kind and the place. */
const isMovedKey = (key: unknown) => {
  const [name, , line, column] = String(key).split(" ").slice(-4);
  return movedParams.has([name, line, column].join(" "));
};
const isMoved = (row: Row) => movedParams.has(placeIn(row));

const keyOf = (table: string, row: Row) =>
  KEYS[table]!.map((column) => row[column]).join(" ");

/** From the decorator to the name behind it. */
const isBehindDecorator: Column = (_, __, row, old) => {
  const distance =
    (Number(row["line_start"]) - Number(old["line_start"])) * 10_000 +
    Number(row["column_start"]) -
    Number(old["column_start"]);
  if (!row["is_optional"] || distance <= 0) return false;
  movedParams.add(placeIn(row)).add(placeIn(old));
  return true;
};

const leadsToMoved: Column = (before, after) =>
  isMovedKey(before) && isMovedKey(after);

const isTypeParam = (key: unknown) => String(key).includes(" type-param ");

/** `["promise"]` is the variable, and `["promise","await"]` its result. */
const waitsForPromise: Column = (before, after) =>
  String(after).replaceAll('["promise","await"', '["promise"') === before;

const fileOf = (row: Row): unknown =>
  row["file_path"] ??
  row["child_file_path"] ??
  String(row["reference_id"] ?? "").split(" ")[0];

const isInVue = (row: Row): boolean =>
  /\.vue(?: |$)/.test(String(fileOf(row) || row["element_id"]));

const newScopes = new Map<string, Row>();
const inFileOf = (row: Row, scope: unknown) => `${fileOf(row)} ${scope}`;
const isNewScope = (matches: (scope: Row) => boolean) => (row: Row) => {
  if (!matches(row)) return false;
  newScopes.set(inFileOf(row, row["local_id"]), row);
  return true;
};

/** `after` is a new scope inside of `before`. */
const isInNew =
  (matches: (scope: Row) => boolean): Column =>
  (before, after, row) => {
    let scope = after;
    let isWanted = false;
    for (;;) {
      const added = newScopes.get(inFileOf(row, scope));
      if (added === undefined) return isWanted && scope === before;
      isWanted ||= matches(added);
      scope = added["parent_local_id"];
    }
  };

const isInNewClass: Column = (before, after, row) =>
  before === null &&
  newScopes.has(inFileOf(row, (after as Row | null)?.["scopeId"] ?? after));

const isMethodOfNewClass: Column = (before, _, row, old) => {
  const thisClass = row["this_class"] ?? row["this_class_scope_id"];
  return before === null && isInNewClass(null, thisClass, row, old);
};

const isBlock = ({ kind }: Row) => kind === "block";
const isInNewBlock = isInNew(isBlock);

const movedNames = new Set<string>();

/** A name in a block, or a `var` that now belongs to the function around it. */
const movesName: Column = (before, after, row, old) => {
  const isVar = row["kind"] === "var" && /^(?:for|catch) /.test(String(before));
  if (!isVar && !isInNewBlock(before, after, row, old)) return false;
  movedNames.add(inFileOf(row, row["name"]));
  return true;
};

const leadsToMovedName: Column = (_, __, { reference_id }) => {
  const parts = String(reference_id).split(" ").slice(0, -3);
  return movedNames.has(parts.join(" "));
};

const sourcesOfCalls = new Set<string>();

/** `rule.save()` or `rules[0]()`, where another `rule` stands in a block of the file. */
const callsMovedName: Column = (_, after, row) => {
  if (!movedNames.has(usedName(row))) return false;
  sourcesOfCalls.add(inFileOf(row, String(after).split(" ")[0]));
  return true;
};

/** By file and name: `import name = require("…")` and `const name = require("…")`. */
const requiredNames = new Set<string>();
/** `import * as name` */
const namespaceNames = new Set<string>();
/** What stands in a function, a class or a block. */
const innerNames = new Set<string>();

const isExportedNow: Column = (before, after) =>
  !Number(before ?? 0) && Number(after) === 1;

/** By the file with the call, where `import { all } from "./barrel"` leads. */
const filesOfCalledModules = new Set<string>();

/** `all.save()`, which led nowhere before. */
const callsExportedModule: Column = (_, __, row, old) => {
  const isWanted =
    old["callee_symbol_id"] === null &&
    row["callee_symbol_id"] !== null &&
    row["callee_resolution_kind"] === "imported" &&
    row["receiver_symbol_id"] === null &&
    /^[\w$]+\.[\w$]+$/.test(String(row["callee_name"]));
  if (isWanted) {
    const [source] = String(row["callee_symbol_id"]).split(" ");
    filesOfCalledModules.add(inFileOf(row, source));
  }
  return isWanted;
};

const noteImports = (imports: readonly Row[]) => {
  for (const row of imports.filter(({ kind }) => kind === "require")) {
    for (const specifier of JSON.parse(String(row["specifiers"])) as string[]) {
      const [, name] = /^\* as (.+)$/.exec(specifier) ?? [];
      if (name !== undefined) requiredNames.add(inFileOf(row, name));
    }
  }
};

const noteSpecifiers = (specifiers: readonly Row[]) => {
  for (const row of specifiers) {
    if (row["kind"] !== "namespace") continue;
    namespaceNames.add(inFileOf(row, row["local_name"]));
  }
};

/** What `declare global` of the project has. */
const globalNames = new Set<unknown>();

/** `it()`, if the project declares it for everybody, as Jest's own does. */
const isOwnTestName: Column = (before, after, { callee_name }) =>
  before === "library" &&
  after === "unresolved" &&
  globalNames.has(callee_name);

/** Files with `declare namespace name` behind `export = name`. */
const filesWithNamespace = new Set<unknown>();

const notePlaces = (symbols: readonly Row[]) => {
  for (const row of symbols) {
    const { file_path, kind, name, body_line_count, signature } = row;
    if (String(signature).startsWith("global ")) globalNames.add(name);
    if (!/^(?:module|0$)/.test(String(row["scope_local_id"]))) {
      innerNames.add(inFileOf(row, name));
    } else if (kind === "namespace" && row["is_default_export"]) {
      filesWithNamespace.add(file_path);
    } else if (kind === "function" && body_line_count === null) {
      functionsWithoutBody.add(keyOf("symbols", row));
    }
  }
};

/** The file and the name of a reference, or of what a call starts with. */
const usedName = (row: Row): string => {
  const { reference_id, callee_name } = row;
  return reference_id === undefined
    ? inFileOf(row, String(callee_name).split(/[.[(?]/)[0])
    : String(reference_id).split(" ").slice(0, -3).join(" ");
};

const isImportedNow: Column = (_, __, row, old) => {
  const [now, before] = [row, old].map(
    (one) => one["resolution_kind"] ?? one["callee_resolution_kind"],
  );
  return (
    now === "imported" &&
    (before === "unresolved" || before === "global") &&
    requiredNames.has(usedName(row))
  );
};

const wasOnNamespace: Column = (_, __, row, old) =>
  old["callee_resolution_kind"] === "unresolved" &&
  row["callee_resolution_kind"] !== "imported" &&
  /^[\w$]+\.[\w$]+$/.test(String(row["callee_name"])) &&
  namespaceNames.has(usedName(row)) &&
  innerNames.has(usedName(row));

const filesThroughNamespace = new Set<unknown>();

/** Through an import that led to the file, but to no declaration. */
const leadsIntoNamespace: Column = (_, __, row, old) => {
  const [file] = String(row["resolved_symbol_id"]).split(" ");
  const isWanted =
    old["resolved_symbol_id"] === null &&
    row["resolution_kind"] === "imported" &&
    filesWithNamespace.has(file);
  if (isWanted) filesThroughNamespace.add(fileOf(row));
  return isWanted;
};

/** `app.get("/", …).post(…)`: the type that `get` returns was cut before. */
const isOnReturnedType: Column = (before, after, { callee_name }) =>
  before === null &&
  after !== null &&
  /\)\??\.#?\w+$/.test(String(callee_name));

/** What one version doesn't read, because the code is nested too deeply. */
const tooDeepBefore = new Set<unknown>();

const noteParseErrors = (errors: readonly Row[]) => {
  for (const { file_path, message } of errors) {
    if (
      /^(?:nested too deeply|parser threw: Maximum call)/.test(String(message))
    )
      tooDeepBefore.add(file_path);
  }
};

const isReadNow = (row: Row): boolean => tooDeepBefore.has(fileOf(row));

/** Imports that lead to another file, or no longer to one. */
const linksBefore = new Set<string>();
const linksNow = new Set<string>();

const leadsToWrittenTypes: Column = (before, after, row) => {
  const isWanted =
    before !== null &&
    Boolean(row["is_type_only"]) &&
    /\.d\.[cm]?ts$/.test(String(after));
  if (isWanted) {
    linksBefore.add(inFileOf(row, before));
    linksNow.add(inFileOf(row, after));
  }
  return isWanted;
};

/** `import("own-package").Name` in a type. */
const leadsToTypes: Column = (before, after, { source_kind }) =>
  source_kind === "type" &&
  before !== null &&
  /\.d\.[cm]?ts$/.test(String(after));

/** A name of such an import, which now has the declaration of that file. */
const isInWrittenTypes: Column = (_, after, row) =>
  linksNow.has(inFileOf(row, String(after).split(" ")[0]));

/**
 * Without what it didn't know, colors as JSON or `rgb()`, `10%` as 0.1. This
 * can't see whether the new value is right. All 1,316 in the six projects were
 * compared with the stylesheets on 31 December 2026, and they stand there so.
 */
const wasPutTogether: Column = (before, after) => {
  if (after === null) return false;
  const old = String(before);
  const words = old.match(/[\w-]+/g) ?? [];
  return (
    /\{"type":|rgb\(|\d/.test(old) ||
    words.every((word) => String(after).includes(word))
  );
};

const globals = new Set<unknown>();
/** At the top of a file, which can also be `declare global`. */
const functionsWithoutBody = new Set<unknown>();
const namesOfModule = new Set<string>();

/** From one of `declare global` to one of the module with the same name. */
const leavesGlobal: Column = (before, after, { reference_id }) => {
  const nameOf = (key: unknown) => String(key).split(" ").slice(0, 2).join(" ");
  if (
    !(globals.has(before) || functionsWithoutBody.has(before)) ||
    globals.has(after) ||
    functionsWithoutBody.has(after) ||
    nameOf(before) !== nameOf(after)
  ) {
    return false;
  }
  const parts = String(reference_id).split(" ").slice(0, -3);
  namesOfModule.add(parts.join(" "));
  return true;
};

/** A call on such a name, or on a type that isn't merged with the global one. */
const callsOfModule: Column = (_, after, row, old) => {
  const [first] = String(row["callee_name"]).split(".");
  if (globals.has(old["receiver_symbol_id"])) {
    return after === null || !globals.has(after);
  }
  if (!namesOfModule.has(inFileOf(row, first))) return false;
  sourcesOfCalls.add(inFileOf(row, String(after).split(" ")[0]));
  return true;
};

const quotedModules = new Set<string>();
const declaredInModules = new Set<unknown>();
const sourcesOfModules = new Set<string>();

/** What stands in `declare module "x" { … }`. */
const noteQuotedModules = (symbols: readonly Row[]) => {
  for (const { file_path, kind, name, signature } of symbols) {
    const isQuoted = /^(?:declare )?module ['"]/.test(String(signature));
    if (kind === "namespace" && isQuoted) {
      quotedModules.add(`${file_path} ${name}`).add(String(file_path));
    }
  }
  for (const row of symbols) {
    const { file_path, kind, name, parent_name } = row;
    if (!quotedModules.has(`${file_path} ${parent_name}`)) continue;
    declaredInModules.add(keyOf("symbols", row));
    // One can be the module, as in `namespace x {…} export = x`.
    if (kind === "namespace") quotedModules.add(`${file_path} ${name}`);
  }
};

const isDefaultOfModule: Column = (before, after, row) =>
  Number(before) === 0 &&
  Number(after) === 1 &&
  Boolean(row["is_default_export"]) &&
  declaredInModules.has(keyOf("symbols", row));

/** From an import into such a block, or out of one that adds to a module. */
const usesQuotedModule: Column = (_, __, row, old) => {
  const target = row["resolved_symbol_id"] ?? row["base_symbol_id"];
  const kind = row["resolution_kind"];
  if (declaredInModules.has(target)) {
    sourcesOfModules.add(inFileOf(row, String(target).split(" ")[0]));
  }
  const wasOutside =
    old["is_external"] === 1 || old["resolution_kind"] === "unresolved";
  return (
    wasOutside &&
    target != null &&
    (kind === "imported" || kind === "re-exported") &&
    (declaredInModules.has(target) || quotedModules.has(String(fileOf(row))))
  );
};

/** A function that such a module declares, or a member of a type in it. */
const callsQuotedModule: Column = (_, __, row, old) =>
  old["callee_symbol_id"] === null &&
  (declaredInModules.has(row["callee_symbol_id"]) ||
    declaredInModules.has(row["receiver_symbol_id"]));

const typeLinks: [from: unknown, to: unknown][] = [];
const filesInTypeCycles = new Set<unknown>();

/** `import("./b").B` in a type. */
const noteTypeLinks = (dynamicImports: readonly Row[]) => {
  for (const { file_path, source_kind, resolved_path } of dynamicImports) {
    if (source_kind === "type" && resolved_path !== null) {
      typeLinks.push([file_path, resolved_path]);
    }
  }
};

const isTypeLink = ({ from_path, to_path }: Row) =>
  typeLinks.some(([from, to]) => from === from_path && to === to_path);

/** Such a type links two files of one cycle, so the whole cycle may be new. */
const noteTypeCycles = (cycles: readonly Row[]) => {
  const byType = cycles.filter(({ kind }) => kind === "type");
  const rowOf = new Map(byType.map((row) => [row["file_path"], row]));
  const sizes = new Set(
    typeLinks
      .filter(([from, to]) => {
        const size = rowOf.get(from)?.["cycle_size"];
        return size !== undefined && size === rowOf.get(to)?.["cycle_size"];
      })
      .map(([from]) => rowOf.get(from)!["cycle_size"]),
  );
  const isBehindType = (path: unknown) =>
    typeLinks.some(([from, to]) =>
      String(path).includes(`${String(from)} -type-> ${String(to)}`),
    );
  for (const { file_path, cycle_size, path } of byType) {
    if (sizes.has(cycle_size) || isBehindType(path)) {
      filesInTypeCycles.add(file_path);
    }
  }
};

const isInTypeCycle = ({ file_path, kind }: Row) =>
  kind === "type" && filesInTypeCycles.has(file_path);

const isUnnamedClass = ({ kind, owner_symbol_name }: Row) =>
  kind === "class" && owner_symbol_name == null;

export const WANTED: readonly Wanted[] = [
  {
    name: "A variable that the code takes out of the environment is known by its name",
    gone: {
      runtime_markers: ({ kind, detail }) =>
        kind === "process-env" && detail == null,
    },
    added: {
      runtime_markers: ({ kind }) =>
        kind === "import-meta-env" || kind === "process-env",
    },
  },
  {
    name: "The source behind an entry is found in more cases",
    added: { package_entries: ({ kind }) => kind === "export" },
  },
  {
    name: "Types are complete",
    columns: {
      "symbols.return_type": isCompleteType,
      "symbols.signature": isCompleteType,
      "type_heritage.type_args": isCompleteType,
      "type_members.type": isCompleteType,
    },
  },
  {
    name: "The variable of a loop is one symbol",
    columns: {
      "file_metrics.const_count": isLess,
      "file_metrics.let_count": isLess,
      "file_metrics.var_count": isLess,
    },
    gone: {
      symbols: ({ name, signature, parent_name, kind }, hasTwin) =>
        hasTwin &&
        parent_name == null &&
        [name, `...${String(name)}`].includes(
          String(signature).split(":")[0],
        ) &&
        /^(?:const|let|var|(?:await )?using)$/.test(String(kind)),
    },
  },
  {
    name: "`as const` names nothing",
    gone: {
      bindings: ({ reference_id }) =>
        / const value /.test(String(reference_id)),
      references: ({ name, kind }) => name === "const" && kind === "value",
    },
  },
  {
    name: "A rest parameter has its type",
    columns: {
      "function_params.type_text": (before, after, { is_rest }) =>
        before === null && after !== null && Boolean(is_rest),
      "symbols.signature": (before, after, { kind, name }) =>
        kind === "param" &&
        before === `...${String(name)}` &&
        String(after).startsWith(`${before}: `),
    },
  },
  {
    name: "A parameter stands at its name, not at its decorator",
    columns: {
      "bindings.resolved_symbol_id": leadsToMoved,
      "calls.callee_symbol_id": leadsToMoved,
      "decorators.target_line_start": (before, after, { target_kind }) =>
        target_kind === "parameter" && Number(before) < Number(after),
      "decorators.target_symbol_id": leadsToMoved,
      "function_params.column_end": isBehindDecorator,
      "function_params.column_start": isBehindDecorator,
      "function_params.line_start": isBehindDecorator,
    },
    gone: {
      bindings: ({ reference_id }) => isMovedKey(reference_id),
      references: isMoved,
      symbols: isMoved,
    },
    added: {
      bindings: ({ reference_id }) => isMovedKey(reference_id),
      references: isMoved,
      symbols: isMoved,
    },
  },
  {
    name: "A method without parameters has its type parameters",
    columns: {
      "bindings.resolution_kind": (_, after, { resolved_symbol_id }) =>
        after === "same-file" && isTypeParam(resolved_symbol_id),
      "bindings.resolved_symbol_id": (_, after) => isTypeParam(after),
    },
    added: { symbols: ({ kind }) => kind === "type-param" },
  },
  {
    name: "`await promise` waits for a variable",
    columns: {
      "calls.receiver_type": waitsForPromise,
      "symbols.value_type": waitsForPromise,
    },
  },
  {
    name: "A base with a dot has its type arguments",
    columns: {
      "type_heritage.type_args": (before, after, { base_qualified_name }) =>
        before === null &&
        after !== null &&
        String(base_qualified_name).includes("."),
    },
  },
  {
    name: "A default class without a name has members",
    added: {
      scopes: isNewScope(isUnnamedClass),
      symbols: (row) => newScopes.has(inFileOf(row, row["class_scope_id"])),
      type_heritage: (row) =>
        newScopes.has(inFileOf(row, row["child_class_scope_id"])),
    },
    columns: {
      "calls.caller_scope": (before, after) =>
        (String(after).replace(/\$anon_\(class [^)]*\)\.?/, "") ||
          "<module>") === before,
      "calls.caller_symbol_id": isMethodOfNewClass,
      "calls.caller_symbol_index": isMethodOfNewClass,
      "calls.this_class": isInNewClass,
      "calls.this_class_scope_id": isInNewClass,
      "calls.scope_local_id": isInNew(isUnnamedClass),
      "references.scope_local_id": isInNew(isUnnamedClass),
      "scopes.parent_local_id": isInNew(isUnnamedClass),
      "symbols.class_scope_id": isInNewClass,
      "symbols.value_type": (before, after, row, old) =>
        String(after).startsWith('["this"') &&
        isInNewClass(before, row["class_scope_id"], row, old),
    },
  },
  {
    name: "A block has a scope of its own",
    added: {
      call_sources: (row) =>
        sourcesOfCalls.has(inFileOf(row, row["source_path"])),
      scopes: isNewScope(isBlock),
    },
    columns: {
      "async_calls.scope_local_id": isInNewBlock,
      "bindings.is_external": leadsToMovedName,
      "bindings.resolution_kind": leadsToMovedName,
      "bindings.resolved_symbol_id": leadsToMovedName,
      "calls.callee_resolution_kind": callsMovedName,
      "calls.callee_symbol_id": callsMovedName,
      "calls.receiver_symbol_id": callsMovedName,
      "calls.scope_local_id": isInNewBlock,
      "dynamic_imports.scope_local_id": isInNewBlock,
      "references.scope_local_id": isInNewBlock,
      "references.unindexed_scope_local_id": isInNewBlock,
      "runtime_markers.scope_local_id": isInNewBlock,
      "scopes.parent_local_id": isInNewBlock,
      "symbols.scope_local_id": movesName,
      "try_catch.containing_scope_local_id": isInNewBlock,
      "type_heritage.child_scope_local_id": isInNewBlock,
    },
  },
  {
    name: "`import name = require(…)` is an import",
    columns: {
      "bindings.is_external": isImportedNow,
      "bindings.resolution_kind": isImportedNow,
      "calls.callee_resolution_kind": isImportedNow,
    },
  },
  {
    name: "What hides `import * as name` isn't the module",
    columns: {
      "calls.callee_resolution_kind": wasOnNamespace,
      "calls.callee_symbol_id": wasOnNamespace,
      "calls.receiver_symbol_id": wasOnNamespace,
    },
  },
  {
    name: "The value of a CSS variable is what is written",
    columns: { "css_variables.value": wasPutTogether },
  },
  {
    name: "A CSS property without `--` is no variable",
    gone: { css_variables: ({ name }) => !String(name).startsWith("--") },
  },
  {
    name: "A name of the module comes before one for everybody",
    columns: {
      "bindings.resolved_symbol_id": leavesGlobal,
      "calls.callee_resolution_kind": callsOfModule,
      "calls.callee_symbol_id": callsOfModule,
      "calls.receiver_symbol_id": callsOfModule,
      "symbols.signature": (before, after, row) => {
        if (after !== `global ${String(before)}`) return false;
        globals.add(keyOf("symbols", row));
        return true;
      },
      "type_heritage.base_symbol_id": leavesGlobal,
    },
  },
  {
    name: "JSDoc of JavaScript names types of other files",
    added: {
      dynamic_imports: ({ file_path, source_kind }) =>
        source_kind === "type" &&
        (file_path === undefined || /\.[cm]?jsx?$/.test(String(file_path))),
    },
  },
  {
    name: "`declare module` says what a module has",
    added: {
      call_sources: (row) =>
        sourcesOfModules.has(inFileOf(row, row["source_path"])),
      dynamic_imports: ({ file_path, source_kind, scope_local_id }) =>
        source_kind === "type" &&
        quotedModules.has(String(file_path)) &&
        String(scope_local_id).startsWith("namespace "),
    },
    columns: {
      "bindings.is_external": usesQuotedModule,
      "bindings.resolution_kind": usesQuotedModule,
      "bindings.resolved_symbol_id": usesQuotedModule,
      "calls.callee_resolution_kind": callsQuotedModule,
      "calls.callee_symbol_id": callsQuotedModule,
      "calls.receiver_symbol_id": callsQuotedModule,
      "symbols.is_default_export": isDefaultOfModule,
      "symbols.is_exported": isDefaultOfModule,
      "type_heritage.base_file_path": usesQuotedModule,
      "type_heritage.base_symbol_id": usesQuotedModule,
      "type_heritage.resolution_kind": usesQuotedModule,
    },
  },
  {
    name: "`import type` from an own package leads to a declaration that somebody wrote",
    added: {
      dependencies: ({ from_path, to_path }) =>
        linksNow.has(`${from_path} ${to_path}`),
    },
    gone: {
      dependencies: ({ from_path, to_path }) =>
        linksBefore.has(`${from_path} ${to_path}`),
    },
    columns: {
      "bindings.resolved_symbol_id": isInWrittenTypes,
      "dynamic_imports.resolved_path": leadsToTypes,
      "imports.resolved_path": leadsToWrittenTypes,
    },
  },
  {
    name: "With `export = name`, what the namespace `name` has is exported",
    added: {
      call_sources: ({ file_path }) => filesThroughNamespace.has(file_path),
    },
    columns: {
      "bindings.is_external": leadsIntoNamespace,
      "bindings.resolved_symbol_id": leadsIntoNamespace,
    },
  },
  {
    name: "`#inner` leads nowhere if the package has no such entry",
    columns: {
      "imports.resolved_path": (before, after, { source }) =>
        after === null &&
        /^#.+#/.test(String(source)) &&
        /#[^/]*$/.test(String(before)),
    },
  },
  {
    name: "The texts in a constant object are known",
    columns: {
      "symbols.members": (before, after, { kind }) =>
        kind === "const" &&
        before === null &&
        String(after).startsWith('[{"name":'),
    },
  },
  {
    name: "A file with an unknown path is known as one",
    columns: Object.fromEntries(
      ["symbols.value_type", "calls.receiver_type"].map((column) => [
        column,
        (before: unknown, after: unknown) =>
          before === null && String(after).includes('{"import":null}'),
      ]),
    ),
  },
  {
    name: "A value is not the type of the same name",
    added: {
      exports: ({ kind, local_line }) =>
        kind === "value" && local_line !== null,
    },
    gone: {
      exports: ({ is_re_export, is_type_only, re_export_imported_name }) =>
        Boolean(is_re_export) &&
        Boolean(is_type_only) &&
        re_export_imported_name !== null,
    },
    columns: {
      "symbols.is_default_export": isExportedNow,
      "symbols.is_exported": isExportedNow,
    },
  },
  {
    name: "What a default value may replace is known",
    columns: {
      "symbols.value_type": (before, after) =>
        before === null &&
        /^\[(?:"require",\[|\{"import":).*,"or"[\],]/.test(String(after)),
    },
  },
  {
    name: "A call with a type around the name is a call",
    added: { calls: (_, hasTwin) => !hasTwin },
  },
  {
    name: "What a tagged template gives is a result",
    columns: Object.fromEntries(
      ["symbols.value_type", "calls.receiver_type"].map((column) => [
        column,
        (before: unknown, after: unknown) =>
          before === null && /^\[.*,\[\][\],]/.test(String(after)),
      ]),
    ),
  },
  {
    name: "`typeof name` in a type is marked",
    columns: {
      "references.is_qualifier": (before, after, { kind }) =>
        kind === "value" && Number(before) === 0 && Number(after) === 1,
    },
  },
  {
    name: "`export * as name` can be followed",
    added: {
      call_sources: (row) =>
        filesOfCalledModules.has(inFileOf(row, row["source_path"])),
    },
    columns: {
      "calls.callee_resolution_kind": callsExportedModule,
      "calls.callee_symbol_id": callsExportedModule,
    },
  },
  {
    name: "A signature says `declare`",
    columns: {
      "symbols.signature": (before, after, row, old) => {
        const [, rest] = /^declare ((?:const|let|var|class|enum) .*)$/s.exec(
          String(after),
        ) ?? [undefined, undefined];
        return (
          rest !== undefined &&
          (rest === before || isCompleteType(before, rest, row, old))
        );
      },
    },
  },
  {
    name: "A test name that the project declares is of no library",
    columns: { "calls.callee_resolution_kind": isOwnTestName },
  },
  {
    name: "With React Native, an import reaches the files of all platforms",
    added: {
      dependencies: ({ to_path }) =>
        /\.(?:native|ios|android|web|windows|macos)\.\w+$/.test(
          String(to_path),
        ),
    },
  },
  {
    name: "A call on what a method returns has its target",
    columns: {
      "calls.callee_resolution_kind": isOnReturnedType,
      "calls.callee_symbol_id": isOnReturnedType,
      "calls.receiver_symbol_id": isOnReturnedType,
      "calls.receiver_type": isOnReturnedType,
    },
  },
  {
    name: "Code that is nested deeply is read",
    gone: { parse_errors: isReadNow },
    added: {
      bindings: isReadNow,
      exports: isReadNow,
      file_metrics: isReadNow,
      references: isReadNow,
      scopes: isReadNow,
      symbols: isReadNow,
    },
    columns: {
      "file_metrics.const_count": (_, __, row) => isReadNow(row),
      "file_metrics.export_count": (_, __, row) => isReadNow(row),
    },
  },
  {
    name: "Vue files have rows for everything in them",
    added: Object.fromEntries(
      [
        "async_calls",
        "bindings",
        "calls",
        "components",
        "exports",
        "file_metrics",
        "function_params",
        "jsx_attributes",
        "jsx_elements",
        "references",
        "scopes",
        "symbols",
        "try_catch",
        "type_heritage",
        "type_members",
      ].map((table) => [table, isInVue]),
    ),
    columns: {
      "dynamic_imports.scope_local_id": (_, __, row) => isInVue(row),
      // A broken import ends where the script does.
      "imports.line_end": (_, __, row) => isInVue(row),
      "runtime_markers.scope_local_id": (_, __, row) => isInVue(row),
    },
  },
  {
    name: "Imports in the markup of a Svelte file count",
    added: {
      dependencies: ({ from_path, kind }) =>
        kind === "dynamic" && String(from_path).endsWith(".svelte"),
      // The rows of a single case don't name their file.
      dynamic_imports: ({ file_path = ".svelte" }) =>
        String(file_path).endsWith(".svelte"),
    },
  },
  {
    name: "A type in `import()` counts like `import type`",
    added: { dependencies: isTypeLink },
    // With an `import()` of the same file, it was only there as that.
    gone: {
      dependencies: (row) => row["kind"] === "dynamic" && isTypeLink(row),
    },
  },
  {
    name: "A type in `import()` closes a cycle",
    added: { module_cycles: isInTypeCycle },
    gone: { module_cycles: isInTypeCycle },
  },
  {
    name: "Each component of a statement counts",
    onlyInCases: true,
    columns: {
      "components.hooks_used": (before, after) =>
        addedTokens(after, before) !== undefined,
    },
    added: { components: () => true },
  },
  {
    name: "A member can be called `0`",
    added: { type_members: ({ name }) => String(name) === "0" },
  },
  {
    // The row doesn't say what kind of type it is from.
    name: "A union of objects has members",
    added: { type_members: () => true },
  },
  {
    name: "An empty frontmatter ends at once",
    onlyInCases: true,
    added: { import_specifiers: () => true, imports: () => true },
  },
  {
    name: "What Docusaurus runs is code",
    onlyInCases: true,
    added: { import_specifiers: () => true, imports: () => true },
  },
  {
    name: "Only its own name closes an element",
    onlyInCases: true,
    gone: { import_specifiers: () => true, imports: () => true },
  },
  {
    name: "An empty script moves nothing",
    onlyInCases: true,
    columns: Object.fromEntries(
      ["column_start", "column_end"].flatMap((column) =>
        ["", "specifier_"].map((start) => [
          `import_specifiers.${start}${column}`,
          (before: unknown, after: unknown) =>
            Number(before) === Number(after) + 1,
        ]),
      ),
    ),
  },
  {
    name: "A pattern that loads files is in the index",
    added: { dynamic_imports: ({ source_kind }) => source_kind === "pattern" },
  },
  {
    name: "What a file loads without an import is in the index",
    added: { file_loads: () => true },
  },
  {
    name: "A package of a private workspace that nobody can install counts as private",
    columns: {
      "package_entries.is_private": (before, after, { file_path }) =>
        before === 0 &&
        after === 1 &&
        /\.[cm]?tsx?$|^null$/.test(String(file_path)),
    },
  },
  {
    name: "The hash of a body sees values and operators",
    columns: { "symbols.body_hash": separatesMore },
  },
];

/** What makes a changed row the same one. Other tables have no changed rows. */
export const KEYS: Record<string, readonly string[]> = {
  async_calls: ["file_path", "line_start", "column_start"],
  bindings: ["reference_id"],
  calls: ["file_path", "callee_name", "line_start", "column_start"],
  components: ["file_path", "name"],
  decorators: ["file_path", "name", "line", "column_start"],
  dynamic_imports: ["file_path", "source_text", "line_start", "column_start"],
  file_metrics: ["file_path"],
  css_variables: ["file_path", "name", "scope", "line_number"],
  imports: ["file_path", "source", "kind", "line_number"],
  function_params: ["file_path", "owner_name", "position", "name"],
  import_specifiers: ["file_path", "local_name", "source", "line"],
  package_entries: ["declared_in", "kind", "subpath"],
  references: ["file_path", "name", "kind", "line_start", "column_start"],
  runtime_markers: ["file_path", "kind", "line_start", "column_start"],
  scopes: ["file_path", "local_id"],
  symbols: ["file_path", "name", "kind", "line_start", "name_column_start"],
  try_catch: ["file_path", "try_line_start", "try_line_end"],
  type_heritage: [
    "child_file_path",
    "child_name",
    "child_line_start",
    "relation",
    "base_simple_name",
  ],
  type_members: ["file_path", "symbol_name", "name", "line_start"],
};

/** The rows of a table that aren't the same, as pairs where they belong together. */
export function differencesOf(
  table: string,
  before: readonly Row[],
  after: readonly Row[],
): Difference[] {
  const [gone, added] = [
    withoutSame(before, after),
    withoutSame(after, before),
  ];
  const key = KEYS[table];
  const keyOf = (row: Row) =>
    JSON.stringify(key!.map((column) => row[column] ?? null));
  const waiting = key && Map.groupBy(gone, keyOf);
  const pairOf = new Map<Row, Row>();
  for (const row of added) {
    const others = waiting?.get(keyOf(row)) ?? [];
    const changes = (before: Row) =>
      changedColumns({ table, before, after: row }).length;
    const [closest] = others.toSorted((a, b) => changes(a) - changes(b));
    if (closest === undefined) continue;
    others.splice(others.indexOf(closest), 1);
    pairOf.set(closest, row);
  }
  const pairs = gone.map((row) => ({
    table,
    before: row,
    after: pairOf.get(row),
  }));
  const paired = new Set(pairs.map((pair) => pair.after));
  const alone: Difference[] = [
    ...pairs.filter((pair) => pair.after === undefined),
    ...added
      .filter((row) => !paired.has(row))
      .map((row) => ({ table, after: row })),
  ];
  if (key !== undefined && alone.length > 0) {
    const [old, now] = [before, after].map((rows) => new Set(rows.map(keyOf)));
    for (const one of alone) {
      one.hasTwin = one.before
        ? now!.has(keyOf(one.before))
        : old!.has(keyOf(one.after!));
    }
  }
  return [...pairs.filter((pair) => pair.after !== undefined), ...alone];
}

function withoutSame(rows: readonly Row[], others: readonly Row[]): Row[] {
  const counts = new Map<string, number>();
  for (const row of others) {
    const text = JSON.stringify(row);
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return rows.filter((row) => {
    const text = JSON.stringify(row);
    const count = counts.get(text) ?? 0;
    if (count > 0) counts.set(text, count - 1);
    return count === 0;
  });
}

export function changedColumns({ before, after }: Difference): string[] {
  if (before === undefined || after === undefined) return [];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (column) =>
      JSON.stringify(before[column]) !== JSON.stringify(after[column]),
  );
}

/** The names of the wanted differences in it. Nothing if a part is unknown. */
export function explain(
  difference: Difference,
  wanted: readonly Wanted[],
): string[] | undefined {
  const { table, before, after, hasTwin = false } = difference;
  if (before === undefined || after === undefined) {
    const found = wanted.find(({ gone, added }) =>
      before === undefined
        ? added?.[table]?.(after!, hasTwin)
        : gone?.[table]?.(before, hasTwin),
    );
    return found && [found.name];
  }
  const names = changedColumns(difference).map(
    (column) =>
      wanted.find(({ columns }) =>
        columns?.[`${table}.${column}`]?.(
          before[column] ?? null,
          after[column] ?? null,
          after,
          before,
        ),
      )?.name,
  );
  return names.every((name) => name !== undefined) ? names : undefined;
}

/** Counts what is wanted and keeps the rest. */
export class Findings {
  readonly wanted = new Map<string, number>();
  readonly unknown: Difference[] = [];
  readonly #rules: readonly Wanted[];

  constructor(place: "cases" | "projects") {
    this.#rules = WANTED.filter(
      ({ onlyInCases }) => place === "cases" || !onlyInCases,
    );
  }

  /** All rows of a table before and after. Gives the differences. */
  compare(
    table: string,
    before: readonly Row[],
    after: readonly Row[],
  ): Difference[] {
    if (table === "parse_errors") noteParseErrors(before);
    if (table === "imports") noteImports(after);
    if (table === "import_specifiers") noteSpecifiers(after);
    if (table === "symbols") {
      noteQuotedModules(after);
      notePlaces(after);
    }
    if (table === "dynamic_imports") noteTypeLinks(after);
    if (table === "module_cycles") noteTypeCycles(after);
    const differences = differencesOf(table, before, after);
    // The rules for changed rows ask which rows are new.
    const isNew = ({ before }: Difference) => Number(before === undefined);
    for (const difference of differences.toSorted(
      (a, b) => isNew(b) - isNew(a),
    )) {
      const names = explain(difference, this.#rules);
      if (names === undefined) this.unknown.push(difference);
      for (const name of new Set(names)) {
        this.wanted.set(name, (this.wanted.get(name) ?? 0) + 1);
      }
    }
    return differences;
  }
}

/** For a person: the place, and what changed. */
export function show(difference: Difference): string {
  const { table, before, after } = difference;
  const text = (row: Row | undefined) => JSON.stringify(row)?.slice(0, 900);
  if (before === undefined) return `+ ${text(after)}`;
  if (after === undefined) return `- ${text(before)}`;
  const key = KEYS[table]!.map((column) => String(before[column])).join(" ");
  const columns = changedColumns(difference).map(
    (column) =>
      `\n    ${column}: ${JSON.stringify(before[column] ?? null)} -> ${JSON.stringify(after[column] ?? null)}`,
  );
  return `~ ${key}${columns.join("")}`;
}
