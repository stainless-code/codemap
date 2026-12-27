import type {
  ArrowFunctionExpression,
  CallExpression,
  CatchClause,
  Expression,
  Function,
  ParamPattern,
  VariableDeclarator,
  VisitorObject,
} from "oxc-parser";

import { withStep } from "../value-type";
import type { ValueType } from "../value-type";
import { bindingType, patternType, walkPattern } from "./params";
import type { ExtractContext, TierExtractor } from "./types";
import {
  MEMBER_NAMES,
  namesHere,
  ownTypeNames,
  valueTypeOf,
} from "./value-types";
import type { Names } from "./value-types";

type FunctionNode = Function | ArrowFunctionExpression;

interface Declared {
  pattern: ParamPattern | VariableDeclarator["id"];
  init?: Expression | null | undefined;
}

interface Frame {
  names: Names;
  declared: (string | Declared)[];
  returned: (Expression | null)[];
}

const MOST_NAMES_WRITTEN_OUT = 100;

export const functionResultsExtractor: TierExtractor = {
  tierId: "function-results",
  register(visitor, ctx) {
    const frames: Frame[] = [];
    const overloaded = new Set<string>();

    const declare = (declared: string | Declared) =>
      frames.at(-1)?.declared.push(declared);
    const declareName = ({ id }: { id: { name: string } | null }) => {
      if (id) declare(id.name);
    };

    const enter = (node: FunctionNode) => {
      const symbol = symbolOf(ctx, node);
      frames.push({
        names: symbol?.class_scope_id == null ? namesHere(ctx) : MEMBER_NAMES,
        declared: node.params.map((pattern) => ({ pattern })),
        returned: [],
      });
      if (node.type === "ArrowFunctionExpression" && isExpression(node.body)) {
        frames.at(-1)!.returned.push(node.body);
      }
    };
    const exit = (node: FunctionNode) => {
      const { names, declared, returned } = frames.pop()!;
      const symbol = symbolOf(ctx, node);
      if (!symbol) return;
      if (overloaded.has(`${symbol.scope_local_id} ${symbol.name}`)) {
        symbol.value_type = undefined;
        return;
      }
      const [only, ...others] = returned;
      if (!only || others.length > 0) return;
      if (node.returnType || node.generator) return;
      const type = valueTypeOf(only, {
        ...names,
        onlyInsideFunction: typesInside(node, names, declared),
      });
      symbol.value_type = node.async
        ? withStep(withStep(type, "await"), "promise")
        : type;
    };

    Object.assign(visitor, {
      FunctionDeclaration(node) {
        declareName(node);
        enter(node);
      },
      "FunctionDeclaration:exit": exit,
      TSDeclareFunction({ id }) {
        if (id) overloaded.add(`${ctx.scopes.lookupScopeId()} ${id.name}`);
      },
      FunctionExpression: enter,
      "FunctionExpression:exit": exit,
      ArrowFunctionExpression: enter,
      "ArrowFunctionExpression:exit": exit,
      ReturnStatement(node) {
        frames.at(-1)?.returned.push(node.argument);
      },
      VariableDeclarator: ({ id, init }) => declare({ pattern: id, init }),
      CatchClause({ param }: CatchClause) {
        if (param) declare({ pattern: param });
      },
      ClassDeclaration: declareName,
      TSEnumDeclaration: declareName,
      TSInterfaceDeclaration: declareName,
      TSTypeAliasDeclaration: declareName,
      CallExpression: (node) => noteValueOfThenCallback(ctx, node),
    } satisfies VisitorObject);
  },
};

function typesInside(
  { typeParameters }: FunctionNode,
  outside: Names,
  declared: Frame["declared"],
) {
  const types = ownTypeNames(typeParameters);
  const names = { ...outside, onlyInsideFunction: types };
  let namesLeft = MOST_NAMES_WRITTEN_OUT;

  const add = (name: string, type: () => ValueType | undefined) => {
    let isOpen = !types.has(name);
    types.set(name, () => {
      if (!isOpen || namesLeft === 0) return undefined;
      namesLeft -= 1;
      isOpen = false;
      const found = type();
      isOpen = true;
      return found;
    });
  };
  for (const one of declared) {
    if (typeof one === "string") {
      add(one, () => undefined);
      continue;
    }
    const { pattern, init } = one;
    for (const binding of walkPattern(pattern)) {
      add(binding.id.name, () =>
        bindingType(
          binding,
          patternType(
            pattern,
            names,
            init ? valueTypeOf(init, names) : undefined,
          ),
        ),
      );
    }
  }
  return types;
}

const isExpression = (
  body: ArrowFunctionExpression["body"],
): body is Expression => body.type !== "BlockStatement";

function symbolOf({ complexity, symbols }: ExtractContext, node: FunctionNode) {
  const index = complexity.getArrowSymbol(node);
  return index === undefined ? undefined : symbols[index];
}

function noteValueOfThenCallback(
  ctx: ExtractContext,
  { callee, arguments: [callback] }: CallExpression,
): void {
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.property.name !== "then" ||
    (callback?.type !== "ArrowFunctionExpression" &&
      callback?.type !== "FunctionExpression")
  ) {
    return;
  }
  const type = withStep(valueTypeOf(callee.object, namesHere(ctx)), "await");
  if (type !== undefined) ctx.valuesOfThenCallbacks.set(callback.params, type);
}
