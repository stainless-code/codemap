import type {
  AssignmentTarget,
  AssignmentTargetMaybeDefault,
  AssignmentTargetRest,
  BindingPattern,
  BindingProperty,
  BindingRestElement,
  Expression,
  MemberExpression,
  ObjectExpression,
  ObjectPattern,
  PropertyKey,
  Span,
  TSType,
  TSTypeQuery,
  VisitorObject,
  TSGlobalDeclaration,
  TSModuleDeclaration,
  TSTypeName,
} from "oxc-parser";

import { keyInBrackets, quotedKey, textInBrackets } from "./member-key";
import type { MemberKey } from "./member-key";
import { identifierEnd, offsetToLine } from "./offsets";
import { testLoadIn, testLoadOf } from "./test-loaders";
import type { TierExtractor } from "./types";
import { trackUnindexedNames } from "./unindexed-names";
import { unwrapTypes } from "./unwrap-types";
import { keyName } from "./value-types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

function memberName(node: MemberExpression): MemberKey | undefined {
  if (node.computed) return keyInBrackets(node);
  return node.property.type === "Identifier" ? node.property : undefined;
}

type Named = Expression | TSTypeQuery["exprName"];

const keysOf = ({
  properties,
}: ObjectExpression | ObjectPattern): (string | undefined)[] =>
  properties.map((property) =>
    property.type === "Property"
      ? keyName(property.key, property.computed)
      : undefined,
  );

function argumentsOf(
  name: "spyOn" | "mocked",
  call: Expression,
): (Expression | undefined)[] {
  if (call.type !== "CallExpression") return [];
  const { callee } = call;
  const called = callee.type === "MemberExpression" ? callee.property : callee;
  return called.type === "Identifier" && called.name === name
    ? call.arguments.map((argument) =>
        argument.type === "SpreadElement" ? undefined : argument,
      )
    : [];
}

const isObjectKeys = (callee: Expression): boolean =>
  callee.type === "MemberExpression" &&
  callee.object.type === "Identifier" &&
  callee.object.name === "Object" &&
  memberName(callee)?.name === "keys";

function objectOfType(type: TSType | undefined): Named | undefined {
  if (type?.type === "TSTypeQuery") return type.exprName;
  return type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    type.typeName.name === "Partial"
    ? objectOfType(type.typeArguments?.params[0])
    : undefined;
}

function patternKey({ key, computed }: BindingProperty): MemberKey | undefined {
  if (!computed && key.type === "Identifier") return key;
  return key.type === "PrivateIdentifier" ? undefined : quotedKey(key);
}

export const referencesExtractor: TierExtractor = {
  tierId: "references",
  register(visitor, ctx) {
    const { references, relPath, lineMap, scopes, mocks } = ctx;
    const writePositions = new Set<number>();
    const suppressedReads = new Set<number>();
    const lookupSpaces = new Map<number, "type" | "value">();
    const shorthandStarts = new Set<number>();
    const otherModuleNames = new Set<number>();
    const qualifiers = new Set<number>();
    const moduleObjects = new Set(
      ctx.importSpecifiers
        .filter(({ kind }) => kind === "namespace")
        .map(({ local_name }) => local_name),
    );
    const takenMembers = new Map<number, string>();
    const takenPatterns = new Set<ObjectPattern>();
    const endOfMockThatLoads = new Map<string, number>();
    const unindexed = trackUnindexedNames(ctx);

    // External: oxc represents the entity name of extends/implements as an expression.
    function markTypeHeritage(expression: Expression) {
      let root = expression;
      while (root.type === "MemberExpression" && !root.computed) {
        root = root.object;
      }
      if (root.type !== "Identifier") return;
      lookupSpaces.set(root.start, "type");
      if (root !== expression) qualifiers.add(root.start);
    }
    function markTaken(
      object: Named,
      membersOf: () => readonly (string | undefined)[],
    ): void {
      if (object.type !== "Identifier") return;
      const members = membersOf();
      if (members.includes(undefined)) return;
      takenMembers.set(object.start, JSON.stringify(members));
    }
    function markNothingTaken(...objects: readonly { type: string }[]): void {
      for (const object of objects as readonly Named[]) {
        if (object.type === "Identifier" && !moduleObjects.has(object.name)) {
          takenMembers.set(object.start, "[]");
        }
      }
    }
    function markTypedLiteral({
      expression,
      typeAnnotation,
    }: VisitorNode<"TSAsExpression"> | VisitorNode<"TSSatisfiesExpression">) {
      const literal = unwrapTypes(expression);
      const object = objectOfType(typeAnnotation);
      if (object && literal.type === "ObjectExpression") {
        markTaken(object, () => keysOf(literal));
      }
    }
    function markCall(node: VisitorNode<"CallExpression">): void {
      const type = objectOfType(node.typeArguments?.params[0]);
      if (type && testLoadOf(node, mocks)) markTaken(type, () => []);
      const [object, key] = argumentsOf("spyOn", node);
      if (object && key?.type === "Literal") {
        markTaken(object, () => [String(key.value)]);
      }
    }
    function markMember(node: MemberExpression): void {
      const { type, end } = node.object;
      if (type === "MemberExpression") return;
      if (type === "Identifier" && node.property.start === end + 1) {
        if (!node.computed) return;
      }
      const [mocked] = argumentsOf("mocked", node.object);
      const object = mocked ?? unwrapTypes(node.object);
      const nextTo = object.end + (node.optional ? "?." : ".").length;
      if (!node.computed && node.property.start === nextTo) return;
      markTaken(object, () => [
        node.computed ? textInBrackets(node) : node.property.name,
      ]);
    }
    function markWrite({ start }: Span, suppressRead: boolean): void {
      writePositions.add(start);
      if (suppressRead) suppressedReads.add(start);
    }
    function markPatternWrites(
      node:
        | AssignmentTarget
        | AssignmentTargetMaybeDefault
        | AssignmentTargetRest
        | BindingPattern
        | BindingRestElement
        | Expression
        | null
        | undefined,
      suppressRead: boolean,
    ): void {
      if (!node) return;
      if (
        node.type === "ParenthesizedExpression" ||
        node.type === "ChainExpression" ||
        node.type === "TSAsExpression" ||
        node.type === "TSSatisfiesExpression" ||
        node.type === "TSNonNullExpression" ||
        node.type === "TSTypeAssertion"
      ) {
        markPatternWrites(node.expression, suppressRead);
        return;
      }
      if (node.type === "MemberExpression") {
        const key = memberName(node);
        if (key) markWrite(key, suppressRead);
        return;
      }
      if (node.type === "Identifier") {
        markWrite(node, suppressRead);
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

    function markLoopWrites({
      left,
    }: VisitorNode<"ForOfStatement"> | VisitorNode<"ForInStatement">) {
      if (left.type !== "VariableDeclaration") {
        markPatternWrites(left, true);
        return;
      }
      for (const { id } of left.declarations) markPatternWrites(id, true);
    }
    const suppressedJsx = new Set<number>();
    const emittedRead = new Set<number>();
    const emittedWrite = new Set<number>();

    function pushRef(
      name: string,
      start: number,
      end: number,
      kind: "value" | "type" | "jsx" | "member",
      isWrite: number,
      isOptionalMember = 0,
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
        scope_local_id: scopes.lookupScopeId(),
        is_write: isWrite,
        is_optional_member: isOptionalMember,
        is_shorthand: shorthandStarts.has(start) ? 1 : 0,
        unindexed_scope_local_id: otherModuleNames.has(start)
          ? scopes.lookupScopeId()
          : unindexed.scopeOf(name, kind === "type" ? "type" : "value"),
        is_qualifier: qualifiers.has(start) ? 1 : 0,
        taken_members: takenMembers.get(start),
      });
    }

    function suppressKey(node: { computed: boolean; key: PropertyKey }) {
      if (node.computed || node.key.type !== "Identifier") return;
      suppressedReads.add(node.key.start);
    }

    function suppressLabel(node: { label: { start: number } | null }) {
      if (node.label) suppressedReads.add(node.label.start);
    }

    Object.assign(visitor, unindexed.handlers, {
      AssignmentExpression(node: VisitorNode<"AssignmentExpression">) {
        const isSimple = node.operator === "=";
        markPatternWrites(node.left, isSimple);
      },
      UpdateExpression(node: VisitorNode<"UpdateExpression">) {
        markPatternWrites(node.argument, false);
      },
      UnaryExpression(node: VisitorNode<"UnaryExpression">) {
        if (node.operator === "delete") markPatternWrites(node.argument, false);
        if (node.operator === "typeof") markNothingTaken(node.argument);
      },
      BinaryExpression(node: VisitorNode<"BinaryExpression">) {
        if (node.operator === "in") markNothingTaken(node.right);
      },
      ExportSpecifier(node: VisitorNode<"ExportSpecifier">) {
        markNothingTaken(node.local);
      },
      VariableDeclarator(node: VisitorNode<"VariableDeclarator">) {
        if (node.id.type === "Identifier") {
          if (node.init) writePositions.add(node.id.start);
          suppressedReads.add(node.id.start);
        } else {
          markPatternWrites(node.id, node.init !== null);
        }
        const { id, init } = node;
        const mock = init && testLoadIn(init, mocks)?.ownMock;
        if (mock && id.type === "Identifier") {
          endOfMockThatLoads.set(id.name, mock.end);
        }
        if (id.type === "ObjectPattern" && init) {
          markTaken(init, () => keysOf(id));
          if (init.type === "Identifier" && moduleObjects.has(init.name)) {
            if (takenMembers.has(init.start)) takenPatterns.add(id);
          }
        }
      },
      CallExpression(node: VisitorNode<"CallExpression">) {
        markCall(node);
        if (isObjectKeys(node.callee)) markNothingTaken(...node.arguments);
      },
      SpreadElement({ argument }: VisitorNode<"SpreadElement">) {
        if (argument.type !== "Identifier") return;
        const { name, start } = argument;
        if (start < (endOfMockThatLoads.get(name) ?? 0)) {
          takenMembers.set(start, "[]");
        }
      },
      ...(moduleObjects.size > 0 && {
        TSAsExpression: markTypedLiteral,
        TSSatisfiesExpression: markTypedLiteral,
      }),
      ObjectPattern(node: VisitorNode<"ObjectPattern">) {
        if (takenPatterns.has(node)) return;
        for (const property of node.properties) {
          if (property.type !== "Property" || property.shorthand) continue;
          const key = patternKey(property);
          if (key) pushRef(key.name, key.start, key.end, "member", 0);
        }
      },
      ForOfStatement: markLoopWrites,
      ForInStatement(node: VisitorNode<"ForInStatement">) {
        markLoopWrites(node);
        markNothingTaken(node.right);
      },
      AssignmentPattern(node: VisitorNode<"AssignmentPattern">) {
        if (node.left?.type === "Identifier") {
          writePositions.add(node.left.start);
        }
      },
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
        unindexed.handlers.TSEnumDeclaration?.(node);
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
        unindexed.handlers.TSDeclareFunction?.(node);
        if (ctx.nodesWithPushedScope.has(node) && node.id) {
          suppressedReads.add(node.id.start);
        }
      },

      Identifier(node: VisitorNode<"Identifier">) {
        const name = node.name;
        if (typeof name !== "string" || name.length === 0) return;
        const start = node.start;
        const end = identifierEnd(node);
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
      JSXOpeningElement(node: VisitorNode<"JSXOpeningElement">) {
        const nameNode = node.name;
        if (
          nameNode?.type === "JSXIdentifier" &&
          typeof nameNode.name === "string" &&
          /^[a-z]/.test(nameNode.name)
        ) {
          suppressedJsx.add(nameNode.start);
        }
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
        if (node.property?.type === "JSXIdentifier") {
          const { name, start, end } = node.property;
          suppressedJsx.add(start);
          pushRef(name, start, end, "member", 0);
        }
      },
      TSInterfaceHeritage(node: VisitorNode<"TSInterfaceHeritage">) {
        markTypeHeritage(node.expression);
      },
      TSClassImplements(node: VisitorNode<"TSClassImplements">) {
        markTypeHeritage(node.expression);
      },
      TSTypeQuery(node: VisitorNode<"TSTypeQuery">) {
        if (node.exprName.type === "TSImportType") {
          const qualifier = node.exprName.qualifier;
          if (qualifier?.type === "Identifier") {
            lookupSpaces.set(qualifier.start, "value");
          }
          return;
        }
        let root = node.exprName;
        while (root.type === "TSQualifiedName") root = root.left;
        if (root.type === "Identifier") lookupSpaces.set(root.start, "value");
        markNothingTaken(node.exprName);
      },
      TSImportType(node: VisitorNode<"TSImportType">) {
        if (node.qualifier?.type === "Identifier") {
          if (!lookupSpaces.has(node.qualifier.start)) {
            lookupSpaces.set(node.qualifier.start, "type");
          }
        }
        let root = node.qualifier;
        while (root?.type === "TSQualifiedName") root = root.left;
        if (root) otherModuleNames.add(root.start);
      },
      TSTypeReference(node: VisitorNode<"TSTypeReference">) {
        const tn = node.typeName;
        if (tn?.type === "Identifier" && typeof tn.name === "string") {
          if (tn.name === "const") return;
          pushRef(tn.name, tn.start, tn.end, "type", 0);
        }
      },
      TSQualifiedName(node: VisitorNode<"TSQualifiedName">) {
        if (suppressedReads.has(node.right.start)) return;
        if (node.left?.type === "Identifier") {
          suppressedReads.add(node.left.start);
          qualifiers.add(node.left.start);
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
      MemberExpression(node: VisitorNode<"MemberExpression">) {
        markMember(node);
        const p = memberName(node);
        if (!p) return;
        const isOptional = node.optional ? 1 : 0;
        if (!suppressedReads.has(p.start)) {
          suppressedReads.add(p.start);
          pushRef(p.name, p.start, p.end, "member", 0, isOptional);
        }
        if (writePositions.delete(p.start)) {
          pushRef(p.name, p.start, p.end, "member", 1, isOptional);
        }
      },
      Property(node: VisitorNode<"Property">) {
        if (node.shorthand) shorthandStarts.add(node.key.start);
        if (node.shorthand || node.computed) return;
        if (node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      MethodDefinition(node: VisitorNode<"MethodDefinition">) {
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      PropertyDefinition(node: VisitorNode<"PropertyDefinition">) {
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      TSPropertySignature(node: VisitorNode<"TSPropertySignature">) {
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      TSMethodSignature(node: VisitorNode<"TSMethodSignature">) {
        unindexed.handlers.TSMethodSignature?.(node);
        if (node.computed || node.key?.type !== "Identifier") return;
        suppressedReads.add(node.key.start);
      },
      TSAbstractMethodDefinition: suppressKey,
      TSAbstractPropertyDefinition: suppressKey,
      AccessorProperty: suppressKey,
      TSAbstractAccessorProperty: suppressKey,
      LabeledStatement: suppressLabel,
      BreakStatement: suppressLabel,
      ContinueStatement: suppressLabel,
      TSNamedTupleMember: suppressLabel,
      MetaProperty(node: VisitorNode<"MetaProperty">) {
        suppressedReads.add(node.meta.start);
        suppressedReads.add(node.property.start);
      },
      ImportAttribute(node: VisitorNode<"ImportAttribute">) {
        suppressedReads.add(node.key.start);
      },
      ExportNamedDeclaration(node: VisitorNode<"ExportNamedDeclaration">) {
        for (const { local, exported } of node.specifiers) {
          if (node.source) otherModuleNames.add(local.start);
          if (node.source || exported.start !== local.start) {
            otherModuleNames.add(exported.start);
          }
        }
      },
      ImportSpecifier(node: VisitorNode<"ImportSpecifier">) {
        if (node.imported.start !== node.local.start) {
          otherModuleNames.add(node.imported.start);
        }
      },
      ExportAllDeclaration(node: VisitorNode<"ExportAllDeclaration">) {
        if (node.exported) otherModuleNames.add(node.exported.start);
      },
      TSNamespaceExportDeclaration(
        node: VisitorNode<"TSNamespaceExportDeclaration">,
      ) {
        suppressedReads.add(node.id.start);
      },
      TSMappedType(node: VisitorNode<"TSMappedType">) {
        unindexed.handlers.TSMappedType?.(node);
        suppressedReads.add(node.key.start);
      },
      TSTypeParameter(node: VisitorNode<"TSTypeParameter">) {
        suppressedReads.add(node.name.start);
      },
    });
  },
};
