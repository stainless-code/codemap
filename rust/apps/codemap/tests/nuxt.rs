//! What Nuxt gives all files by its name, without an import.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use project::codemap;
use serde_json::{Value, json};

const NOT_SEEN: &str = "codemap doesn't see such uses";

/// Nuxt gives nothing out of `src/`. It gives the files of `deep/` only if the config
/// says so, and one of the two `total`, which nobody knows here.
fn files() -> Value {
    json!({
        "shop/nuxt.config.ts": "export default defineNuxtConfig({});\n",
        "shop/app/composables/useCart.ts": "export const useCart = () => 1;\n",
        "shop/app/composables/useCart.test.ts": "test(\"a\", () => {});\n",
        "shop/app/composables/deep/useOrder.ts": "export const useOrder = () => 1;\n",
        "shop/app/utils/a.ts": "export const total = 1;\n",
        "shop/app/utils/b.ts": "export const total = 2;\n",
        "shop/app/components/Cart.vue": "<script setup>\nconst cart = useCart();\n</script>\n",
        "shop/server/utils/db.ts": "export const useDb = () => 1;\n",
        "shop/src/plain.ts": "export const plain = 1;\n",
        "shop/test/cart.test.ts": "import Cart from \"../app/components/Cart.vue\";\ntest(\"a\", () => Cart);\n",
        "other/utils/plain.ts": "export const plain = 1;\n",
    })
}

#[test]
fn affected_and_impact_say_when_nuxt_may_give_a_file_to_others() {
    let (_folder, top) = project::make(true);
    let step: project::Step = serde_json::from_value(json!({ "write": files() })).unwrap();
    step.apply(&top);
    let used = "shop/test/cart.test.ts";
    for (file, may_miss_uses, test) in [
        ("shop/app/composables/useCart.ts", false, Some(used)),
        ("shop/app/components/Cart.vue", false, Some(used)),
        ("shop/server/utils/db.ts", false, None),
        ("shop/app/composables/deep/useOrder.ts", true, None),
        ("shop/app/utils/a.ts", true, None),
        (
            "shop/app/composables/useCart.test.ts",
            false,
            Some("shop/app/composables/useCart.test.ts"),
        ),
        ("shop/src/plain.ts", false, None),
        ("other/utils/plain.ts", false, None),
    ] {
        let affected = codemap(&top, &["affected", file, "--json", "--with-summary"]);
        let answer: Value = serde_json::from_str(&affected.out).unwrap();
        let end = if may_miss_uses { "unresolved" } else { "exhausted" };
        assert_eq!(answer["summary"]["terminated_by"], end, "{file}: {}", affected.out);
        let tests = answer["matches"].as_array().unwrap();
        let tests: Vec<&str> = tests.iter().filter_map(|one| one["test_path"].as_str()).collect();
        assert_eq!(tests, Vec::from_iter(test), "{file}: {}", affected.out);
        assert_eq!(affected.err.contains(NOT_SEEN), may_miss_uses, "{file}: {}", affected.err);

        let impact = codemap(&top, &["impact", file, "--direction", "up"]);
        assert_eq!(impact.out.contains(NOT_SEEN), may_miss_uses, "{file}: {}", impact.out);
        if may_miss_uses {
            assert!(!impact.out.contains("codemap knows of no"), "{file}: {}", impact.out);
        }
    }
}
