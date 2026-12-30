import { posix } from "node:path";

import { indexedFileLookup, insertNitroFolders } from "../db";
import type { CodemapDatabase, NitroFolder } from "../db";
import { exportedBy, literalValue, nodesOf, statementsOf } from "./config-text";
import { readIndexedText } from "./declared-packages";
import { childNodes, isAstNode } from "./rename-source";
import type { AstNode } from "./rename-source";

const CONFIG = /(?:^|\/)(nitro|vite)\.config\.[cm]?[jt]s$/;

export function persistNitroFolders(
  db: CodemapDatabase,
  root: string,
  clearedPaths: readonly string[],
): void {
  const { has } = indexedFileLookup(db);
  for (const path of clearedPaths) {
    if (!CONFIG.test(path) || !has(path)) continue;
    const text = readIndexedText(root, path);
    if (text === undefined) continue;
    insertNitroFolders(db, path, nitroFoldersIn(path, text));
  }
}

/** External: https://nitro.build/docs/configuration and https://nitro.build/docs/vite#configuring-nitro-with-vite */
function nitroFoldersIn(path: string, text: string): NitroFolder[] {
  const statements = statementsOf(path, text);
  const options =
    CONFIG.exec(path)?.[1] === "nitro"
      ? statements.map((statement) => configObject(exportedBy(statement)))
      : statements.flatMap(optionsInVite);
  return options.flatMap((object) =>
    isAstNode(object) ? foldersOf(object, posix.dirname(path)) : [],
  );
}

function configObject(node: unknown): unknown {
  if (!isAstNode(node)) return undefined;
  if (node.type === "CallExpression") return nodesOf(node.arguments)[0];
  return node.type === "TSSatisfiesExpression" ? node.expression : node;
}

function optionsInVite(node: AstNode): unknown[] {
  const isNitro = (name: unknown) => isAstNode(name) && name.name === "nitro";
  const own =
    node.type === "CallExpression" && isNitro(node.callee)
      ? nodesOf(node.arguments)[0]
      : node.type === "Property" && isNitro(node.key)
        ? node.value
        : undefined;
  return [own, ...childNodes(node).flatMap(optionsInVite)];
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
