/**
 * Cyclomatic complexity (McCabe) + SonarSource cognitive complexity tracker
 * and extractor. Shared-state pattern: tracker on `ctx.complexity`, mutated by
 * `symbolsExtractor`'s function-shape handlers (push/pop alongside symbol-row
 * emission) AND by `complexityExtractor`'s branching handlers + fn-expr /
 * method push-pop.
 *
 * Factory closes over `symbols` so `popTop()` writes counts back onto the row
 * at the tracked index.
 */

import type {
  Expression,
  LogicalExpression,
  Span,
  VisitorObject,
} from "oxc-parser";

import type { SymbolRow } from "../db";
import type { ComplexityTracker, TierExtractor } from "./types";

type VisitorNode<K extends keyof VisitorObject> = Parameters<
  NonNullable<VisitorObject[K]>
>[0];

interface StackFrame {
  symbolIndex: number;
  count: number;
  currentDepth: number;
  maxDepth: number;
  cognitive: number;
  /** The nested parts of each open construct. A part's condition is outside. */
  cognitiveNest: Span[][];
}

export function createComplexityTracker(
  symbols: SymbolRow[],
): ComplexityTracker {
  const stack: StackFrame[] = [];
  const arrowMap = new WeakMap<object, number>();
  return {
    pushFor(symbolIndex) {
      stack.push({
        symbolIndex,
        count: 1,
        currentDepth: 0,
        maxDepth: 0,
        cognitive: 0,
        cognitiveNest: [],
      });
    },
    popTop() {
      const top = stack.pop();
      if (!top) return;
      if (top.symbolIndex >= 0) {
        symbols[top.symbolIndex].complexity = top.count;
        symbols[top.symbolIndex].nesting_depth = top.maxDepth;
        symbols[top.symbolIndex].cognitive_complexity = top.cognitive;
      }
    },
    increment() {
      const top = stack[stack.length - 1];
      if (top) top.count++;
    },
    enterNest() {
      const top = stack[stack.length - 1];
      if (!top) return;
      top.currentDepth++;
      if (top.currentDepth > top.maxDepth) top.maxDepth = top.currentDepth;
    },
    exitNest() {
      const top = stack[stack.length - 1];
      if (top && top.currentDepth > 0) top.currentDepth--;
    },
    markArrowSymbol(node, symbolIndex) {
      arrowMap.set(node, symbolIndex);
    },
    getArrowSymbol(node) {
      return arrowMap.get(node);
    },
    cognitiveStructural(position) {
      const top = stack[stack.length - 1];
      if (!top) return;
      const level = top.cognitiveNest.filter((parts) =>
        parts.some((p) => p.start <= position && position < p.end),
      ).length;
      top.cognitive += 1 + level;
    },
    cognitiveFlat() {
      const top = stack[stack.length - 1];
      if (!top) return;
      top.cognitive += 1;
    },
    enterCognitiveNest(parts) {
      stack[stack.length - 1]?.cognitiveNest.push(parts);
    },
    exitCognitiveNest() {
      stack[stack.length - 1]?.cognitiveNest.pop();
    },
  };
}

/** The operators of one chain from left to right, type assertions set aside. */
function logicalChain(
  expression: Expression,
  seen: WeakSet<object>,
): LogicalExpression["operator"][] {
  switch (expression.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
    case "TSInstantiationExpression": {
      return logicalChain(expression.expression, seen);
    }
    case "LogicalExpression": {
      seen.add(expression);
      return [
        ...logicalChain(expression.left, seen),
        expression.operator,
        ...logicalChain(expression.right, seen),
      ];
    }
    default: {
      return [];
    }
  }
}

export const complexityExtractor: TierExtractor = {
  tierId: "complexity",
  register(visitor, ctx) {
    const { complexity } = ctx;
    const elseIfNodes = new WeakSet<object>();
    const chainedLogicals = new WeakSet<object>();

    const nest = (node: Span, ...parts: Span[]) => {
      complexity.cognitiveStructural(node.start);
      complexity.enterCognitiveNest(parts);
      complexity.enterNest();
      complexity.increment();
    };
    const unnest = () => {
      complexity.exitCognitiveNest();
      complexity.exitNest();
    };
    const nestBody = (node: Span & { body: Span }) => nest(node, node.body);
    // An `else if` continues its `if`: one point and no further level.
    const nestIf = (node: VisitorNode<"IfStatement">) => {
      const { consequent, alternate } = node;
      const isElseIf = elseIfNodes.has(node);
      if (isElseIf) complexity.cognitiveFlat();
      else complexity.cognitiveStructural(node.start);

      const parts: Span[] = [consequent];
      if (alternate?.type === "IfStatement") {
        elseIfNodes.add(alternate);
      } else if (alternate) {
        complexity.cognitiveFlat();
        parts.push(alternate);
      }
      complexity.enterCognitiveNest(parts);
      if (!isElseIf) complexity.enterNest();
      complexity.increment();
    };
    const unnestIf = (node: VisitorNode<"IfStatement">) => {
      complexity.exitCognitiveNest();
      if (!elseIfNodes.has(node)) complexity.exitNest();
      elseIfNodes.delete(node);
    };
    const labelledJump = (node: { label: object | null }) => {
      if (node.label) complexity.cognitiveFlat();
    };

    Object.assign(visitor, {
      // `symbolsExtractor`'s VariableDeclaration populates the arrow
      // WeakMap; anonymous nodes (callbacks, IIFEs) get `-1` → counted
      // but never written back to a symbol row.
      ArrowFunctionExpression(node: VisitorNode<"ArrowFunctionExpression">) {
        complexity.pushFor(complexity.getArrowSymbol(node) ?? -1);
      },
      "ArrowFunctionExpression:exit"() {
        complexity.popTop();
      },
      FunctionExpression(node: VisitorNode<"FunctionExpression">) {
        complexity.pushFor(complexity.getArrowSymbol(node) ?? -1);
      },
      "FunctionExpression:exit"() {
        complexity.popTop();
      },
      // Cyclomatic-complexity branching nodes — each adds 1. Block-bearing
      // forms (if/for/while/try/ternary) ALSO increment nesting_depth
      // on enter and decrement on exit. Cognitive uses Sonar structural
      // increments (+1 + nesting) on the same shapes.
      IfStatement: nestIf,
      "IfStatement:exit": unnestIf,
      WhileStatement: nestBody,
      "WhileStatement:exit": unnest,
      DoWhileStatement: nestBody,
      "DoWhileStatement:exit": unnest,
      ForStatement: nestBody,
      "ForStatement:exit": unnest,
      ForInStatement: nestBody,
      "ForInStatement:exit": unnest,
      ForOfStatement: nestBody,
      "ForOfStatement:exit": unnest,
      ConditionalExpression(node: VisitorNode<"ConditionalExpression">) {
        nest(node, node.consequent, node.alternate); // `a ? b : c`
      },
      "ConditionalExpression:exit": unnest,
      CatchClause: nestBody,
      "CatchClause:exit": unnest,
      SwitchStatement(node: VisitorNode<"SwitchStatement">) {
        complexity.cognitiveStructural(node.start);
        complexity.enterCognitiveNest(node.cases);
      },
      "SwitchStatement:exit"() {
        complexity.exitCognitiveNest();
      },
      SwitchCase(node: VisitorNode<"SwitchCase">) {
        // `default:` is the fall-through arm, not a decision point — only
        // count `case X:` arms. SwitchCase is a child of SwitchStatement;
        // we count the cases, not the switch wrapper, for cyclomatic. No
        // nesting bump (switch arms are sibling, not depth).
        if (node.test !== null && node.test !== undefined) {
          complexity.increment();
        }
      },
      BreakStatement: labelledJump,
      ContinueStatement: labelledJump,
      LogicalExpression(node: VisitorNode<"LogicalExpression">) {
        // `&&`, `||`, `??` introduce branching paths; `&` / `|` are bitwise
        // (not decision points; AST shapes them as BinaryExpression).
        complexity.increment();
        if (chainedLogicals.has(node)) return;
        let previous: string | undefined;
        for (const operator of logicalChain(node, chainedLogicals)) {
          if (operator !== "??" && operator !== previous) {
            complexity.cognitiveFlat();
          }
          previous = operator;
        }
      },
    });
  },
};
