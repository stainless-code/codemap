import { posix } from "node:path";

import { indexedFileLookup, insertNitroFolders } from "../db";
import type { CodemapDatabase, NitroFolder } from "../db";
import { exportedBy, literalValue, nodesOf, statementsOf } from "./config-text";
import { readIndexedText } from "./declared-packages";
import { childNodes, isAstNode } from "./rename-source";
import type { AstNode } from "./rename-source";

const CONFIG = /(?:^|\/)(nitro|vite)\.config\.[cm]?[jt]s$/;

type Constants = ReadonlyMap<unknown, unknown>;

export function persistNitroFolders(
  db: CodemapDatabase,
  root: string,
  clearedPaths: readonly string[],
): void {
  const { has } = indexedFileLookup(db);
  const configs = clearedPaths.filter((path) => CONFIG.test(path) && has(path));
  if (configs.length === 0) return;
  db.transaction(() => {
    for (const path of configs) {
      const text = readIndexedText(root, path);
      if (text === undefined) continue;
      const app = folderIn(posix.dirname(path));
      insertNitroFolders(db, path, app, nitroFoldersIn(path, text, app));
    }
  })();
}

const folderIn = (...parts: string[]): string =>
  posix.join(...parts, "/").replace(/^\.\//, "");

/** External: https://nitro.build/docs/configuration and https://nitro.build/docs/vite#configuring-nitro-with-vite */
function nitroFoldersIn(
  path: string,
  text: string,
  app: string,
): NitroFolder[] {
  const statements = statementsOf(path, text);
  const nodes = withAllBelow(statements);
  const constants = constantsDeclaredOnce(nodes);
  const isNitroConfig = CONFIG.exec(path)?.[1] === "nitro";
  const options = isNitroConfig
    ? statements.map(exportedBy)
    : nodes.map(optionsInVite);
  const usual: NitroFolder[] =
    isNitroConfig || nodes.some(isNitroCall)
      ? [{ origin: "server", folder: folderIn(app, "server") }]
      : [];
  if (isNitroConfig) usual.push({ origin: "root", folder: app });
  const named = options.flatMap((option) => {
    const object = objectBehind(option, constants);
    return object ? foldersOf(object, app) : [];
  });
  return [...usual, ...named];
}

function withAllBelow(statements: readonly AstNode[]): AstNode[] {
  const nodes = [...statements];
  for (const node of nodes) nodes.push(...childNodes(node));
  return nodes;
}

function constantsDeclaredOnce(nodes: readonly AstNode[]): Constants {
  const constants = new Map<unknown, unknown>();
  for (const { type, kind, declarations } of nodes) {
    if (type !== "VariableDeclaration" || kind !== "const") continue;
    for (const { id, init } of nodesOf(declarations)) {
      if (!isAstNode(id) || id.type !== "Identifier") continue;
      constants.set(id.name, constants.has(id.name) ? undefined : init);
    }
  }
  return constants;
}

const isNitro = (name: unknown): boolean =>
  isAstNode(name) && name.name === "nitro";

const isNitroCall = ({ type, callee }: AstNode): boolean =>
  type === "CallExpression" && isNitro(callee);

function optionsInVite(node: AstNode): unknown {
  if (isNitroCall(node)) return nodesOf(node.arguments)[0];
  return node.type === "Property" && isNitro(node.key) ? node.value : undefined;
}

function objectBehind(
  value: unknown,
  constants: Constants,
): AstNode | undefined {
  const seen = new Set<unknown>();
  let node = value;
  while (isAstNode(node) && !seen.has(node)) {
    seen.add(node);
    switch (node.type) {
      case "ObjectExpression": {
        return node;
      }
      case "Identifier": {
        node = constants.get(node.name);
        break;
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression": {
        node = node.expression;
        break;
      }
      case "CallExpression": {
        const { callee } = node;
        const isDefine =
          isAstNode(callee) &&
          (callee.name === "defineConfig" ||
            callee.name === "defineNitroConfig");
        node = isDefine ? nodesOf(node.arguments)[0] : undefined;
        break;
      }
      default: {
        return undefined;
      }
    }
  }
  return undefined;
}

function foldersOf(options: AstNode, app: string): NitroFolder[] {
  const values = new Map(
    nodesOf(options.properties).map(({ key, value }) => [
      isAstNode(key) ? (key.name ?? key.value) : undefined,
      literalValue(value),
    ]),
  );
  const named = (["serverDir", "srcDir"] as const).flatMap((origin) => {
    const dir = values.get(origin);
    return typeof dir === "string"
      ? [{ origin, folder: folderIn(app, dir) }]
      : [];
  });
  const base = named.find(({ origin }) => origin === "srcDir")?.folder ?? app;
  const scanDirs = values.get("scanDirs");
  return [
    ...named,
    ...(Array.isArray(scanDirs) ? scanDirs : [])
      .filter((dir) => typeof dir === "string")
      .map((dir) => ({
        origin: "scanDirs" as const,
        folder: folderIn(base, dir),
      })),
  ];
}
