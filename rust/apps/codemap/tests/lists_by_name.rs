//! `find-call-sites` and `find-references`: what a list by name can't have.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use project::codemap;
use serde_json::json;

#[test]
fn a_list_by_name_says_what_component_files_have() {
    let (_folder, top) = project::make(true);
    let step: project::Step = serde_json::from_value(json!({ "write": {
        "src/store.ts": "export const store = { save() {} };\nstore.save();\n",
        "src/A.vue": "<script setup>\nimport { store } from \"./store\";\nstore.save();\nstore.saveAll();\n</script>\n<template lang=\"pug\">\n  <a @click=\"store.save?.()\" />\n</template>\n",
        "docs/B.svelte": "<script>\n  import { store } from \"../src/store\";\n  store\n    .save ();\n</script>\n",
    }}))
    .unwrap();
    step.apply(&top);
    assert_eq!(codemap(&top, &["--full"]).code, Some(0));
    let said = |recipe: &str, params: &str| {
        codemap(&top, &["query", "--json", "--recipe", recipe, "--params", params]).err
    };
    let ending = "and aren't in this list, first";
    let calls = said("find-call-sites", "callee=save");
    assert!(
        calls.contains(&format!("3 lines in 2 files have `save` too {ending} docs/B.svelte:4.")),
        "{calls}"
    );
    let calls = said("find-call-sites", "callee=store.save");
    assert!(
        calls.contains(&format!("2 lines in 1 file have `store.save` too {ending} src/A.vue:3.")),
        "{calls}"
    );
    let calls = said("find-call-sites", "callee=saveAll,path_prefix=docs/");
    assert_eq!(calls, "");
    let calls = said("find-call-sites", "callee=store");
    assert_eq!(calls, "");
    let uses = said("find-references", "name=saveAll");
    assert!(
        uses.contains(
            "1 line in 1 file has `saveAll` too and isn't in this list, first src/A.vue:4."
        ),
        "{uses}"
    );
}
