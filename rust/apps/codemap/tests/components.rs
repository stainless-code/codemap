//! Vue files, through the program: who uses what, and names that change.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::Command;

fn codemap(root: &Path, args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .current_dir(root)
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["--root", root.to_str().unwrap()])
        .args(args)
        .output()
        .unwrap();
    String::from_utf8([output.stdout, output.stderr].concat()).unwrap()
}

const SHOP: &str = "<script setup lang=\"ts\">
import { total, format } from './prices'
import FancyButton from './FancyButton.vue'
import { vFocus } from './focus'

defineProps<{ name: string }>()
const count = total(1)
function buy() {
  total(2)
}
</script>

<template>
  <h1 :title=\"name\">{{ format(count) }}</h1>
  <FancyButton :count v-focus @click=\"buy\">Buy</FancyButton>
  <fancy-button v-for=\"format in 3\" :key=\"format\" @click=\"buy()\" />
</template>
";

fn shop() -> tempfile::TempDir {
    let folder = tempfile::tempdir().unwrap();
    let write = |file: &str, text: &str| fs::write(folder.path().join(file), text).unwrap();
    write("package.json", "{ \"name\": \"shop\" }");
    write(
        "prices.ts",
        "export const total = (n: number) => n;\nexport const format = (n: number) => `${n}`;\n",
    );
    write("focus.ts", "export const vFocus = {};\n");
    write("FancyButton.vue", "<template><button><slot /></button></template>\n");
    write("Shop.vue", SHOP);
    write("Shop.test.ts", "import Shop from './Shop.vue';\ntest('it', () => { mount(Shop); });\n");
    folder
}

fn lines(answer: &str) -> Vec<&str> {
    answer.split('\n').map(str::trim_ascii).filter(|line| !line.is_empty()).collect()
}

#[test]
fn a_call_in_a_template_has_its_component_as_the_caller() {
    let folder = shop();
    let answer = codemap(folder.path(), &["impact", "format"]);
    let lines = lines(&answer);
    assert!(lines.contains(&"14 Shop: <h1 :title=\"name\">{{ format(count) }}</h1>"), "{answer}");
    assert!(answer.contains("`format` has 1 direct caller in 1 file."), "{answer}");
}

#[test]
fn the_uses_of_a_component_are_its_tags() {
    let folder = shop();
    let answer = codemap(folder.path(), &["impact", "FancyButton"]);
    assert!(answer.contains("2 lines of 1 file"), "{answer}");
    assert!(answer.contains("15: <FancyButton :count"), "{answer}");
    assert!(answer.contains("16: <fancy-button v-for"), "{answer}");
}

#[test]
fn the_tests_of_a_function_are_found_through_a_component() {
    let folder = shop();
    let answer = codemap(folder.path(), &["affected", "prices.ts"]);
    assert!(answer.contains("Shop.test.ts\t(depth 2)"), "{answer}");
}

#[test]
fn a_component_is_no_large_function() {
    let folder = shop();
    fs::write(
        folder.path().join("Long.vue"),
        format!("<template>{}</template>", "<br>\n".repeat(900)),
    )
    .unwrap();
    let answer = codemap(
        folder.path(),
        &["query", "--recipe", "large-functions", "--params", "min_lines=2"],
    );
    assert!(answer.contains("buy") && !answer.contains("Long"), "{answer}");
}

/// Each name is written as the markup wants it.
#[test]
fn a_rename_reaches_the_template() {
    let folder = shop();
    let root = folder.path();
    let rename = |old: &str, new: &str| codemap(root, &["rename", old, new, "--yes"]);
    let shop = || fs::read_to_string(root.join("Shop.vue")).unwrap();

    codemap(root, &["rename", "format", "shown", "--define-in", "prices.ts", "--yes"]);
    // The one of the loop is another one.
    assert_eq!(shop(), SHOP.replace(", format }", ", shown }").replace("{{ format(", "{{ shown("));

    let before = shop();
    rename("count", "amount");
    let after = before
        .replace("const count", "const amount")
        .replace("shown(count)", "shown(amount)")
        .replace(":count v", ":count=\"amount\" v");
    assert_eq!(shop(), after);

    rename("vFocus", "vAutoFocus");
    assert_eq!(shop(), after.replace("vFocus", "vAutoFocus").replace("v-focus", "v-auto-focus"));
}

#[test]
fn an_import_that_only_the_template_uses_is_used() {
    let folder = shop();
    let root = folder.path();
    let text = SHOP.replace("import { total, format }", "import { total, format, unused }");
    fs::write(root.join("Shop.vue"), format!("<!-- äö🛒 -->\n{text}")).unwrap();
    let answer = codemap(root, &["query", "--recipe", "unused-imports"]);
    assert!(answer.contains("unused") && !answer.contains("FancyButton"), "{answer}");
    codemap(root, &["apply", "unused-imports", "--yes", "--force"]);
    assert_eq!(
        fs::read_to_string(root.join("Shop.vue")).unwrap(),
        format!("<!-- äö🛒 -->\n{SHOP}")
    );
}

/// Which tags set a prop, however it is written there.
#[test]
fn a_prop_knows_the_tags_that_set_it() {
    let folder = shop();
    let root = folder.path();
    let write = |file: &str, text: &str| fs::write(root.join(file), text).unwrap();
    write(
        "FancyButton.vue",
        "<script setup lang=\"ts\">\nconst { count, ariaLabel } = defineProps<{ count: number; ariaLabel?: string; kind?: 'a' }>()\n</script>\n<template><b>{{ count }}</b></template>\n",
    );
    write(
        "Page.vue",
        "<script setup>\nimport FancyButton from './FancyButton.vue'\nimport Other from './Shop.vue'\n</script>\n<template>\n<FancyButton :count=\"1\" aria-label=\"a\" />\n<fancy-button v-bind=\"$attrs\" />\n<Other :count=\"2\" />\n</template>\n",
    );
    let answer = codemap(root, &["impact", "FancyButton.count"]);
    assert!(answer.contains("`FancyButton.count` is a prop of a component"), "{answer}");
    assert!(answer.contains("used in 2 lines of 2 files"), "{answer}");
    assert!(answer.contains("6: <FancyButton :count=\"1\""), "{answer}");
    assert!(!answer.contains("<Other"), "{answer}");
    let spread = "1 more tag passes on an object that may hold `count`, first Page.vue:7.";
    assert!(answer.contains(spread), "{answer}");
    assert!(
        answer.contains("Uses of `count` in FancyButton.vue itself are not listed"),
        "{answer}"
    );
    assert!(!answer.contains("hand"), "{answer}");
    write("late.ts", "export const Late = later(() => import('./FancyButton.vue'));\n");
    let answer = codemap(root, &["impact", "FancyButton.ariaLabel"]);
    assert!(answer.contains("1 place hands the component on, first late.ts:1,"), "{answer}");
    write(
        "use.ts",
        "import Button from './FancyButton.vue';\nexport const give = () => ({ Button });\n",
    );
    let answer = codemap(root, &["impact", "FancyButton.ariaLabel"]);
    assert!(answer.contains("2 places hand the component on"), "{answer}");
    assert!(answer.contains("used in 1 line of 1 file"), "{answer}");
    let answer = codemap(root, &["show", "FancyButton.kind"]);
    assert!(answer.contains("is a prop of the component in FancyButton.vue:2"), "{answer}");
}

/// The import alone is no use, as in any other file.
#[test]
fn an_import_without_a_use_counts_for_nothing() {
    let folder = shop();
    let root = folder.path();
    let page = "<script setup>\nimport { total, format } from './prices'\n</script>\n<template>{{ total(1) }}</template>\n";
    fs::write(root.join("Shop.vue"), page).unwrap();
    let list = |recipe: &str| codemap(root, &["query", "--recipe", recipe]);
    let without_callers = list("exported-functions-without-callers");
    assert!(without_callers.contains("'format'"), "{without_callers}");
    assert!(without_callers.contains("imported_not_called"), "{without_callers}");
    assert!(!without_callers.contains("'total'"), "{without_callers}");
    assert!(list("unused-imports").contains("[\"format\"]"));
}

/// Not the line of the import, but those that use it.
#[test]
fn changes_names_the_uses_in_a_template() {
    let folder = shop();
    let root = folder.path();
    let git = |args: &[&str]| {
        let who = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
        let made = Command::new("git").current_dir(root).args(who).args(args).output().unwrap();
        assert!(made.status.success(), "{made:?}");
    };
    git(&["init", "-q"]);
    git(&["add", "-A"]);
    git(&["commit", "-q", "-m", "one"]);
    let prices = fs::read_to_string(root.join("prices.ts")).unwrap();
    fs::write(
        root.join("prices.ts"),
        prices.replace("format = (n: number)", "format = (n: string)"),
    )
    .unwrap();
    let answer = codemap(root, &["changes"]);
    assert!(answer.contains("used in 1 unchanged file: `Shop.vue:14`"), "{answer}");
}

#[test]
fn a_replacement_reaches_the_template() {
    let folder = shop();
    let root = folder.path();
    let prices = fs::read_to_string(root.join("prices.ts")).unwrap();
    let old = prices.replace("export const format", "/** @deprecated */\nexport const format");
    fs::write(root.join("prices.ts"), format!("{old}export const shown = format;\n")).unwrap();
    let params = "symbol=format,replacement=shown";
    codemap(root, &["apply", "migrate-deprecated", "--params", params, "--yes", "--force"]);
    let shop = fs::read_to_string(root.join("Shop.vue")).unwrap();
    assert_eq!(shop, SHOP.replace(", format }", ", shown }").replace("{{ format(", "{{ shown("));
}

/// `rename` leaves the function of another file alone. It names only the call whose
/// function nobody knows, as in a `.ts` file, and no text outside of the code.
#[test]
fn a_rename_names_only_uses_that_nobody_can_place() {
    let folder = shop();
    let root = folder.path();
    fs::write(root.join("own.ts"), "function buy() {}\nbuy();\nexport {};\n").unwrap();
    fs::write(root.join("Text.vue"), "buy\n<template>buy</template>\n").unwrap();
    let rename = |to: &str| {
        codemap(root, &["rename", "buy", to, "--define-in", "own.ts", "--dry-run", "--json"])
    };
    let answer = rename("sell");
    assert!(answer.contains("\"rows\":2") && !answer.contains("skipped_uses"), "{answer}");

    fs::write(root.join("Open.vue"), "<script>\nbuy();\n</script>\n").unwrap();
    let answer = rename("sell");
    let named = "\"skipped_uses\":[{\"file_path\":\"Open.vue\",\"line_start\":2}]";
    assert!(answer.contains("\"rows\":2") && answer.contains(named), "{answer}");
}

/// `a` was in the list of unused exports, as if that were certain.
#[test]
fn a_component_behind_a_namespace_is_used() {
    let folder = shop();
    let root = folder.path();
    let write = |file: &str, text: &str| fs::write(root.join(file), text).unwrap();
    write("form.ts", "export const Item = {};\nexport const Row = {};\n");
    write(
        "Page.vue",
        "<script setup>\nimport * as Form from './form'\n</script>\n<template><Form.Item>1</Form.Item></template>\n",
    );
    let answer = codemap(root, &["query", "--recipe", "unimported-exports"]);
    assert!(answer.contains("'Row'") && !answer.contains("'Item'"), "{answer}");
    codemap(root, &["rename", "Item", "Field", "--yes"]);
    let page = fs::read_to_string(root.join("Page.vue")).unwrap();
    assert!(page.contains("<Form.Field>1</Form.Field>"), "{page}");
}

/// Plugins find components by their folder, so what only such a one imports is in use.
#[test]
fn a_component_that_nobody_imports_starts_a_chain() {
    let folder = shop();
    let root = folder.path();
    let write = |file: &str, text: &str| fs::write(root.join(file), text).unwrap();
    write("card.ts", "export const card = 1;\n");
    write("lost.ts", "export const lost = 1;\n");
    write(
        "Card.vue",
        "<script setup>\nimport { card } from './card'\n</script>\n<template>{{ card }}</template>\n",
    );
    let answer = codemap(root, &["query", "--recipe", "unreached-files"]);
    assert!(answer.contains("lost.ts") && !answer.contains("card.ts"), "{answer}");
}

/// Its name is that of its file.
#[test]
fn a_component_is_not_renamed() {
    let folder = shop();
    let answer = codemap(folder.path(), &["rename", "Shop", "Store", "--yes"]);
    assert!(answer.contains("codemap move Shop.vue"), "{answer}");
}

/// Without its template, a use in it may be missing, so the answer says so.
#[test]
fn a_template_in_another_language_stays_open() {
    let folder = shop();
    let text = "<script setup>\nimport { format } from './prices'\n</script>\n<template lang=\"pug\">\np {{ format(1) }}\n</template>\n";
    fs::write(folder.path().join("Pug.vue"), text).unwrap();
    let answer = codemap(folder.path(), &["impact", "format"]);
    assert!(answer.contains("Pug.vue"), "{answer}");
    assert!(answer.contains("whose calls codemap doesn't read"), "{answer}");
}

/// Nobody imports anything here: Nuxt gives all names by its folders.
fn nuxt() -> tempfile::TempDir {
    let folder = tempfile::tempdir().unwrap();
    let files = [
        ("package.json", "{ \"name\": \"shop\", \"dependencies\": { \"nuxt\": \"^4.0.0\" } }"),
        ("nuxt.config.ts", "export default defineNuxtConfig({});\n"),
        ("app/composables/useCart.ts", "export const useCart = () => money(1);\n"),
        ("app/composables/deep/useDeep.ts", "export const useDeep = () => 1;\n"),
        ("app/utils/money.ts", "export const money = (n: number) => n;\n"),
        (
            "app/components/Cart.vue",
            "<script setup lang=\"ts\">\nconst cart = useCart()\nconst deep = useDeep()\n</script>\n<template><b>{{ money(cart) }}</b></template>\n",
        ),
        ("app/components/common/TagList.vue", "<template><Cart /></template>\n"),
        ("app/pages/index.vue", "<template><CommonTagList /><LazyCart /></template>\n"),
        ("server/utils/tax.ts", "export const tax = () => 1;\n"),
        ("server/api/cart.ts", "export default defineEventHandler(() => tax() + useCart());\n"),
        (
            "test/cart.test.ts",
            "import Cart from '../app/components/Cart.vue';\nit('is', () => Cart);\n",
        ),
    ];
    for (file, text) in files {
        let path = folder.path().join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    folder
}

#[test]
fn a_test_is_found_through_names_that_nuxt_gives() {
    let folder = nuxt();
    for file in ["app/composables/useCart.ts", "app/utils/money.ts"] {
        let answer = codemap(folder.path(), &["affected", file]);
        assert!(answer.contains("test/cart.test.ts\t"), "{file}: {answer}");
    }
}

#[test]
fn a_name_that_nuxt_gives_has_callers() {
    let folder = nuxt();
    let answer = codemap(folder.path(), &["impact", "useCart"]);
    assert!(answer.contains("2 Cart: const cart = useCart()"), "{answer}");
    // The server has other names than the app.
    let (certain, possible) = answer.split_once("Only the name fits").unwrap();
    assert!(!certain.contains("server/api") && possible.contains("server/api"), "{answer}");
    let answer = codemap(folder.path(), &["impact", "tax"]);
    assert!(answer.contains("server/api/cart.ts"), "{answer}");
    let answer = codemap(folder.path(), &["impact", "Cart"]);
    assert!(answer.contains("<Cart />") && answer.contains("<LazyCart />"), "{answer}");
}

/// Nobody wrote it, so a query can tell it apart, and no edit looks for it.
#[test]
fn a_given_import_says_so() {
    let folder = nuxt();
    let root = folder.path();
    let sql =
        "SELECT file_path || ' ' || source || ' ' || resolved_path || ' ' || specifiers AS given
               FROM imports WHERE kind = 'given' ORDER BY 1";
    let answer = codemap(root, &["query", "--json", sql]);
    let rows: Vec<serde_json::Value> =
        serde_json::from_str(answer.split('\n').find(|line| line.starts_with('[')).unwrap())
            .unwrap();
    let rows: Vec<&str> = rows.iter().map(|row| row["given"].as_str().unwrap()).collect();
    assert_eq!(
        rows,
        [
            "app/components/Cart.vue #imports app/composables/useCart.ts [\"useCart\"]",
            "app/components/Cart.vue #imports app/utils/money.ts [\"money\"]",
            "app/components/common/TagList.vue #components app/components/Cart.vue [\"Cart\"]",
            "app/composables/useCart.ts #imports app/utils/money.ts [\"money\"]",
            "app/pages/index.vue #components app/components/Cart.vue [\"LazyCart\"]",
            "app/pages/index.vue #components app/components/common/TagList.vue [\"CommonTagList\"]",
            "server/api/cart.ts #imports server/utils/tax.ts [\"tax\"]",
        ]
    );
    let sql = "SELECT count(*) AS n FROM import_specifiers p JOIN \"references\" r
               ON r.file_path = p.file_path AND r.line_start = p.line AND r.column_start = p.column_start";
    let answer = codemap(root, &["query", "--json", sql]);
    assert!(answer.contains("[{\"n\":1}]"), "only the one that is written: {answer}");
    codemap(root, &["rename", "money", "price", "--yes"]);
    let read = |file: &str| fs::read_to_string(root.join(file)).unwrap();
    assert!(read("app/components/Cart.vue").contains("{{ price(cart) }}"));
    assert_eq!(read("app/composables/useCart.ts"), "export const useCart = () => price(1);\n");
    let unused = codemap(root, &["query", "--recipe", "unused-imports"]);
    assert!(unused.contains("(no results)"), "{unused}");
    let moved = codemap(root, &["move", "app/utils/money.ts", "app/utils/prices.ts", "--yes"]);
    assert!(!moved.contains("Nuxt gives"), "{moved}");
    // In another folder, the tag has another name.
    let shop = "app/components/shop/Cart.vue";
    let moved = codemap(root, &["move", "app/components/Cart.vue", shop, "--dry-run"]);
    assert!(moved.contains("Nuxt gives this name because of the place of"), "{moved}");
    assert!(moved.contains("app/components/common/TagList.vue:1"), "{moved}");
}
