/**
 * Module-level side effects — top-level calls and assignments.
 *
 * A call counts when every scope around it runs with the module: a
 * `namespace` initializer does, and an anonymous scope (IIFE body, callback
 * arrow) or an object-literal method counts as module level too.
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
        if (
          scope.kind !== "namespace" &&
          scope.owner_symbol_name &&
          !scopes.isMember(scopeId)
        ) {
          return;
        }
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
