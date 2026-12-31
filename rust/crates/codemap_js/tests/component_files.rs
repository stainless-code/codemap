//! What a component does with the names of its script. Each line of `uses` and
//! `calls` is a row of the index with the place where it stands.

use codemap_js::{Allocator, FileRows, ReferenceKind};

fn read<T>(path: &str, source: &str, ask: impl FnOnce(&FileRows) -> T) -> T {
    let arena = Allocator::new();
    ask(&codemap_js::extract_component_file(&arena, source, path).expect("it can be read"))
}

/// The uses of a name as `line:column`, with `w` for one that writes it.
fn uses(source: &str, name: &str) -> Vec<String> {
    read("src/Shop.vue", source, |rows| {
        let own = rows.references.iter().filter(|one| one.name == name);
        own.map(|one| {
            let write = if one.is_write { "w" } else { "" };
            format!("{}:{}{write}", one.line_start, one.column_start)
        })
        .collect()
    })
}

/// `caller > callee`
fn calls(path: &str, source: &str) -> Vec<String> {
    read(path, source, |rows| {
        rows.calls.iter().map(|one| format!("{} > {}", one.caller_name, one.callee_name)).collect()
    })
}

fn vue(template: &str) -> String {
    format!(
        "<script setup lang=\"ts\">\nimport {{ save }} from './save'\n</script>\n<template>\n{template}\n</template>\n"
    )
}

#[test]
fn a_component_is_a_function_with_the_name_of_its_file() {
    let source = "<script setup>\nimport { load } from './load'\nload()\nconst buy = () => load(1)\n</script>\n\n<template><b @click=\"buy\">{{ load(2) }}</b></template>\n";
    read("src/Shop.vue", source, |rows| {
        let shop = &rows.symbols[0];
        assert_eq!((shop.name, shop.kind.as_str()), ("Shop", "component"));
        assert_eq!((shop.line_start, shop.line_end), (1, 7));
        assert!(shop.is_exported && shop.is_default_export);
        assert_eq!(shop.body_line_count, None, "it isn't a long function");
        let buy = rows.symbols.iter().find(|one| one.name == "buy").unwrap();
        assert_eq!((buy.parent_name, buy.line_start), (Some("Shop"), 4));
        let export = &rows.exports[..];
        assert_eq!(export.len(), 1);
        assert_eq!((export[0].name, export[0].re_export_imported_name), ("default", Some("Shop")));
    });
    assert_eq!(calls("src/Shop.vue", source), ["Shop > load", "buy > load", "Shop > load"]);
}

#[test]
fn a_template_uses_the_names_of_the_script() {
    let found = |template: &str| uses(&vue(template), "save")[1..].to_vec();
    assert_eq!(found("{{ save }}"), ["5:3"]);
    assert_eq!(found("<b @click=\"save\" />"), ["5:11"]);
    assert_eq!(found("<b @click=\"save()\" />"), ["5:11"]);
    assert_eq!(found("<b @click=\"a = 1; save(a)\" />"), ["5:18"]);
    assert_eq!(found("<b v-on=\"{ click: save }\" />"), ["5:18"]);
    assert_eq!(found("<b :title=\"save(1)\" />"), ["5:11"]);
    assert_eq!(found("<b :save />"), ["5:4"]);
    assert_eq!(found("<b :[save]=\"1\" />"), ["5:5"]);
    assert_eq!(found("<b v-model=\"save\" />"), ["5:12", "5:12w"]);
    assert_eq!(found("<b v-if=\"save\" /><b v-else-if=\"!save\" />"), ["5:9", "5:32"]);
    assert_eq!(found("<b ref=\"save\" />"), ["5:8"]);
    assert_eq!(found("<b title=\"save\">save</b>"), [""; 0]);
    // Lines and columns are those of the file, also behind wide letters.
    assert_eq!(found("<b>äö🛒{{\n  save }}</b>"), ["6:2"]);
}

#[test]
fn names_of_a_loop_or_a_slot_hide_those_of_the_script() {
    let scopes = |template: &str| {
        read("src/Shop.vue", &vue(template), |rows| {
            let params: Vec<_> =
                rows.symbols.iter().filter(|one| one.kind.as_str() == "param").collect();
            assert_eq!(params.len(), 1, "{template}");
            let own = rows.references.iter().filter(|one| one.name == "save");
            own.skip(1)
                .map(|one| Some(one.scope_local_id) == params[0].scope_local_id)
                .collect::<Vec<_>>()
        })
    };
    // The list itself, the name of the loop, a use in it and one behind it.
    assert_eq!(
        scopes("<li v-for=\"save in save\">{{ save }}</li>{{ save }}"),
        [false, true, true, false]
    );
    assert_eq!(scopes("<li v-for=\"(save) of 3\" :key=\"save\" />"), [true, true]);
    assert_eq!(
        scopes("<List :a=\"save\" #item=\"{ save }\">{{ save }}</List>"),
        [false, true, true]
    );
}

#[test]
fn a_tag_is_a_use_of_the_component() {
    let source = "<script setup>\nimport MyShop from './MyShop.vue'\nimport { Dialog, draggable, label } from 'ui'\n</script>\n<template>\n<MyShop a=\"1\"></MyShop>\n<my-shop />\n<Dialog/><dialog/><draggable/><label/>\n</template>\n";
    assert_eq!(uses(source, "MyShop"), ["2:7", "6:1", "6:16", "7:1"]);
    assert_eq!(uses(source, "Dialog"), ["3:9", "8:1"]);
    assert_eq!(uses(source, "draggable"), ["3:17", "8:19"]);
    assert_eq!(uses(source, "label"), ["3:28"], "a component can't have the name of an element");
    read("src/Shop.vue", source, |rows| {
        let elements: Vec<_> = rows.jsx_elements.iter().map(|one| one.component_name).collect();
        assert_eq!(elements, ["MyShop", "MyShop", "Dialog", "dialog", "draggable", "label"]);
        assert!(rows.references.iter().any(|one| one.kind == ReferenceKind::Jsx));
    });
}

/// `Form` is a namespace or an object, `Item` a member of it.
#[test]
fn a_tag_with_a_dot_is_code() {
    let source = "<script setup>\nimport * as Form from './form'\n</script>\n<template>\n<Form.Item><Form.sub.Icon /></Form.Item>\n<my-form.Item />\n</template>\n";
    assert_eq!(uses(source, "Form")[1..], ["5:12", "5:1", "5:30"]);
    assert_eq!(uses(source, "Item"), ["5:6", "5:35"]);
    read("src/Shop.vue", source, |rows| {
        let tags = rows.jsx_elements.iter();
        let tags: Vec<_> =
            tags.map(|one| (one.component_name, one.namespace_prefix, one.is_lowercase)).collect();
        assert_eq!(tags[0], ("Form.Item", Some("Form"), false));
        assert_eq!(tags[1], ("Form.sub.Icon", Some("Form.sub"), false));
    });
}

#[test]
fn the_options_api_has_its_own_names() {
    let source = "<script>\nimport { save, load } from './save'\nexport default {\n  methods: { buy() { save() } },\n  created() { load() },\n}\n</script>\n<template><b @click=\"buy\">{{ save }}</b></template>\n";
    assert_eq!(
        calls("src/Shop.vue", source),
        ["Shop > buy", "buy > save", "Shop > created", "created > load"]
    );
    read("src/Shop.vue", source, |rows| {
        let in_template = rows.references.iter().filter(|one| one.line_start == 8);
        assert!(in_template.into_iter().all(|one| one.unindexed_scope_local_id.is_some()));
        assert_eq!(rows.exports.len(), 1);
    });
    let source = "<script>\nimport Cart from './Cart.vue'\nexport default { components: { Cart } }\n</script>\n<template><Cart /></template>\n";
    read("src/Shop.vue", source, |rows| {
        let tag = rows.references.iter().find(|one| one.kind == ReferenceKind::Jsx).unwrap();
        assert_eq!((tag.name, tag.unindexed_scope_local_id), ("Cart", None));
    });
}

#[test]
fn a_component_can_have_type_parameters() {
    let source = "<script setup lang=\"ts\" generic=\"T extends Item, U = T\">\nimport type { Item } from './item'\ndefineProps<{ items: T[] }>()\n</script>\n";
    assert_eq!(uses(source, "Item"), ["2:14", "1:43"]);
    read("src/Shop.vue", source, |rows| {
        let names: Vec<_> = rows.symbols.iter().map(|one| (one.name, one.kind.as_str())).collect();
        assert_eq!(names, [("Shop", "component"), ("T", "type-param"), ("U", "type-param")]);
    });
}

#[test]
fn the_props_of_a_component_have_its_name() {
    let props = |script: &str| {
        read("src/Shop.vue", script, |rows| {
            let own = rows.type_members.iter().filter(|one| one.symbol_name == "Shop");
            own.map(|one| {
                let mark = if one.is_optional { "?" } else { "" };
                format!("{}{mark}: {}", one.name, one.type_text.unwrap_or("-"))
            })
            .collect::<Vec<_>>()
        })
    };
    let setup = |code: &str| props(&format!("<script setup lang=\"ts\">\n{code}\n</script>\n"));
    let both = ["total: number", "open?: boolean"];
    assert_eq!(setup("defineProps<{ total: number; open?: boolean }>()"), both);
    assert_eq!(
        setup(
            "const p = withDefaults(defineProps<{ total: number; open?: boolean }>(), { open: true })"
        ),
        both
    );
    assert_eq!(setup("const { total } = defineProps(['total'])"), ["total?: -"]);
    for named in [
        "interface Props { total: number; open?: boolean }",
        "export type Props = Base & { total: number; open?: boolean }",
    ] {
        assert_eq!(setup(&format!("{named}\nconst p = defineProps<Props>()")), both, "{named}");
    }
    let runtime = ["total: Number", "open?: Boolean"];
    let object = "{ total: { type: Number, required: true }, open: Boolean }";
    assert_eq!(setup(&format!("defineProps({object})")), runtime);
    for code in
        [format!("{{ props: {object} }}"), format!("defineComponent({{ props: {object} }})")]
    {
        assert_eq!(props(&format!("<script>\nexport default {code}\n</script>\n")), runtime);
    }
}

#[test]
fn a_style_uses_names_too() {
    let source = "<script setup>\nconst color = 'red'\nconst size = f(1)\n</script>\n<style scoped>\na { color: v-bind(color); width: v-bind('size.at(2)') }\n</style>\n";
    assert_eq!(uses(source, "color")[1..], ["6:18"]);
    assert_eq!(uses(source, "size")[1..], ["6:41"]);
}

/// What can't be read as a whole keeps the way that only looks at its imports.
#[test]
fn some_files_are_left_to_the_imports() {
    let arena = Allocator::new();
    for source in [
        "<template lang=\"pug\">\ndiv\n</template>",
        "<script src=\"./shop.ts\"></script>",
        "<script lang=\"coffee\">a = 1</script>",
        "<template><b></template>",
        &format!("<template>{}{}</template>", "<b>".repeat(300), "</b>".repeat(300)),
    ] {
        assert!(codemap_js::extract_component_file(&arena, source, "a.vue").is_none(), "{source}");
    }
    assert!(codemap_js::extract_component_file(&arena, "", "a.svelte").is_none());
}

#[test]
fn a_piece_that_nobody_can_read_leaves_the_rest() {
    let source = vue("<b :a=\"1 +\" @click=\"save\" />");
    assert_eq!(uses(&source, "save"), ["2:9", "5:20"]);
    read("src/Shop.vue", &source, |rows| {
        assert_eq!(rows.parse_errors.len(), 1);
        assert_eq!(rows.parse_errors[0].line, 5);
    });
}
