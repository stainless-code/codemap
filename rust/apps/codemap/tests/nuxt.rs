//! What Nuxt gives all files by its name, without an import.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use project::codemap;
use serde_json::{Value, json};

const NOT_SEEN: &str = "codemap doesn't see such uses";

/// The component calls `useCart()`, and `src/` is no folder that Nuxt reads.
fn files() -> Value {
    json!({
        "shop/nuxt.config.ts": "export default defineNuxtConfig({});\n",
        "shop/app/composables/useCart.ts": "export const useCart = () => 1;\n",
        "shop/app/composables/useCart.test.ts": "test(\"a\", () => {});\n",
        "shop/app/components/Cart.vue": "<script setup>\nconst cart = useCart();\n</script>\n",
        "shop/server/utils/db.ts": "export const useDb = () => 1;\n",
        "shop/src/plain.ts": "export const plain = 1;\n",
        "shop/test/cart.test.ts": "import Cart from \"../app/components/Cart.vue\";\ntest(\"a\", () => Cart);\n",
        "other/utils/plain.ts": "export const plain = 1;\n",
    })
}

#[test]
fn affected_and_impact_say_that_a_file_needs_no_import() {
    let (_folder, top) = project::make(true);
    let step: project::Step = serde_json::from_value(json!({ "write": files() })).unwrap();
    step.apply(&top);
    for (file, is_offered) in [
        ("shop/app/composables/useCart.ts", true),
        ("shop/app/components/Cart.vue", true),
        ("shop/server/utils/db.ts", true),
        ("shop/app/composables/useCart.test.ts", false),
        ("shop/src/plain.ts", false),
        ("other/utils/plain.ts", false),
    ] {
        let affected = codemap(&top, &["affected", file, "--json", "--with-summary"]);
        let answer: Value = serde_json::from_str(&affected.out).unwrap();
        let end = if is_offered { "unresolved" } else { "exhausted" };
        assert_eq!(answer["summary"]["terminated_by"], end, "{file}: {}", affected.out);
        assert_eq!(affected.err.contains(NOT_SEEN), is_offered, "{file}: {}", affected.err);

        let impact = codemap(&top, &["impact", file, "--direction", "up"]);
        assert_eq!(impact.out.contains(NOT_SEEN), is_offered, "{file}: {}", impact.out);
        assert_ne!(
            impact.out.contains("codemap knows of no"),
            is_offered,
            "{file}: {}",
            impact.out
        );
    }
}
