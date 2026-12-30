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
      insertNitroFolders(db, path, nitroFoldersIn(path, text));
    }
  })();
}

/** External: https://nitro.build/docs/configuration and https://nitro.build/docs/vite#configuring-nitro-with-vite */
function nitroFoldersIn(path: string, text: string): NitroFolder[] {
  const statements = statementsOf(path, text);
  const nodes = withAllBelow(statements);
  const constants = constantsDeclaredOnce(nodes);
  const options =
    CONFIG.exec(path)?.[1] === "nitro"
      ? statements.map(exportedBy)
      : nodes.map(optionsInVite);
  return options.flatMap((option) => {
    const object = objectBehind(option, constants);
    return object ? foldersOf(object, posix.dirname(path)) : [];
  });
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

function optionsInVite(node: AstNode): unknown {
  const isNitro = (name: unknown) => isAstNode(name) && name.name === "nitro";
  if (node.type === "CallExpression" && isNitro(node.callee)) {
    return nodesOf(node.arguments)[0];
  }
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

function foldersOf(options: AstNode, configFolder: string): NitroFolder[] {
  const values = new Map(
    nodesOf(options.properties).map(({ key, value }) => [
      isAstNode(key) ? (key.name ?? key.value) : undefined,
      literalValue(value),
    ]),
  );
  const srcDir = values.get("srcDir");
  const serverDir = values.get("serverDir");
  const scanDirs = values.get("scanDirs");
  const folder = (setting: NitroFolder["setting"], ...parts: string[]) => ({
    setting,
    folder: posix.join(configFolder, ...parts, "/").replace(/^\.\//, ""),
  });
  return [
    ...(typeof srcDir === "string" ? [folder("srcDir", srcDir)] : []),
    ...(typeof serverDir === "string" ? [folder("serverDir", serverDir)] : []),
    ...(Array.isArray(scanDirs) ? scanDirs : [])
      .filter((dir) => typeof dir === "string")
      .map((dir) =>
        folder("scanDirs", typeof srcDir === "string" ? srcDir : "", dir),
      ),
  ];
}
