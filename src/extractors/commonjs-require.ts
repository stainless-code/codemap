/**
 * CommonJS `require()` sites. Static string-literal calls become `imports`
 * rows so `.cjs` / CommonJS files get the same `dependencies` edges as ESM.
 *
 * Only `require("<string>")` with exactly one literal argument is extracted.
 * `require(expr)`, `require(\`./${name}\`)`, and multi-argument calls are
 * skipped — the target is not statically knowable. A locally shadowed
 * `require` is treated as the CJS loader (no shadow tracking); this matches
 * the `calls` extractor and is a documented limitation.
 */

import type { ResolvableImport } from "../resolver";
import { offsetToLine } from "./offsets";
import type { TierExtractor } from "./types";

export const commonjsRequireExtractor: TierExtractor = {
  tierId: "commonjs-require",
  register(visitor, ctx) {
    const { imports, relPath, lineMap } = ctx;
    Object.assign(visitor, {
      CallExpression(node: any) {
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
        const row: ResolvableImport = {
          file_path: relPath,
          source: arg.value,
          kind: "require",
          resolved_path: null,
          specifiers: "[]",
          is_type_only: 0,
          line_number: offsetToLine(lineMap, node.start),
        };
        imports.push(row);
      },
    });
  },
};
