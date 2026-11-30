/**
 * Module-level side effects — top-level calls and assignments.
 *
 * A call counts when every scope around it runs with the module: a
 * `namespace` initializer does, and an anonymous scope (IIFE body, object-literal
 * method, callback arrow) is the same code the pre-eager `currentParent()` read
 * as module level, because it skips unnamed scopes.
 */

import type { TierExtractor } from "./types";

export const moduleSideEffectsExtractor: TierExtractor = {
  tierId: "module-side-effects",
  register(visitor, ctx) {
    const { scopes } = ctx;

    function markModuleSideEffect() {
      if (ctx.moduleHasSideEffects) return;
      const recorded = scopes.getRecorded();
      let scopeId = scopes.currentLexicalId();
      while (scopeId !== 0) {
        const scope = recorded[scopeId]!;
        if (scope.kind !== "namespace" && scope.owner_symbol_name) return;
        scopeId = scope.parent_local_id ?? 0;
      }
      ctx.moduleHasSideEffects = true;
    }

    Object.assign(visitor, {
      CallExpression: markModuleSideEffect,
      AssignmentExpression: markModuleSideEffect,
      NewExpression: markModuleSideEffect,
      UpdateExpression: markModuleSideEffect,
    });
  },
};
