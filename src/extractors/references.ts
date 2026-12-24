/**
 * References extractor per [R.11] + [R.13]. Parent-aware handlers pre-mark
 * write targets in `writePositions` (dual-emit) / `suppressedReads`
 * (read-skip); the Identifier handler emits accordingly. Worked examples
 * in `templates/recipes/find-references.md`.
 */

import type {
  AssignmentTarget,
  AssignmentTargetMaybeDefault,
  AssignmentTargetRest,
  BindingPattern,
  BindingRestElement,
  Expression,
  VisitorObject,
  TSGlobalDeclaration,
  TSModuleDeclaration,
  TSTypeName,
} from "oxc-parser";

import { offsetToLine } from "./offsets";
import type { TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

/**
 * Structural view of a type name: the identifier, qualified-name and
 * `import()`-type nodes all reach their root through `left` / `qualifier`.
 */
interface TypeNameLike {
  type: string;
  name?: string;
  start: number;
  end: number;
  left?: TypeNameLike | null;
  qualifier?: TypeNameLike | null;
}

export const referencesExtractor: TierExtractor = {
  tierId: "references",
  register(visitor, ctx) {
    const { references, relPath, lineMap, scopes } = ctx;
    const writePositions = new Set<number>();
    const suppressedReads = new Set<number>();
    const lookupSpaces = new Map<number, "type" | "value">();

    // Root identifier of a type name: `A.B` reaches `A`, `import("m").A`
    // reaches `A`, and both nest.
    function leftmostIdentifier(
      name: TypeNameLike | null | undefined,
    ): { name: string; start: number; end: number } | null {
      let node = name;
      while (node) {
        if (node.type === "Identifier") {
          return node.name === undefined
            ? null
            : { name: node.name, start: node.start, end: node.end };
        }
        if (node.type === "TSQualifiedName") {
          node = node.left;
          continue;
        }
        if (node.type === "TSImportType") {
          node = node.qualifier;
          continue;
        }
        return null;
      }
      return null;
    }

    // Oxc represents the entity name of extends/implements as an expression.
    function markTypeHeritage(expression: Expression) {
      let root = expression;
      while (root.type === "MemberExpression" && !root.computed) {
        root = root.object;
      }
      if (root.type === "Identifier") lookupSpaces.set(root.start, "type");
    }
    // `suppressRead` only on simple `=` — compound `+=` etc. read first.
    function markPatternWrites(
      node:
        | AssignmentTarget
        | AssignmentTargetMaybeDefault
        | AssignmentTargetRest
        | BindingPattern
        | BindingRestElement
        | null
        | undefined,
      suppressRead: boolean,
    ): void {
      if (!node) return;
      if (node.type === "Identifier") {
        writePositions.add(node.start);
        if (suppressRead) suppressedReads.add(node.start);
        return;
      }
      if (node.type === "ObjectPattern") {
        for (const prop of node.properties ?? []) {
          if (prop.type === "RestElement") {
            markPatternWrites(prop.argument, suppressRead);
          } else {
            markPatternWrites(prop.value, suppressRead);
          }
        }
        return;
      }
      if (node.type === "ArrayPattern") {
        for (const el of node.elements ?? [])
          markPatternWrites(el, suppressRead);
        return;
      }
      if (node.type === "AssignmentPattern") {
        markPatternWrites(node.left, suppressRead);
        return;
      }
      if (node.type === "RestElement") {
        markPatternWrites(node.argument, suppressRead);
      }
    }
    // JSX identifiers that are NOT bindings: lowercase native HTML tag
    // names (`div`, `span`) + attribute names (`className`, `onClick`) +
    // JSXMemberExpression .property (`<Foo.Bar />` Bar is a member).
    const suppressedJsx = new Set<number>();
    // Dedup: shorthand `import {foo}` / `export {foo}` / `{foo}` property
    // share the same Identifier between imported/local, exported/local,
    // or key/value edges — oxc visits both, hitting the node twice.
    const emittedRead = new Set<number>();
    const emittedWrite = new Set<number>();

    function pushRef(
      name: string,
      start: number,
      end: number,
      kind: "value" | "type" | "jsx" | "member",
      isWrite: number,
    ) {
      const seen = isWrite ? emittedWrite : emittedRead;
      if (seen.has(start)) return;
      seen.add(start);
      const lineStart = offsetToLine(lineMap, start);
      const lineStartOffset = lineMap[lineStart - 1] ?? 0;
      references.push({
        file_path: relPath,
        name,
        line_start: lineStart,
        column_start: start - lineStartOffset,
        column_end: end - lineStartOffset,
        kind,
        scope_local_id: scopes.currentLexicalId(),
        is_write: isWrite,
      });
    }

    Object.assign(visitor, {
      // oxc walks parents before children — pre-marks land before the
      // Identifier handler fires on the same node.
      AssignmentExpression(node: VisitorNode<"AssignmentExpression">) {
        const isSimple = node.operator === "=";
        markPatternWrites(node.left, isSimple);
      },
      UpdateExpression(node: VisitorNode<"UpdateExpression">) {
        if (node.argument?.type === "Identifier") {
          writePositions.add(node.argument.start);
        }
      },
      UnaryExpression(node: VisitorNode<"UnaryExpression">) {
        if (
          node.operator === "delete" &&
          node.argument?.type === "Identifier"
        ) {
          writePositions.add(node.argument.start);
        }
      },
      VariableDeclarator(node: VisitorNode<"VariableDeclarator">) {
        if (node.id?.type === "Identifier") {
          if (node.init) {
            writePositions.add(node.id.start);
            suppressedReads.add(node.id.start);
          } else {
            suppressedReads.add(node.id.start);
          }
        } else if (node.init) {
          markPatternWrites(node.id, true);
        } else {
          markPatternWrites(node.id, false);
        }
      },
      ForOfStatement(node: VisitorNode<"ForOfStatement">) {
        if (node.left?.type === "VariableDeclaration") {
          for (const decl of node.left.declarations ?? []) {
            if (decl.init) markPatternWrites(decl.id, true);
            else if (decl.id?.type === "Identifier")
              suppressedReads.add(decl.id.start);
            else markPatternWrites(decl.id, true);
          }
        } else if (node.left?.type === "Identifier") {
          writePositions.add(node.left.start);
        }
      },
      ForInStatement(node: VisitorNode<"ForInStatement">) {
        if (node.left?.type === "VariableDeclaration") {
          for (const decl of node.left.declarations ?? []) {
            if (decl.init) markPatternWrites(decl.id, true);
            else if (decl.id?.type === "Identifier")
              suppressedReads.add(decl.id.start);
            else markPatternWrites(decl.id, true);
          }
        } else if (node.left?.type === "Identifier") {
          writePositions.add(node.left.start);
        }
      },
      AssignmentPattern(node: VisitorNode<"AssignmentPattern">) {
        if (node.left?.type === "Identifier") {
          writePositions.add(node.left.start);
        }
      },
      // Declaration `.id` lives in `symbols.name_column_start/end` — fully
      // suppress so it isn't duplicated in `references`.
      FunctionDeclaration(node: VisitorNode<"FunctionDeclaration">) {
        if (node.id?.type === "Identifier") suppressedReads.add(node.id.start);
      },
      ClassDeclaration(node: VisitorNode<"ClassDeclaration">) {
        if (node.id?.type === "Identifier") suppressedReads.add(node.id.start);
      },
      TSInterfaceDeclaration(node: VisitorNode<"TSInterfaceDeclaration">) {
        if (node.id?.type === "Identifier") suppressedReads.add(node.id.start);
      },
      TSTypeAliasDeclaration(node: VisitorNode<"TSTypeAliasDeclaration">) {
        if (node.id?.type === "Identifier") suppressedReads.add(node.id.start);
      },
      TSEnumDeclaration(node: VisitorNode<"TSEnumDeclaration">) {
        if (node.id?.type === "Identifier") suppressedReads.add(node.id.start);
      },
      TSModuleDeclaration(node: TSModuleDeclaration | TSGlobalDeclaration) {
        let id: TSModuleDeclaration["id"] | TSTypeName = node.id;
        while (id.type === "TSQualifiedName") {
          suppressedReads.add(id.right.start);
          id = id.left;
        }
        if (id.type === "Identifier") suppressedReads.add(id.start);
      },
      TSDeclareFunction(node: VisitorNode<"TSDeclareFunction">) {
        if (ctx.claimedScopeNodes.has(node) && node.id) {
          suppressedReads.add(node.id.start);
        }
      },

      Identifier(node: VisitorNode<"Identifier">) {
        const name = node.name;
        if (typeof name !== "string" || name.length === 0) return;
        const start = node.start;
        const end = node.end;
        const isWriteFlag = writePositions.has(start);
        const suppressRead = suppressedReads.has(start);
        if (!suppressRead) {
          pushRef(name, start, end, lookupSpaces.get(start) ?? "value", 0);
        }
        if (isWriteFlag) {
          pushRef(name, start, end, "value", 1);
        }
      },
      JSXIdentifier(node: VisitorNode<"JSXIdentifier">) {
        if (suppressedJsx.has(node.start)) return;
        const name = node.name;
        if (typeof name !== "string" || name.length === 0) return;
        pushRef(name, node.start, node.end, "jsx", 0);
      },
      // Pre-mark JSX positions that AREN'T bindings.
      JSXOpeningElement(node: VisitorNode<"JSXOpeningElement">) {
        const nameNode = node.name;
        // Lowercase tag = native HTML element, not a binding.
        if (
          nameNode?.type === "JSXIdentifier" &&
          typeof nameNode.name === "string" &&
          /^[a-z]/.test(nameNode.name)
        ) {
          suppressedJsx.add(nameNode.start);
        }
        // Attribute names are prop names (like object-literal keys).
        for (const attr of node.attributes ?? []) {
          if (attr.type !== "JSXAttribute") continue;
          const n = attr.name;
          if (n?.type === "JSXIdentifier") {
            suppressedJsx.add(n.start);
          } else if (n?.type === "JSXNamespacedName") {
            if (n.namespace) suppressedJsx.add(n.namespace.start);
            if (n.name) suppressedJsx.add(n.name.start);
          }
        }
      },
      JSXClosingElement(node: VisitorNode<"JSXClosingElement">) {
        if (
          node.name?.type === "JSXIdentifier" &&
          typeof node.name.name === "string" &&
          /^[a-z]/.test(node.name.name)
        ) {
          suppressedJsx.add(node.name.start);
        }
      },
      JSXMemberExpression(node: VisitorNode<"JSXMemberExpression">) {
        // `<Foo.Bar />` — Bar is a member access, not a binding.
        if (node.property?.type === "JSXIdentifier") {
          suppressedJsx.add(node.property.start);
        }
      },
      TSInterfaceHeritage(node: VisitorNode<"TSInterfaceHeritage">) {
        markTypeHeritage(node.expression);
      },
      TSClassImplements(node: VisitorNode<"TSClassImplements">) {
        markTypeHeritage(node.expression);
      },
      TSTypeQuery(node: VisitorNode<"TSTypeQuery">) {
        // `typeof X` / `typeof A.B` is a value operand whoever it names, and
        // `typeof import("m").X` names a value too — including the root of a
        // qualified import type, `typeof import("m").X.Y` (#383).
        const root = leftmostIdentifier(
          node.exprName as unknown as TypeNameLike,
        );
        if (root) lookupSpaces.set(root.start, "value");
      },
      TSImportType(node: VisitorNode<"TSImportType">) {
        // `import("m").X` names a member of the imported module, not a local
        // declaration, so it is a member row: a type-space row here would be a
        // false reference and a false rename hit for a local `X` (#383). Inside
        // `typeof` the enclosing handler has already claimed the root as a
        // value operand.
        const root = leftmostIdentifier(
          node.qualifier as unknown as TypeNameLike,
        );
        if (!root || lookupSpaces.get(root.start) === "value") return;
        suppressedReads.add(root.start);
        pushRef(root.name, root.start, root.end, "member", 0);
      },
      TSTypeReference(node: VisitorNode<"TSTypeReference">) {
        const tn = node.typeName;
        if (tn?.type === "Identifier" && typeof tn.name === "string") {
          // `as const` / `<const T>` — TS keyword in type position, not
          // a real type name.
          if (tn.name === "const") return;
          pushRef(tn.name, tn.start, tn.end, "type", 0);
        }
        // TSQualifiedName (`React.ReactNode`) is handled by its own
        // pre-marker; nothing to do here for the qualified case.
      },
      // Only the root of a qualified name is a binding reference.
      // A qualified typeof operand looks up its root in value space.
      TSQualifiedName(node: VisitorNode<"TSQualifiedName">) {
        if (suppressedReads.has(node.right.start)) return;
        if (node.left?.type === "Identifier") {
          suppressedReads.add(node.left.start);
          pushRef(
            node.left.name,
            node.left.start,
            node.left.end,
            lookupSpaces.get(node.left.start) ?? "type",
            0,
          );
        }
        if (node.right?.type === "Identifier") {
          suppressedReads.add(node.right.start);
          pushRef(
            node.right.name,
            node.right.start,
            node.right.end,
            "member",
            0,
          );
        }
      },
      // Non-computed property access (`obj.foo`) — the property identifier
      // is a member name, not a binding. Suppress the default value-row
      // and emit as kind='member' so consumers can opt in.
      MemberExpression(node: VisitorNode<"MemberExpression">) {
        if (node.computed || node.property?.type !== "Identifier") return;
        const p = node.property;
        suppressedReads.add(p.start);
        pushRef(p.name, p.start, p.end, "member", 0);
      },
      // Object-literal property keys (`{ foo: 1 }`). Skip shorthand
      // (`{ foo }`) — there the key IS the binding ref. Also skip
      // computed (`{ [expr]: 1 }`) — `expr` is a real value ref.
      Property(node: VisitorNode<"Property">) {
        if (node.shorthand || node.computed) return;
        if (node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      // Class method / property name (`class { foo() {} }` / `foo = 1;`).
      MethodDefinition(node: VisitorNode<"MethodDefinition">) {
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      PropertyDefinition(node: VisitorNode<"PropertyDefinition">) {
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      // TS interface / type-literal member signatures (`{ foo: T }`).
      TSPropertySignature(node: VisitorNode<"TSPropertySignature">) {
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      TSMethodSignature(node: VisitorNode<"TSMethodSignature">) {
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
    });
  },
};
