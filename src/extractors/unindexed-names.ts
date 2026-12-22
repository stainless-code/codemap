import type {
  Class,
  Function,
  ParamPattern,
  TSTypeParameterDeclaration,
  VisitorObject,
} from "oxc-parser";

import { walkPattern } from "./params";
import type { ExtractContext } from "./types";

interface Frame {
  names: Set<string>;
  scopeLocalId: number;
}

interface Signature {
  params?: readonly ParamPattern[];
  typeParameters?: TSTypeParameterDeclaration | null;
}

function signatureNames({ params, typeParameters }: Signature): Set<string> {
  const names = new Set<string>();
  for (const param of params ?? []) {
    for (const { id } of walkPattern(param)) names.add(id.name);
  }
  for (const { name } of typeParameters?.params ?? []) names.add(name.name);
  return names;
}

/**
 * Names declared by nodes that get no `symbols` row: parameters of function
 * types, names of function and class expressions, enum members, `infer` and
 * mapped-type parameters. Without them a use of such a
 * name would bind to an outer symbol that happens to share it.
 */
export function trackUnindexedNames(ctx: ExtractContext): {
  handlers: VisitorObject;
  /** Scope whose declaration of `name` the index does not list, if any. */
  scopeOf: (name: string) => number | null;
} {
  const { scopes } = ctx;
  const frames: Frame[] = [];

  const enter = (
    names: Set<string>,
    scopeLocalId = scopes.currentLexicalId(),
  ) => {
    frames.push({ names, scopeLocalId });
  };
  const exit = () => {
    frames.pop();
  };
  const enterSignature = (node: Signature) => enter(signatureNames(node));

  /** Lists type parameters only where the scope extractors do not. */
  const typeParameterNames = (node: Function) =>
    ctx.declaratorArrowScopes.has(node) ||
    (ctx.claimedScopeNodes.has(node) && node.params.length > 0)
      ? new Set<string>()
      : signatureNames({ typeParameters: node.typeParameters });

  const conditionals: Frame[] = [];

  return {
    scopeOf: (name) =>
      frames.findLast((frame) => frame.names.has(name))?.scopeLocalId ?? null,
    handlers: {
      FunctionExpression(node) {
        const names = typeParameterNames(node);
        if (node.id) names.add(node.id.name);
        const own = scopes.getRecorded()[scopes.currentLexicalId()];
        enter(names, own?.parent_local_id ?? 0);
      },
      "FunctionExpression:exit": exit,
      TSEmptyBodyFunctionExpression(node: Function) {
        enter(
          ctx.claimedScopeNodes.has(node)
            ? typeParameterNames(node)
            : signatureNames(node),
        );
      },
      "TSEmptyBodyFunctionExpression:exit": exit,
      ArrowFunctionExpression(node) {
        enter(
          ctx.declaratorArrowScopes.has(node)
            ? new Set()
            : signatureNames({ typeParameters: node.typeParameters }),
        );
      },
      "ArrowFunctionExpression:exit": exit,
      ClassExpression(node: Class) {
        const names = signatureNames({ typeParameters: node.typeParameters });
        if (node.id) names.add(node.id.name);
        enter(names);
      },
      "ClassExpression:exit": exit,
      TSDeclareFunction(node: Function) {
        enter(
          ctx.claimedScopeNodes.has(node) ? new Set() : signatureNames(node),
        );
      },
      "TSDeclareFunction:exit": exit,
      TSFunctionType: enterSignature,
      "TSFunctionType:exit": exit,
      TSConstructorType: enterSignature,
      "TSConstructorType:exit": exit,
      TSMethodSignature: enterSignature,
      "TSMethodSignature:exit": exit,
      TSCallSignatureDeclaration: enterSignature,
      "TSCallSignatureDeclaration:exit": exit,
      TSConstructSignatureDeclaration: enterSignature,
      "TSConstructSignatureDeclaration:exit": exit,
      TSIndexSignature(node) {
        enter(new Set(node.parameters.map(({ name }) => name)));
      },
      "TSIndexSignature:exit": exit,
      TSMappedType(node) {
        enter(new Set([node.key.name]));
      },
      "TSMappedType:exit": exit,
      TSConditionalType() {
        enter(new Set());
        conditionals.push(frames.at(-1)!);
      },
      "TSConditionalType:exit"() {
        conditionals.pop();
        exit();
      },
      TSInferType(node) {
        conditionals.at(-1)?.names.add(node.typeParameter.name.name);
      },
      TSEnumDeclaration(node) {
        const names = new Set<string>();
        for (const { id } of node.body.members) {
          if (id.type === "Identifier") names.add(id.name);
        }
        enter(names);
      },
      "TSEnumDeclaration:exit": exit,
    },
  };
}
