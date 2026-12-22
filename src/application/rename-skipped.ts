import { join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { resolveModuleSpecifier } from "../resolver";
import type { ApplyInputRow, SkippedUseRow } from "./apply-engine";
import type { RenameExports } from "./rename-exports";
import { childNodes, isAstNode } from "./rename-source";
import type { AstNode, RenameSource, SourceReader } from "./rename-source";

/** A module object: its indexed file, or null when it is ours but unresolved. */
interface ModuleValue {
  file: string | null;
}

interface SkippedContext {
  db: CodemapDatabase;
  projectRoot: string;
  oldName: string;
  exports: RenameExports;
  reader: SourceReader;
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

interface OwnPackage {
  directory: string;
  exports: unknown;
}

/** The project's own packages: imports of them may not resolve without a build. */
function ownPackages(
  db: CodemapDatabase,
  reader: SourceReader,
): Map<string, OwnPackage> {
  const packages = new Map<string, OwnPackage>();
  for (const { path } of db
    .query<{ path: string }>(
      "SELECT path FROM files WHERE path = 'package.json' OR path LIKE '%/package.json'",
    )
    .all()) {
    try {
      const manifest: unknown = JSON.parse(reader.textOf(path) ?? "");
      if (typeof manifest !== "object" || manifest === null) continue;
      const name = Reflect.get(manifest, "name");
      if (typeof name !== "string") continue;
      packages.set(name, {
        directory: posix.dirname(path),
        exports: Reflect.get(manifest, "exports"),
      });
    } catch {
      continue;
    }
  }
  return packages;
}

/** Every file an entry of a package's `exports` names, for any condition. */
function exportedFiles(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  return typeof entry === "object" && entry !== null
    ? Object.values(entry).flatMap(exportedFiles)
    : [];
}

function createModuleLookup({ db, projectRoot, reader }: SkippedContext) {
  const indexed = db.query("SELECT 1 FROM files WHERE path = ?");
  const own = ownPackages(db, reader);
  return (
    from: string,
    source: string | undefined,
  ): ModuleValue | undefined => {
    if (source === undefined) return undefined;
    const file = resolveModuleSpecifier(join(projectRoot, from), source);
    if (file !== null && indexed.get(file)) return { file };
    if (file?.includes("node_modules/")) return undefined;
    const name = source.split("/", source.startsWith("@") ? 2 : 1).join("/");
    const ownPackage = own.get(name);
    if (!ownPackage) {
      return /^(\.|#|~|\/|@\/)/.test(source) ? { file: null } : undefined;
    }
    const { directory, exports } = ownPackage;
    const subpath = `.${source.slice(name.length)}`;
    const entry =
      typeof exports === "object" && exports !== null
        ? Reflect.get(exports, subpath)
        : undefined;
    const target = exportedFiles(entry ?? (subpath === "." ? exports : null))
      .map((path) => posix.join(directory, path))
      .find((path) => indexed.get(path));
    return { file: target ?? null };
  };
}

/** Offsets in one file where the old name is read from a module object. */
function moduleUses(
  file: string,
  source: RenameSource,
  { db, oldName, exports }: SkippedContext,
  lookup: ReturnType<typeof createModuleLookup>,
  namespaceNames: ReadonlySet<string>,
): Set<number> {
  const found = new Set<number>();
  const unknownReceivers: AstNode[] = [];
  let hasEscaped = false;
  const imported = new Map<string, ModuleValue>();
  const local = new Map<string, ModuleValue>();
  const loaders = new Map<string, ModuleValue>();
  const isShadowed = db.query(
    `SELECT 1 FROM "references" r JOIN bindings b ON b.reference_id = r.id
     WHERE r.file_path = ? AND r.line_start = ? AND r.column_start = ?
       AND b.resolution_kind != 'imported'`,
  );

  const member = (of: ModuleValue, name: string): ModuleValue | undefined => {
    if (of.file === null) {
      return namespaceNames.has(name) ? { file: null } : undefined;
    }
    const target = exports.namespaceTarget(of.file, name);
    return target === null ? undefined : { file: target };
  };
  const report = (of: ModuleValue | undefined, at: AstNode | undefined) => {
    if (of && at && (of.file === null || exports.publishes(of.file))) {
      found.add(at.start);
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
        const name = textOf(at) ?? "";
        const known = local.get(name) ?? imported.get(name);
        if (!known || local.has(name)) return known;
        const line = source.lineOf(at.start);
        const column = at.start - source.offsetOf(line, 0);
        return isShadowed.get(file, line, column) ? undefined : known;
      }
      case "ImportExpression": {
        return lookup(file, textOf(at.source));
      }
      case "TSImportType": {
        return at.qualifier ? undefined : lookup(file, textOf(at.source));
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
        return (
          loaders.get(name) ??
          (MODULE_LOADERS.test(name)
            ? lookup(file, textOf(args[0]))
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

  /** `const load = () => import("./lib")` returns a module object. */
  function bindLoader(id: unknown, value: unknown) {
    const fn = node(value);
    const name = textOf(id);
    if (!fn || name === undefined || !Array.isArray(fn.params)) return;
    const body = node(fn.body);
    const returned = body?.body
      ? nodes(body.body).find((at) => at.type === "ReturnStatement")?.argument
      : body;
    const of = evaluate(returned);
    if (of) loaders.set(name, of);
  }

  function bind(pattern: unknown, of: ModuleValue | undefined): void {
    const at = node(pattern);
    if (!at || !of) return;
    if (at.type === "AssignmentPattern") bind(at.left, of);
    if (at.type === "Identifier") local.set(textOf(at) ?? "", of);
    if (at.type !== "ObjectPattern") return;
    for (const property of nodes(at.properties)) {
      if (property.type !== "Property") continue;
      bind(property.value, read(of, node(property.key)));
    }
  }

  function bindImports(statement: AstNode) {
    const of = lookup(file, textOf(statement.source));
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
        if (importedName === oldName && of.file === null) {
          report(of, node(specifier.imported ?? specifier.local));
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
        if (of?.file && exports.publishes(of.file)) hasEscaped = true;
        break;
      }
      case "CallExpression": {
        const callee = node(at.callee);
        const args = nodes(at.arguments);
        const name = textOf(callee?.property ?? callee) ?? "";
        if (name === "then") {
          bind(nodes(args[0]?.params)[0], evaluate(callee?.object));
        }
        if (/mock/i.test(name)) {
          const of =
            lookup(file, textOf(args[0])) ??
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
        const of = lookup(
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
    for (const child of childNodes(at)) visit(child, at);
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
    let of = lookup(file, textOf(at.source));
    for (const name of names) of = read(of, name);
  }

  for (const statement of nodes(source.program.body)) {
    if (statement.source) bindImports(statement);
  }
  // Twice, so a helper that is declared further down is known.
  for (const statement of nodes(source.program.body)) visit(statement);
  for (const statement of nodes(source.program.body)) visit(statement);
  // `[L].map((lib) => lib.fn())`: the module object went somewhere unknown.
  if (hasEscaped) for (const at of unknownReceivers) found.add(at.start);
  return found;
}

/** Files that can hold a module object or mention the name in a declaration. */
function candidateFiles(db: CodemapDatabase, oldName: string): string[] {
  return db
    .query<{ file_path: string }>(
      `SELECT file_path FROM "references" WHERE name = ?
       UNION SELECT file_path FROM symbols WHERE name = ?
       UNION SELECT file_path FROM import_specifiers WHERE kind = 'namespace'
       UNION SELECT file_path FROM dynamic_imports
       UNION SELECT file_path FROM imports WHERE kind = 'require'
       UNION SELECT file_path FROM calls WHERE callee_name LIKE '%mock%'
       ORDER BY file_path`,
    )
    .all(oldName, oldName)
    .map((row) => row.file_path);
}

function namespaceExportNames(db: CodemapDatabase): Set<string> {
  return new Set(
    db
      .query<{ name: string }>(
        `SELECT name FROM exports
         WHERE is_re_export = 1 AND re_export_imported_name IS NULL AND name != '*'
         UNION
         SELECT e.name FROM exports e
         JOIN import_specifiers s ON s.file_path = e.file_path AND s.kind = 'namespace'
           AND s.local_name = COALESCE(e.re_export_imported_name, e.name)
         WHERE e.is_re_export = 0`,
      )
      .all()
      .map((row) => row.name),
  );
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

function nameLines(text: string, pattern: RegExp): number[] {
  return text
    .split("\n")
    .flatMap((line, index) => (pattern.test(line) ? [index + 1] : []));
}

function jsDocLines(
  source: RenameSource,
  name: string,
  isParameter: boolean,
): number[] {
  const parameter = isParameter ? "|@param\\s+(\\{.*\\}\\s+)?\\[?" : "";
  const typed = new RegExp(
    `(\\{[^}]*|@(see|throws|extends|augments|implements)\\s+${parameter})(?<![\\w$])${name}(?![\\w$])`,
  );
  return source.comments.flatMap((comment) => {
    if (comment.type !== "Block" || !comment.value.startsWith("*")) return [];
    const first = source.lineOf(comment.start);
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
    .filter((file) => wholeName(oldName).test(reader.textOf(file) ?? ""));
}

function wholeName(name: string): RegExp {
  return new RegExp(`(?<![\\w$])${escapeName(name)}(?![\\w$])`);
}

function escapeName(name: string): string {
  return name.replace(/\$/g, "\\$");
}

/** Possible uses that a `rename-preview` run leaves alone. Call it before the edits are written. */
export function findSkippedRenameUses(
  context: SkippedContext & {
    rows: readonly ApplyInputRow[];
    brokenFiles: readonly string[];
  },
): SkippedUseRow[] {
  const { db, oldName, reader, rows } = context;
  const lookup = createModuleLookup(context);
  const namespaceNames = namespaceExportNames(db);
  const name = wholeName(oldName);

  const edited = new Set(
    rows.map((row) => {
      const column = (row.column_start ?? 0) + row.before_pattern.length;
      return `${row.file_path}:${row.line_start}:${column - oldName.length}`;
    }),
  );
  const editedLines = new Set(
    rows.map((row) => `${row.file_path}:${row.line_start}`),
  );
  const places = new Map<string, SkippedUseRow>();
  const add = (file_path: string, line_start: number) => {
    places.set(`${file_path}:${line_start}`, { file_path, line_start });
  };

  const isPublished = [...context.exports.definitionFiles].some(
    context.exports.publishes,
  );
  for (const file of isPublished ? candidateFiles(db, oldName) : []) {
    if (!name.test(reader.textOf(file) ?? "")) continue;
    const source = reader.sourceOf(file);
    if (!source) continue;
    for (const offset of moduleUses(
      file,
      source,
      context,
      lookup,
      namespaceNames,
    )) {
      const line = source.lineOf(offset);
      const column = offset - source.offsetOf(line, 0);
      if (!edited.has(`${file}:${line}:${column}`)) add(file, line);
    }
  }
  const parameter = db.query(
    "SELECT 1 FROM symbols WHERE file_path = ? AND name = ? AND kind = 'param'",
  );
  for (const file of new Set(rows.map((row) => row.file_path))) {
    const source = reader.sourceOf(file);
    if (!source) continue;
    const isParameter = Boolean(parameter.get(file, oldName));
    for (const line of jsDocLines(source, escapeName(oldName), isParameter)) {
      add(file, line);
    }
  }
  for (const use of globalUses(db, oldName, context.exports.definitionFiles)) {
    add(use.file_path, use.line_start);
  }
  for (const file of context.brokenFiles) {
    for (const line of nameLines(reader.textOf(file) ?? "", name)) {
      if (!editedLines.has(`${file}:${line}`)) add(file, line);
    }
  }
  return [...places.values()].sort(
    (a, b) =>
      (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0) ||
      a.line_start - b.line_start,
  );
}
