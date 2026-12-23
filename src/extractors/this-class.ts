import type {
  Class,
  Expression,
  ParamPattern,
  VisitorObject,
} from "oxc-parser";

import type { ScopeTracker, TierExtractor } from "./types";

/** The class whose instance, or static side, `this` stands for. */
export interface ThisClass {
  scopeId: number;
  isStatic: boolean;
}

export interface ThisClassTracker {
  current(): ThisClass | undefined;
  enterClass(scopeId: number | undefined): void;
  exitClass(): void;
  enterMember(isStatic: boolean): void;
  /** A function with its own `this`, which can be anything. */
  enterFunction(): void;
  exit(): void;
}

export function createThisClassTracker(): ThisClassTracker {
  const classes: (number | undefined)[] = [];
  const owners: (ThisClass | undefined)[] = [];
  return {
    current: () => owners.at(-1),
    enterClass(scopeId) {
      classes.push(scopeId);
      owners.push(undefined);
    },
    exitClass() {
      classes.pop();
      owners.pop();
    },
    enterMember(isStatic) {
      const scopeId = classes.at(-1);
      owners.push(scopeId === undefined ? undefined : { scopeId, isStatic });
    },
    enterFunction() {
      owners.push(undefined);
    },
    exit() {
      owners.pop();
    },
  };
}

function declaresThis(params: readonly ParamPattern[]): boolean {
  const [first] = params;
  return first?.type === "Identifier" && first.name === "this";
}

function classScope(node: Class, scopes: ScopeTracker): number | undefined {
  return node.id === null ? undefined : scopes.currentLocalId();
}

export const thisClassExtractor: TierExtractor = {
  tierId: "this-class",
  register(visitor: VisitorObject, { thisClass, scopes }) {
    const memberFunctions = new WeakSet<object>();
    const enterMember = (node: {
      static: boolean;
      value: Expression | null;
    }) => {
      thisClass.enterMember(node.static);
      if (
        node.value?.type === "FunctionExpression" &&
        !declaresThis(node.value.params)
      ) {
        memberFunctions.add(node.value);
      }
    };
    const exit = () => thisClass.exit();

    Object.assign(visitor, {
      ClassDeclaration(node) {
        thisClass.enterClass(classScope(node, scopes));
      },
      "ClassDeclaration:exit": () => thisClass.exitClass(),
      ClassExpression: () => thisClass.enterClass(scopes.currentLocalId()),
      "ClassExpression:exit": () => thisClass.exitClass(),
      MethodDefinition: enterMember,
      "MethodDefinition:exit": exit,
      PropertyDefinition: enterMember,
      "PropertyDefinition:exit": exit,
      AccessorProperty: enterMember,
      "AccessorProperty:exit": exit,
      StaticBlock: () => thisClass.enterMember(true),
      "StaticBlock:exit": exit,
      FunctionDeclaration: () => thisClass.enterFunction(),
      "FunctionDeclaration:exit": exit,
      FunctionExpression(node) {
        if (!memberFunctions.has(node)) thisClass.enterFunction();
      },
      "FunctionExpression:exit"(node) {
        if (!memberFunctions.has(node)) exit();
      },
    } satisfies VisitorObject);
  },
};
