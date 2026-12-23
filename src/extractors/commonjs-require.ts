/**
 * CommonJS `require()` sites. Static string-literal calls become `imports`
 * rows so `.cjs` / CommonJS files get the same `dependencies` edges as ESM.
 *
 * `const name = require("…")` and `import name = require("…")` take the whole
 * module: their row lists `* as name`, like a namespace import. Of
 * `const { a, b: c } = require("…")` it lists the local names, `a` and `c`.
 *
 * Only `require("<string>")` with exactly one literal argument is extracted.
 * `require(expr)`, `require(\`./${name}\`)`, and multi-argument calls are
 * skipped — the target is not statically knowable. A locally shadowed
 * `require` is treated as the CJS loader (no shadow tracking); this matches
 * the `calls` extractor and is a documented limitation.
 */

import type { VisitorObject } from "oxc-parser";

import type { ImportRow } from "../db";
import { offsetToLine } from "./offsets";
import { walkPattern } from "./params";
import type { TierExtractor } from "./types";

type CallNode = Parameters<NonNullable<VisitorObject["CallExpression"]>>[0];
type DeclaratorNode = Parameters<
  NonNullable<VisitorObject["VariableDeclarator"]>
>[0];
type ImportEqualsNode = Parameters<
  NonNullable<VisitorObject["TSImportEqualsDeclaration"]>
>[0];

export const commonjsRequireExtractor: TierExtractor = {
  tierId: "commonjs-require",
  register(visitor, ctx) {
    const { imports, relPath, lineMap } = ctx;
    /** Specifiers per `require` call. */
    const boundNames = new WeakMap<object, string[]>();
    const add = (
      source: string,
      specifiers: string[],
      start: number,
      typeOnly = false,
    ) => {
      const row: ImportRow = {
        file_path: relPath,
        source,
        kind: "require",
        resolved_path: null,
        specifiers: JSON.stringify(specifiers),
        is_type_only: typeOnly ? 1 : 0,
        line_number: offsetToLine(lineMap, start),
      };
      imports.push(row);
    };
    Object.assign(visitor, {
      VariableDeclarator(node: DeclaratorNode) {
        if (!node.init) return;
        if (node.id.type === "Identifier") {
          boundNames.set(node.init, [`* as ${node.id.name}`]);
          return;
        }
        let from = node.init;
        while (from.type === "MemberExpression") from = from.object;
        const names = [...walkPattern(node.id)].map(({ id }) => id.name);
        boundNames.set(from, names);
      },
      TSImportEqualsDeclaration(node: ImportEqualsNode) {
        const reference = node.moduleReference;
        if (reference.type !== "TSExternalModuleReference") return;
        add(
          reference.expression.value,
          [`* as ${node.id.name}`],
          node.start,
          node.importKind === "type",
        );
      },
      CallExpression(node: CallNode) {
        if (
          node.callee?.type !== "Identifier" ||
          node.callee.name !== "require"
        ) {
          return;
        }
        const args = node.arguments;
        if (!Array.isArray(args) || args.length !== 1) return;
        const arg = args[0];
        if (arg?.type !== "Literal" || typeof arg.value !== "string") return;
        add(arg.value, boundNames.get(node) ?? [], node.start);
      },
    });
  },
};
