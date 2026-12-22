import type {
  Class,
  Function,
  ParamPattern,
  TSTypeParameterDeclaration,
  VisitorObject,
} from "oxc-parser";

import { walkPattern } from "./params";
import type { ExtractContext } from "./types";

interface Names {
  values: Set<string>;
  types: Set<string>;
}

interface Frame extends Names {
  scopeLocalId: number;
}

interface Signature {
  params?: readonly ParamPattern[];
  typeParameters?: TSTypeParameterDeclaration | null;
}

function declaredNames({
  values = [],
  types = [],
}: {
  values?: Iterable<string>;
  types?: Iterable<string>;
} = {}): Names {
  return { values: new Set(values), types: new Set(types) };
}

function signatureNames({ params, typeParameters }: Signature): Names {
  return declaredNames({
    values: (params ?? []).flatMap((param) =>
      [...walkPattern(param)].map(({ id }) => id.name),
    ),
    types: (typeParameters?.params ?? []).map(({ name }) => name.name),
  });
}

/**
 * Names declared by nodes that get no `symbols` row: parameters of function
 * types, names of function and class expressions, enum members, `infer` and
 * mapped-type parameters. Without them a use of such a name would bind to an
 * outer symbol that happens to share it. Values and types are kept apart:
 * `m(Out: number): Out` returns the outer type `Out`.
 */
export function trackUnindexedNames(ctx: ExtractContext): {
  handlers: VisitorObject;
  /** Scope whose declaration of `name` the index does not list, if any. */
  scopeOf: (name: string, space: "value" | "type") => number | null;
} {
  const { scopes } = ctx;
  const frames: Frame[] = [];

  const enter = (names: Names, scopeLocalId = scopes.currentLexicalId()) => {
    frames.push({ ...names, scopeLocalId });
  };
  const exit = () => {
    frames.pop();
  };
  const enterSignature = (node: Signature) => enter(signatureNames(node));

  /** Lists type parameters only where the scope extractors do not. */
  const typeParameterNames = (node: Function) =>
    ctx.declaratorArrowScopes.has(node) ||
    (ctx.claimedScopeNodes.has(node) && node.params.length > 0)
      ? declaredNames()
      : signatureNames({ typeParameters: node.typeParameters });

  const conditionals: Frame[] = [];

  return {
    scopeOf: (name, space) =>
      frames.findLast((frame) =>
        (space === "type" ? frame.types : frame.values).has(name),
      )?.scopeLocalId ?? null,
    handlers: {
      FunctionExpression(node) {
        const names = typeParameterNames(node);
        if (node.id) names.values.add(node.id.name);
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
            ? declaredNames()
            : signatureNames({ typeParameters: node.typeParameters }),
        );
      },
      "ArrowFunctionExpression:exit": exit,
      ClassExpression(node: Class) {
        const names = signatureNames({ typeParameters: node.typeParameters });
        if (node.id) {
          names.values.add(node.id.name);
          names.types.add(node.id.name);
        }
        enter(names);
      },
      "ClassExpression:exit": exit,
      TSDeclareFunction(node: Function) {
        enter(
          ctx.claimedScopeNodes.has(node)
            ? declaredNames()
            : signatureNames(node),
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
        enter(
          declaredNames({ values: node.parameters.map(({ name }) => name) }),
        );
      },
      "TSIndexSignature:exit": exit,
      TSMappedType(node) {
        enter(declaredNames({ types: [node.key.name] }));
      },
      "TSMappedType:exit": exit,
      TSConditionalType() {
        enter(declaredNames());
        conditionals.push(frames.at(-1)!);
      },
      "TSConditionalType:exit"() {
        conditionals.pop();
        exit();
      },
      TSInferType(node) {
        conditionals.at(-1)?.types.add(node.typeParameter.name.name);
      },
      TSEnumDeclaration(node) {
        enter(
          declaredNames({
            values: node.body.members.flatMap(({ id }) =>
              id.type === "Identifier" ? [id.name] : [],
            ),
          }),
        );
      },
      "TSEnumDeclaration:exit": exit,
    },
  };
}
