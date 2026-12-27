import type { Argument, Expression, Node } from "oxc-parser";

export const FILE_FOLDER = "\u0001";
export const WORKING_FOLDER = "\u0002";
export const VARIABLE = "\u0003";

const LONGEST_TEXT = 400;
const JOIN = /^(?:(?:path|nodePath|posix|win32)\.)*(?:join|resolve|normalize)$/;
const DIRNAME = /^(?:(?:path|nodePath|posix|win32)\.)*dirname$/;
const SAME_PATH = /^(?:url\.)?(?:fileURLToPath|pathToFileURL)$|^String$/;

const THIS_FILE = `${FILE_FOLDER}/_`;
const KNOWN_NAMES: ReadonlyMap<string, string> = new Map([
  ["__dirname", FILE_FOLDER],
  ["import.meta.dirname", FILE_FOLDER],
  ["import.meta.dir", FILE_FOLDER],
  ["__filename", THIS_FILE],
  ["import.meta.filename", THIS_FILE],
  ["import.meta.path", THIS_FILE],
  ["import.meta.url", THIS_FILE],
]);

export type Constants = ReadonlyMap<string, Expression | null>;
export type PathText = ReturnType<typeof createPathText>;

export const isJoin = (name: string): boolean => JOIN.test(name);

export const withFolder = (folder: string, path: string): string =>
  [FILE_FOLDER, WORKING_FOLDER, "/"].includes(path.charAt(0))
    ? path
    : `${folder}/${path}`;

export function nameOf(node: Node): string {
  switch (node.type) {
    case "Identifier": {
      return node.name;
    }
    case "ImportExpression": {
      return "import";
    }
    case "MetaProperty": {
      return `${node.meta.name}.${node.property.name}`;
    }
    case "MemberExpression": {
      return node.computed || node.property.type !== "Identifier"
        ? "?"
        : `${nameOf(node.object)}.${node.property.name}`;
    }
    default: {
      return "?";
    }
  }
}

export function createPathText(constants: Constants) {
  function valueOf(node: Node | undefined, depth = 0): Node | undefined {
    if (node === undefined || depth > 8) return undefined;
    switch (node.type) {
      case "Identifier": {
        return valueOf(constants.get(node.name) ?? undefined, depth + 1);
      }
      case "MemberExpression": {
        if (node.computed || node.property.type !== "Identifier") return node;
        const object = valueOf(node.object, depth + 1);
        const value = option(object, node.property.name);
        return value === undefined ? node : valueOf(value, depth + 1);
      }
      case "AwaitExpression": {
        return valueOf(node.argument, depth + 1);
      }
      case "ParenthesizedExpression":
      case "ChainExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression": {
        return valueOf(node.expression, depth + 1);
      }
      default: {
        return node;
      }
    }
  }

  function text(from: Node | undefined, depth = 0): string | undefined {
    if (from === undefined || depth > 12) return undefined;
    const known = KNOWN_NAMES.get(nameOf(from));
    if (known !== undefined) return known;
    const node = valueOf(from);
    if (node === undefined) return undefined;
    const found = textOf(node, (part) => text(part, depth + 1));
    return found !== undefined && found.length > LONGEST_TEXT
      ? undefined
      : found;
  }

  function texts(from: Node | undefined): string[] {
    const node = valueOf(from);
    if (node?.type === "ArrayExpression") {
      return node.elements.flatMap((one) => texts(one ?? undefined));
    }
    if (node?.type === "ObjectExpression") {
      return node.properties.flatMap((one) =>
        one.type === "Property" ? texts(one.value) : [],
      );
    }
    const found = text(from);
    return found === undefined ? [] : [found];
  }

  function option(from: Node | undefined, name: string): Node | undefined {
    const node = valueOf(from);
    if (node?.type !== "ObjectExpression") return undefined;
    for (const one of node.properties) {
      if (one.type === "Property" && nameOf(one.key) === name) return one.value;
    }
    return undefined;
  }

  return { text, texts, option, valueOf };
}

type ReadPart = (part: Node | undefined) => string | undefined;

function textOf(node: Node, read: ReadPart): string | undefined {
  switch (node.type) {
    case "Literal": {
      return typeof node.value === "string" ? node.value : undefined;
    }
    case "TemplateLiteral": {
      return node.quasis
        .map(({ value }, i) => {
          const part = node.expressions[i];
          const after = part === undefined ? "" : (read(part) ?? VARIABLE);
          return (value.cooked ?? "") + after;
        })
        .join("");
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return undefined;
      const [left, right] = [read(node.left), read(node.right)];
      if (left === undefined && right === undefined) return undefined;
      return (left ?? VARIABLE) + (right ?? VARIABLE);
    }
    case "MemberExpression": {
      return /\.(?:href|pathname)$/.test(nameOf(node))
        ? read(node.object)
        : undefined;
    }
    case "NewExpression": {
      const name = nameOf(node.callee);
      if (name === "URL") return urlText(node.arguments, read);
      return /^(?:Bun\.)?Glob$/.test(name)
        ? read(node.arguments[0])
        : undefined;
    }
    case "CallExpression": {
      return callText(nameOf(node.callee), node.arguments, read);
    }
    default: {
      return undefined;
    }
  }
}

function urlText(
  [path, base]: readonly Argument[],
  read: ReadPart,
): string | undefined {
  const [end, start] = [read(path), read(base)];
  if (end === undefined || start === undefined) return undefined;
  return withFolder(folderOf(start), end);
}

function callText(
  name: string,
  args: readonly Argument[],
  read: ReadPart,
): string | undefined {
  if (name === "process.cwd" || name === "cwd") return WORKING_FOLDER;
  if (SAME_PATH.test(name)) return read(args[0]);
  if (DIRNAME.test(name)) {
    const path = read(args[0]);
    return path === undefined ? undefined : folderOf(path);
  }
  if (!isJoin(name)) return undefined;
  const parts = args.map((part) => read(part));
  if (parts.every((part) => part === undefined)) return undefined;
  return parts
    .map((part) => part ?? VARIABLE)
    .filter((part) => part !== "")
    .reduce((path, part) => withFolder(path, part));
}

const folderOf = (path: string): string => path.replace(/\/[^/]*$/, "");
