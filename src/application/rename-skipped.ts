import type { CodemapDatabase } from "../db";
import type { ApplyInputRow, SkippedUseRow } from "./apply-engine";
import type { RenameExports } from "./rename-exports";
import { moduleObjectFiles, namespaceExportNames } from "./rename-modules";
import type { ModuleLookup, ModuleValue } from "./rename-modules";
import { childNodes, isAstNode, isModuleSource } from "./rename-source";
import type { AstNode, RenameSource, SourceReader } from "./rename-source";

interface SkippedContext {
  db: CodemapDatabase;
  oldName: string;
  exports: RenameExports;
  reader: SourceReader;
  lookup: ModuleLookup;
}

const TRANSPARENT = new Set([
  "AwaitExpression",
  "ChainExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);
const RECEIVER_PARENTS = new Set([
  "ExportSpecifier",
  "ImportNamespaceSpecifier",
  "MemberExpression",
  "TSQualifiedName",
  "TSTypeQuery",
  "VariableDeclarator",
]);
const LOADS_MODULE = /\bimport\b|\bfrom\b|\brequire|mock|\bmodule\b/i;
const MODULE_LOADERS =
  /^(require|requireActual|importActual|requireMock|importMock)$/;

function node(value: unknown): AstNode | undefined {
  return isAstNode(value) ? value : undefined;
}

function nodes(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isAstNode) : [];
}

function textOf(value: unknown): string | undefined {
  const at = node(value);
  if (at?.type === "Literal" && typeof at.value === "string") return at.value;
  return typeof at?.name === "string" ? at.name : undefined;
}

interface BoundName {
  name: string;
  line_start: number;
  column_start: number;
  resolution_kind: string | null;
  scope: number | null;
}

/** What the index knows about each name in a file: which declaration it means. */
function loadBoundNames(db: CodemapDatabase, file: string, oldName: string) {
  const byPlace = new Map<string, BoundName>();
  const rows = [
    ...db
      .query<BoundName>(
        `SELECT r.name, r.line_start, r.column_start, b.resolution_kind,
                s.scope_local_id AS scope
         FROM "references" r JOIN bindings b ON b.reference_id = r.id
         LEFT JOIN symbols s
           ON s.id = b.resolved_symbol_id AND s.file_path = r.file_path
         WHERE r.file_path = ?`,
      )
      .all(file),
    ...db
      .query<BoundName>(
        `SELECT name, name_line AS line_start, name_column_start AS column_start,
                NULL AS resolution_kind, scope_local_id AS scope
         FROM symbols WHERE file_path = ?`,
      )
      .all(file),
  ];
  for (const row of rows) {
    byPlace.set(`${row.line_start}:${row.column_start}`, row);
  }
  return {
    at: (line: number, column: number) => byPlace.get(`${line}:${column}`),
    /** Uses of a local declared in `scope`, or of an import with `null`. */
    usesOfOldName: (scope: number | null) =>
      rows.filter(
        (row) =>
          row.name === oldName &&
          row.scope === scope &&
          (scope !== null ||
            /^(imported|re-exported)$/.test(row.resolution_kind ?? "")),
      ),
  };
}

interface ModuleUse {
  start: number;
  /** `fn` in `const { fn } = await import("./lib")`: a rename keeps the key. */
  isKey: boolean;
}

/** Places in one file where the old name is read from a module object. */
function moduleUses(
  file: string,
  source: RenameSource,
  { db, oldName, exports, lookup: { resolve } }: SkippedContext,
  namespaceNames: ReadonlySet<string>,
): ModuleUse[] {
  const found = new Map<number, ModuleUse>();
  const unknownReceivers: AstNode[] = [];
  let hasEscaped = false;
  const imported = new Map<string, ModuleValue>();
  const local = new Map<string, ModuleValue>();
  const loaders = new Map<string, ModuleValue>();
  const takenOut = new Set<number>();
  let usesImport = false;
  const names = loadBoundNames(db, file, oldName);
  const boundName = (at: AstNode) => {
    const line = source.lineOf(at.start);
    return names.at(line, at.start - source.offsetOf(line, 0));
  };
  /** Declaring scope and name, so two locals named alike stay apart. */
  const localKey = (at: AstNode | undefined): string | undefined => {
    const bound = at && boundName(at);
    return bound && bound.scope !== null
      ? `${bound.scope}:${bound.name}`
      : undefined;
  };

  const member = (of: ModuleValue, name: string): ModuleValue | undefined => {
    const target = of.file && exports.namespaceTarget(of.file, name);
    if (target) return { file: target };
    const isUnknown = of.file === null || of.packageDirectory !== undefined;
    return isUnknown && namespaceNames.has(name) ? of : undefined;
  };
  const report = (of: ModuleValue | undefined, at: AstNode | undefined) => {
    if (of && at && exports.offers(of)) {
      const isKey = found.get(at.start)?.isKey ?? false;
      found.set(at.start, { start: at.start, isKey });
    }
  };
  const read = (of: ModuleValue | undefined, at: AstNode | undefined) => {
    const name = textOf(at);
    if (!of || name === undefined) return undefined;
    if (name === oldName) report(of, at);
    return member(of, name);
  };

  function evaluate(value: unknown): ModuleValue | undefined {
    const at = node(value);
    if (!at) return undefined;
    if (TRANSPARENT.has(at.type)) {
      return evaluate(at.expression ?? at.argument);
    }
    switch (at.type) {
      case "Identifier":
      case "JSXIdentifier": {
        const key = localKey(at);
        if (key !== undefined) return local.get(key);
        return /^(imported|re-exported)$/.test(
          boundName(at)?.resolution_kind ?? "",
        )
          ? imported.get(textOf(at) ?? "")
          : undefined;
      }
      case "ImportExpression": {
        return resolve(file, textOf(at.source));
      }
      case "TSImportType": {
        return at.qualifier ? undefined : resolve(file, textOf(at.source));
      }
      case "TSTypeQuery": {
        return evaluate(at.exprName);
      }
      case "MemberExpression":
      case "JSXMemberExpression": {
        const name = textOf(at.property);
        const of = evaluate(at.object);
        return of && name !== undefined ? member(of, name) : undefined;
      }
      case "TSQualifiedName": {
        const of = evaluate(at.left);
        return of && member(of, textOf(at.right) ?? "");
      }
      case "ArrayExpression": {
        return evaluate(nodes(at.elements).at(-1));
      }
      case "CallExpression": {
        const callee = node(at.callee);
        const args = nodes(at.arguments);
        const name = textOf(callee?.property ?? callee) ?? "";
        const [type] = nodes(node(at.typeArguments)?.params);
        const loader = callee?.type === "Identifier" && localKey(callee);
        return (
          (loader ? loaders.get(loader) : undefined) ??
          (MODULE_LOADERS.test(name)
            ? resolve(file, textOf(args[0]))
            : undefined) ??
          evaluate(type) ??
          evaluate(args.at(-1))
        );
      }
      default: {
        return undefined;
      }
    }
  }

  /** `{ m: L }`, `[L]`, `api.m = L`: later reads through it can't be followed. */
  function reportStored(value: unknown) {
    let at = node(value);
    while (at && TRANSPARENT.has(at.type))
      at = node(at.expression ?? at.argument);
    if (!at || at.type === "ArrayExpression") return;
    if (at.type === "CallExpression") {
      const callee = node(at.callee);
      const isLoader =
        MODULE_LOADERS.test(textOf(callee?.property ?? callee) ?? "") ||
        loaders.has(localKey(callee) ?? "");
      if (!isLoader) return;
    }
    const of = evaluate(at);
    if (of && exports.leads(of)) {
      found.set(at.start, { start: at.start, isKey: false });
    }
  }

  /** `const load = () => import("./lib")` returns a module object. */
  function bindLoader(id: unknown, value: unknown) {
    const fn = node(value);
    const key = localKey(node(id));
    if (!fn || key === undefined || !Array.isArray(fn.params)) return;
    const body = node(fn.body);
    const returned = body?.body
      ? nodes(body.body).find((at) => at.type === "ReturnStatement")?.argument
      : body;
    const of = evaluate(returned);
    if (of) loaders.set(key, of);
  }

  function bind(pattern: unknown, of: ModuleValue | undefined): void {
    const at = node(pattern);
    if (!at || !of) return;
    if (at.type === "AssignmentPattern") bind(at.left, of);
    const key = at.type === "Identifier" ? localKey(at) : undefined;
    if (key !== undefined) local.set(key, of);
    if (at.type !== "ObjectPattern") return;
    for (const property of nodes(at.properties)) {
      if (property.type !== "Property") continue;
      const name = node(property.key);
      bind(property.value, read(of, name));
      const use = name && found.get(name.start);
      if (use && textOf(name) === oldName) keepLocalUses(use, property);
    }
  }

  /** The later uses belong to the listed line: `{ fn }` names both. */
  function keepLocalUses(use: ModuleUse, property: AstNode) {
    const value = node(property.value);
    const target = value?.type === "AssignmentPattern" ? value.left : value;
    if (property.shorthand === true) use.isKey = true;
    if (textOf(target) !== oldName) return;
    const scope = boundName(node(target)!)?.scope;
    if (scope !== null && scope !== undefined) takenOut.add(scope);
  }

  function bindImports(statement: AstNode) {
    const of = resolve(file, textOf(statement.source));
    if (!of) return;
    for (const specifier of nodes(statement.specifiers)) {
      const name = textOf(specifier.local) ?? "";
      const importedName =
        specifier.type === "ImportDefaultSpecifier"
          ? "default"
          : textOf(specifier.imported ?? specifier.local);
      if (specifier.type === "ImportNamespaceSpecifier") {
        imported.set(name, of);
      } else if (importedName !== undefined) {
        const target = member(of, importedName);
        if (target && specifier.type !== "ExportSpecifier") {
          imported.set(name, target);
        }
        if (importedName === oldName && exports.offers(of)) {
          report(of, node(specifier.imported ?? specifier.local));
          if (name === oldName) usesImport = true;
        }
      }
    }
  }

  function visit(at: AstNode, parent?: AstNode) {
    switch (at.type) {
      case "VariableDeclarator": {
        bind(at.id, evaluate(at.init));
        bindLoader(at.id, at.init);
        break;
      }
      case "FunctionDeclaration": {
        bindLoader(at.id, at);
        break;
      }
      case "AssignmentExpression": {
        bind(at.left, evaluate(at.right));
        if (node(at.left)?.type === "MemberExpression") reportStored(at.right);
        break;
      }
      case "ObjectExpression": {
        for (const property of nodes(at.properties)) {
          reportStored(property.value ?? property.argument);
        }
        break;
      }
      case "ArrayExpression": {
        for (const element of nodes(at.elements)) {
          reportStored(
            element.type === "SpreadElement" ? element.argument : element,
          );
        }
        break;
      }
      case "PropertyDefinition": {
        reportStored(at.value);
        break;
      }
      case "Identifier": {
        const type = node(node(at.typeAnnotation)?.typeAnnotation);
        if (type) bind(at, evaluate(type));
        const isRead =
          parent !== undefined &&
          !RECEIVER_PARENTS.has(parent.type) &&
          !(parent.type === "Property" && parent.key === at);
        const of = isRead ? evaluate(at) : undefined;
        const isKnown = of?.file || of?.packageDirectory !== undefined;
        if (of && isKnown && exports.offers(of)) hasEscaped = true;
        break;
      }
      case "CallExpression": {
        const callee = node(at.callee);
        const args = nodes(at.arguments);
        const name = textOf(callee?.property ?? callee) ?? "";
        if (name === "then") {
          bind(nodes(args[0]?.params)[0], evaluate(callee?.object));
        }
        // `vi.spyOn(L, "fn")`: the string names a member of the module object.
        const named = args.find(
          (arg) => arg.type === "Literal" && arg.value === oldName,
        );
        if (named && args[0]?.type === "Identifier") {
          report(evaluate(args[0]), named);
        }
        if (/mock/i.test(name)) {
          const of =
            resolve(file, textOf(args[0])) ??
            (args[0]?.type === "ImportExpression"
              ? evaluate(args[0])
              : undefined);
          if (of) for (const arg of args.slice(1)) reportKeys(of, arg);
        }
        break;
      }
      case "MemberExpression": {
        const isName =
          at.computed !== true || node(at.property)?.type === "Literal";
        if (isName && textOf(at.property) === oldName) {
          const of = evaluate(at.object);
          const property = node(at.property);
          report(of, property);
          if (!of && property && node(at.object)?.type === "Identifier") {
            unknownReceivers.push(property);
          }
        }
        break;
      }
      case "JSXMemberExpression": {
        read(evaluate(at.object), node(at.property));
        break;
      }
      case "TSQualifiedName": {
        read(evaluate(at.left), node(at.right));
        break;
      }
      case "TSIndexedAccessType": {
        read(evaluate(at.objectType), node(node(at.indexType)?.literal));
        break;
      }
      case "TSImportType": {
        visitImportType(at);
        break;
      }
      case "TSModuleDeclaration": {
        const of = resolve(
          file,
          node(at.id)?.type === "Literal" ? textOf(at.id) : undefined,
        );
        for (const statement of nodes(node(at.body)?.body)) {
          const declaration = node(statement.declaration) ?? statement;
          if (textOf(declaration.id) === oldName) {
            report(of, node(declaration.id));
          }
        }
        break;
      }
    }
    const parentOfChild = TRANSPARENT.has(at.type) ? parent : at;
    for (const child of childNodes(at)) visit(child, parentOfChild);
  }

  function reportKeys(of: ModuleValue, at: AstNode) {
    if (at.type === "Property" && textOf(at.key) === oldName) {
      report(of, node(at.key));
    }
    for (const child of childNodes(at)) reportKeys(of, child);
  }

  function visitImportType(at: AstNode) {
    const names: AstNode[] = [];
    let qualifier = node(at.qualifier);
    while (qualifier?.type === "TSQualifiedName") {
      const right = node(qualifier.right);
      if (right) names.unshift(right);
      qualifier = node(qualifier.left);
    }
    if (qualifier) names.unshift(qualifier);
    let of = resolve(file, textOf(at.source));
    for (const name of names) of = read(of, name);
  }

  for (const statement of nodes(source.program.body)) {
    if (statement.source) bindImports(statement);
  }
  // Twice, so a helper that is declared further down is known.
  for (const statement of nodes(source.program.body)) visit(statement);
  for (const statement of nodes(source.program.body)) visit(statement);
  // `[L].map((lib) => lib.fn())`: the module object went somewhere unknown.
  if (hasEscaped) {
    for (const { start } of unknownReceivers) {
      if (!found.has(start)) found.set(start, { start, isKey: false });
    }
  }
  for (const scope of usesImport ? [...takenOut, null] : takenOut) {
    for (const { line_start, column_start } of names.usesOfOldName(scope)) {
      const start = source.offsetOf(line_start, column_start);
      if (!found.has(start)) found.set(start, { start, isKey: false });
    }
  }
  return [...found.values()];
}

/** Uses of a script's global: a file without imports and exports shares its names. */
function globalUses(
  db: CodemapDatabase,
  oldName: string,
  definitionFiles: ReadonlySet<string>,
): SkippedUseRow[] {
  const moduleFile = db.query(
    `SELECT 1 FROM imports WHERE file_path = ?
     UNION ALL SELECT 1 FROM exports WHERE file_path = ?`,
  );
  if ([...definitionFiles].every((file) => moduleFile.get(file, file))) {
    return [];
  }
  return db
    .query<SkippedUseRow>(
      `SELECT r.file_path, r.line_start FROM "references" r
       JOIN bindings b ON b.reference_id = r.id
       WHERE r.name = ? AND b.resolution_kind = 'unresolved'
         AND r.unindexed_scope_local_id IS NULL`,
    )
    .all(oldName);
}

/** Whether a module object may leave a file that never spells the renamed name. */
function passesModuleOn(
  text: string,
  namespaceNames: ReadonlySet<string>,
): boolean {
  if (/\b(require|import)\s*\(/.test(text)) return true;
  const imports = [...text.matchAll(/\*\s*as\s+([\w$]+)/g)].map(
    ([, name]) => name!,
  );
  return [...imports, ...namespaceNames].some((name) =>
    new RegExp(
      `(?<![\\w$]|\\bas\\s+)${escapeName(name)}(?![\\w$]|\\s*[.?!])`,
    ).test(text),
  );
}

function nameLines(text: string, pattern: RegExp): number[] {
  return text
    .split("\n")
    .flatMap((line, index) => (pattern.test(line) ? [index + 1] : []));
}

function jsDocLines(
  file: string,
  reader: SourceReader,
  name: string,
  isParameter: boolean,
): number[] {
  const parameter = isParameter ? "|@param\\s+(\\{.*\\}\\s+)?\\[?" : "";
  const typed = new RegExp(
    `(\\{[^}]*|@(see|throws|extends|augments|implements)\\s+|@template\\s+(\\{.*\\}\\s+)?\\[?${parameter})(?<![\\w$])${name}(?![\\w$])`,
  );
  if (nameLines(reader.textOf(file) ?? "", typed).length === 0) return [];
  const source = reader.sourceOf(file);
  return (source?.comments ?? []).flatMap((comment) => {
    if (comment.type !== "Block" || !comment.value.startsWith("*")) return [];
    const first = source?.lineOf(comment.start) ?? 1;
    return nameLines(comment.value, typed).map((line) => first + line - 1);
  });
}

/** Files with a syntax error that contain the name. */
export function brokenFilesWithName(
  db: CodemapDatabase,
  oldName: string,
  reader: SourceReader,
): string[] {
  return db
    .query<{ file_path: string }>(
      "SELECT DISTINCT file_path FROM parse_errors ORDER BY file_path",
    )
    .all()
    .map((row) => row.file_path)
    .filter((file) => {
      const text = reader.textOf(file);
      return text === undefined || wholeName(oldName).test(text);
    });
}

function wholeName(name: string): RegExp {
  return new RegExp(`(?<![\\w$])${escapeName(name)}(?![\\w$])`);
}

function escapeName(name: string): string {
  return name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** Possible uses that a `rename-preview` run leaves alone. Call it before the edits are written. */
export function findSkippedRenameUses(
  context: SkippedContext & {
    rows: readonly ApplyInputRow[];
    brokenFiles: readonly string[];
    /** `.vue`, `.svelte`, `.mdx`: they can import, and codemap reads none of them. */
    unreadFiles: readonly string[];
  },
): SkippedUseRow[] {
  const { db, oldName, reader, rows, exports, lookup } = context;
  const { definitionFiles } = exports;
  const name = wholeName(oldName);

  const editedLines = new Set<string>();
  const edited = new Set<string>();
  for (const row of rows) {
    const line = `${row.file_path}:${row.line_start}`;
    const column = (row.column_start ?? 0) + row.before_pattern.length;
    editedLines.add(line);
    edited.add(`${line}:${column - oldName.length}`);
  }
  const places = new Map<string, SkippedUseRow>();
  const add = (file_path: string, line_start: number) => {
    places.set(`${file_path}:${line_start}`, { file_path, line_start });
  };
  const indexedLines = db.query<{ line_start: number }>(
    'SELECT line_start FROM "references" WHERE file_path = ? AND name = ?',
  );
  /** For a file that can't be checked: each line with the name. */
  const addUnchecked = (file: string) => {
    const text = reader.textOf(file);
    const known = indexedLines.all(file, oldName).map((row) => row.line_start);
    const lines =
      text !== undefined
        ? nameLines(text, name)
        : known.length > 0
          ? known
          : [1];
    for (const line of lines) {
      if (!editedLines.has(`${file}:${line}`)) add(file, line);
    }
  };

  const namespaceNames = namespaceExportNames(db);
  const candidates = [...definitionFiles].some(exports.publishes)
    ? moduleObjectFiles(db, oldName, namespaceNames, definitionFiles, lookup)
    : new Map<string, boolean>();
  for (const [file, loadsDefinition] of candidates) {
    const text = reader.textOf(file);
    if (text !== undefined) {
      const canUse = name.test(text) && LOADS_MODULE.test(text);
      if (
        !canUse &&
        !(loadsDefinition && passesModuleOn(text, namespaceNames))
      ) {
        continue;
      }
    }
    const source = reader.sourceOf(file);
    if (!source || source.hasErrors) {
      addUnchecked(file);
      continue;
    }
    for (const { start, isKey } of moduleUses(
      file,
      source,
      context,
      namespaceNames,
    )) {
      const line = source.lineOf(start);
      const column = start - source.offsetOf(line, 0);
      if (isKey || !edited.has(`${file}:${line}:${column}`)) add(file, line);
    }
  }
  const parameter = db.query(
    "SELECT 1 FROM symbols WHERE file_path = ? AND name = ? AND kind = 'param'",
  );
  for (const file of new Set(rows.map((row) => row.file_path))) {
    const isParameter = Boolean(parameter.get(file, oldName));
    for (const line of jsDocLines(
      file,
      reader,
      escapeName(oldName),
      isParameter,
    )) {
      add(file, line);
    }
  }
  for (const use of globalUses(db, oldName, definitionFiles)) {
    add(use.file_path, use.line_start);
  }
  for (const file of context.brokenFiles) addUnchecked(file);
  const isModuleFile = db.query(
    `SELECT 1 FROM imports WHERE file_path = ?
     UNION ALL SELECT 1 FROM exports WHERE file_path = ?`,
  );
  const isSeenOutside = [...definitionFiles].some((file) => {
    if (exports.publishes(file)) return true;
    if (isModuleFile.get(file, file)) return false;
    const source = reader.sourceOf(file);
    return !source || !isModuleSource(source);
  });
  if (isSeenOutside) {
    for (const file of context.unreadFiles) {
      for (const line of nameLines(reader.textOf(file) ?? "", name)) {
        add(file, line);
      }
    }
  }
  return [...places.values()].sort(
    (a, b) =>
      (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0) ||
      a.line_start - b.line_start,
  );
}
