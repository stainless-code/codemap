/**
 * Compares what codemap knows about uses in components with what the official
 * plugin of the framework tells TypeScript's own server.
 *
 *   bun rust/crates/codemap_js/judge/judge.ts <project> <index.db> <plugin> <folder>...
 *
 * `plugin` is a folder, such as `node_modules/@vue/typescript-plugin`. The project
 * needs its packages, with `typescript` among them. It is only read.
 *
 * - names: up to 300 that scripts export, and where components use them
 * - components: every third one, and which files import it
 * - props: all that a component declares in its own file, and which tags set them
 */
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";

import type * as TypeScript from "typescript";

type Kind = "name" | "component" | "prop";
interface Question {
  kind: Kind;
  file: string;
  name: string;
  line: number;
  column: number;
}

const MOST_NAMES = 300;
const COMPONENT = /\.(?:vue|svelte)$/;
const SCRIPT = /(?<!\.d|\.spec|\.test)\.[jt]s$/;

const [project, index, plugin, ...folders] = process.argv.slice(2);
if (!project || !index || !plugin || folders.length === 0) {
  throw new Error(
    "usage: bun judge.ts <project> <index.db> <plugin> <folder>...",
  );
}
const root = realpathSync(project);
const typescript = dirname(
  createRequire(join(root, "package.json")).resolve("typescript/package.json"),
);
const ts: typeof TypeScript = createRequire(import.meta.url)(typescript);

const parse = (file: string, text: string) =>
  ts.createSourceFile(`${file}.ts`, text, ts.ScriptTarget.Latest, true);

function questionAt(kind: Kind, file: string, node: TypeScript.Identifier) {
  const at = node.getStart();
  const { line, character } = node
    .getSourceFile()
    .getLineAndCharacterOfPosition(at);
  return { kind, file, name: node.text, line: line + 1, column: character };
}

function exportedNames(file: string): Question[] {
  const names: TypeScript.Node[] = [];
  for (const node of parse(file, readFileSync(join(root, file), "utf8"))
    .statements) {
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : [];
    if (!modifiers?.some((one) => one.kind === ts.SyntaxKind.ExportKeyword)) {
      continue;
    }
    if (ts.isVariableStatement(node)) {
      names.push(...node.declarationList.declarations.map((one) => one.name));
    } else if ("name" in node && node.name) {
      names.push(node.name as TypeScript.Node);
    }
  }
  return names
    .filter(ts.isIdentifier)
    .map((name) => questionAt("name", file, name));
}

/** From `defineProps<{ … }>()`, `defineProps<Props>()` and `defineProps({ … })`. */
function declaredProps(file: string): Question[] {
  const text = readFileSync(join(root, file), "utf8");
  // Everything else becomes spaces, so each place stays where it is.
  let code = "";
  for (const part of text.matchAll(/(<script[^>]*>)([\s\S]*?)<\/script>/g)) {
    const start = part.index + part[1]!.length;
    code += text.slice(code.length, start).replaceAll(/[^\n]/g, " ") + part[2]!;
  }
  const source = parse(file, code);
  const membersOf = (type?: TypeScript.TypeNode) => {
    if (type && ts.isTypeLiteralNode(type)) return type.members;
    const named = source.statements.find(
      (one) =>
        (ts.isInterfaceDeclaration(one) || ts.isTypeAliasDeclaration(one)) &&
        one.name.text === type?.getText(),
    );
    if (named && ts.isInterfaceDeclaration(named)) return named.members;
    const literal =
      named && ts.isTypeAliasDeclaration(named) ? named.type : undefined;
    return literal && ts.isTypeLiteralNode(literal) ? literal.members : [];
  };
  const found: Question[] = [];
  const visit = (node: TypeScript.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText() === "defineProps"
    ) {
      const [first] = node.arguments;
      const isObject = first && ts.isObjectLiteralExpression(first);
      const all = [
        ...membersOf(node.typeArguments?.[0]),
        ...(isObject ? first.properties : []),
      ];
      for (const { name } of all) {
        if (name && ts.isIdentifier(name)) {
          found.push(questionAt("prop", file, name));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function questions(): Question[] {
  const files = spawnSync("git", ["ls-files", "-z", ...folders], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  }).stdout.split("\0");
  const names = files
    .filter((file) => SCRIPT.test(file))
    .flatMap(exportedNames);
  const step = Math.max(1, names.length / MOST_NAMES);
  const components = files.filter((file) => COMPONENT.test(file));
  return [
    ...names.filter(
      (_, at) => Math.floor(at / step) !== Math.floor((at - 1) / step),
    ),
    ...components
      .filter((_, at) => at % 3 === 0)
      .map((file) => ({
        kind: "component" as const,
        file,
        name: basename(file),
        line: 1,
        column: 0,
      })),
    ...components.flatMap(declaredProps),
  ];
}

const server = spawn(
  "node",
  [
    "--max-old-space-size=6000",
    join(typescript, "lib/tsserver.js"),
    "--disableAutomaticTypingAcquisition",
    "--suppressDiagnosticEvents",
    "--globalPlugins",
    relative("node_modules", plugin.slice(plugin.lastIndexOf("node_modules/"))),
    "--pluginProbeLocations",
    resolve(plugin.slice(0, plugin.lastIndexOf("node_modules/")) || "."),
  ],
  { stdio: ["pipe", "pipe", "inherit"], cwd: root },
);

interface Answer {
  type: string;
  request_seq: number;
  success: boolean;
  message?: string;
  body?: { refs: { file: string; start: { line: number; offset: number } }[] };
}
const waiting = new Map<number, (answer: Answer) => void>();
let received = Buffer.alloc(0);
server.stdout.on("data", (chunk: Buffer) => {
  received = Buffer.concat([received, chunk]);
  for (;;) {
    const head = received.indexOf("\r\n\r\n");
    if (head === -1) return;
    const [length] = /\d+/.exec(received.toString("latin1", 0, head))!;
    const end = head + 4 + Number(length);
    if (received.length < end) return;
    const message: Answer = JSON.parse(
      received.toString("utf8", head + 4, end),
    );
    received = received.subarray(end);
    if (message.type !== "response") continue;
    waiting.get(message.request_seq)?.(message);
    waiting.delete(message.request_seq);
  }
});
let sent = 0;
function tell(command: string, args: object): number {
  sent += 1;
  const request = { seq: sent, type: "request", command, arguments: args };
  server.stdin.write(`${JSON.stringify(request)}\n`);
  return sent;
}
const ask = (command: string, args: object) =>
  new Promise<Answer>((done) => waiting.set(tell(command, args), done));

const opened = new Set<string>();
/** Places as `file:line:column`, files for a component, and lines for a prop. */
async function usesByJudge(question: Question): Promise<Set<string>> {
  const file = join(root, question.file);
  if (!opened.has(file)) {
    opened.add(file);
    tell("open", { file, projectRootPath: root });
  }
  const { kind, line, column } = question;
  const answer =
    kind === "component"
      ? await ask("fileReferences", { file })
      : await ask("references", { file, line, offset: column + 1 });
  if (!answer.success) throw new Error(`${question.file}: ${answer.message}`);
  const uses = answer.body!.refs.flatMap((ref) => {
    const path = relative(root, ref.file);
    // Files that a tool wrote, and packages.
    if (/(?:^|\/)(?:node_modules|\.nuxt|\.svelte-kit|\.\.)\//.test(path)) {
      return [];
    }
    if (kind === "component") return [path];
    if (!COMPONENT.test(path)) return [];
    if (kind === "name") {
      return [`${path}:${ref.start.line}:${ref.start.offset - 1}`];
    }
    return path === question.file ? [] : [`${path}:${ref.start.line}`];
  });
  return new Set(uses);
}

const db = new Database(index, { readonly: true });
const BOUND = `
  FROM bindings b JOIN "references" r ON r.id = b.reference_id
  JOIN file_numbers n ON n.id = r.file JOIN symbols s ON s.id = b.resolved_symbol_id`;
const NAME = db.query<{ use: string }, [string, string, number]>(`
  SELECT DISTINCT n.path || ':' || r.line_start || ':' || r.column_start AS use ${BOUND}
  WHERE s.file_path = ? AND s.name = ? AND s.name_line = ? AND s.scope_local_id = 0`);
const IMPORTERS = db.query<{ use: string }, [string]>(
  "SELECT from_path AS use FROM dependencies WHERE to_path = ?",
);
const PROP = db.query<{ use: string }, [string, string]>(`
  SELECT DISTINCT n.path || ':' || a.line AS use ${BOUND}
  JOIN jsx_elements e ON e.file_path = n.path
    AND e.line_start = r.line_start AND e.column_start = r.column_start
  JOIN jsx_attributes a ON a.element_id = e.id
  WHERE s.file_path = ? AND s.kind = 'component' AND r.kind = 'jsx' AND a.name = ?
    AND n.path <> s.file_path`);

function usesByCodemap({ kind, file, name, line }: Question): Set<string> {
  const rows =
    kind === "name"
      ? NAME.all(file, name, line)
      : kind === "component"
        ? IMPORTERS.all(file)
        : PROP.all(file, name);
  const uses = rows.map((row) => row.use);
  return new Set(
    kind === "name"
      ? uses.filter((use) => COMPONENT.test(use.split(":")[0]!))
      : uses,
  );
}

const results = new Map<
  Kind,
  { asked: number; both: number; judge: string[]; codemap: string[] }
>();
await ask("configure", { preferences: {} });
for (const question of questions()) {
  const { kind, file, name } = question;
  const result = results.get(kind) ?? {
    asked: 0,
    both: 0,
    judge: [],
    codemap: [],
  };
  results.set(kind, result);
  const [judge, codemap] = [
    await usesByJudge(question),
    usesByCodemap(question),
  ];
  result.asked += 1;
  result.both += judge.intersection(codemap).size;
  for (const [who, uses] of [
    ["judge", judge.difference(codemap)],
    ["codemap", codemap.difference(judge)],
  ] as const) {
    result[who].push(...[...uses].map((use) => `${name} of ${file} in ${use}`));
  }
}
server.kill();

for (const [kind, { asked, both, judge, codemap }] of results) {
  console.log(
    `${asked} questions about a ${kind}: ${both} uses in both, ${judge.length} only the judge has, ${codemap.length} only codemap has`,
  );
  for (const [who, uses] of [
    ["judge", judge],
    ["codemap", codemap],
  ] as const) {
    for (const use of uses) console.log(`  ${who}: ${use}`);
  }
}
