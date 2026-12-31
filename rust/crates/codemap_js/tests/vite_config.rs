//! Which aliases a `vite.config.ts` says in so many words.

use codemap_js::vite_aliases;

fn aliases(config: &str) -> Vec<String> {
    let found = vite_aliases("vite.config.ts", config);
    found.iter().map(|alias| format!("{} -> {}", alias.name, alias.place)).collect()
}

fn aliases_of(alias: &str) -> Vec<String> {
    aliases(&format!("export default defineConfig({{ resolve: {{ alias: {alias} }} }})"))
}

#[test]
fn a_place_that_is_written_down_counts() {
    for place in [
        "path.resolve(__dirname, 'src')",
        "path.resolve(__dirname, './src')",
        "resolve(import.meta.dirname, `src`)",
        "fileURLToPath(new URL('./src', import.meta.url))",
        "fileURLToPath( new URL('src', import.meta.url) ) as string",
        "'/src'",
    ] {
        for alias in
            [format!("{{ '@': {place} }}"), format!("[{{ find: '@', replacement: {place} }}]")]
        {
            let found = aliases_of(&alias);
            assert!(
                matches!(&*found, [one] if one == "@ -> src" || one == "@ -> ./src"),
                "{alias}: {found:?}"
            );
        }
    }
    let several = "{ '@': '/src', assets: path.resolve(__dirname, 'src', 'assets') }";
    assert_eq!(aliases_of(several), ["@ -> src", "assets -> src/assets"]);
}

/// Each beside one that is known, which still counts.
#[test]
fn what_only_a_run_would_tell_stays_open() {
    for open in [
        "'~': root",
        "'~': path.resolve(root, 'src')",
        "'~': path.resolve(__dirname, name)",
        "'~': path.resolve(__dirname, '/src')",
        "'~': path.resolve('src')",
        "'~': `${root}/src`",
        "'~': './src'",
        "'~': new URL('./src', import.meta.url).pathname",
        "'~': fileURLToPath(new URL('./src', base))",
        "lodash: 'lodash-es'",
        "[name]: '/src'",
        "...others",
    ] {
        assert_eq!(aliases_of(&format!("{{ {open}, '@': '/src' }}")), ["@ -> src"], "{open}");
    }
    assert_eq!(
        aliases_of(
            "[{ find: /^@/, replacement: '/a' }, other, { find: '@', replacement: '/src' }]"
        ),
        ["@ -> src"]
    );
    assert_eq!(aliases_of("aliases"), [""; 0]);
}

#[test]
fn the_config_can_be_made_by_a_function() {
    let config = "{ plugins: [vue()], resolve: { alias: { '@': '/src' } } }";
    for code in [
        format!("export default {config}"),
        format!("export default {config} satisfies UserConfig"),
        format!("export default defineConfig(({{ mode }}) => ({config}))"),
        format!(
            "export default defineConfig(async () => {{ const a = () => {{ return 1 }}; return {config} }})"
        ),
        format!("export default function () {{ return {config} }}"),
        format!("const config = {config}\nexport default config"),
        format!("const config = defineConfig({config})\nexport default config"),
    ] {
        assert_eq!(aliases(&code), ["@ -> src"], "{code}");
    }
    for code in [
        format!("export default mergeConfig(base, {config})"),
        format!(
            "export default defineConfig(({{ mode }}) => {{ if (mode) return {{}}; return {config} }})"
        ),
        format!("export default defineConfig({{ test: {config} }})"),
        "const a = b, b = a // alias\nexport default a".to_owned(),
        format!("export default {config} }}"),
        "// alias".to_owned(),
    ] {
        assert_eq!(aliases(&code), [""; 0], "{code}");
    }
}

/// `/src` starts at `root`, and `__dirname` can be anything if the file makes it.
#[test]
fn what_a_place_starts_from_has_to_be_known() {
    let with = |before: &str, more: &str, place: &str| {
        aliases(&format!(
            "{before}\nexport default {{ {more} resolve: {{ alias: {{ '@': {place} }} }} }}"
        ))
    };
    let beside = "path.resolve(__dirname, 'src')";
    assert_eq!(with("", "root: 'web',", "'/src'"), [""; 0]);
    assert_eq!(with("", "root: 'web',", beside), ["@ -> src"]);
    for own in [
        "const __dirname = path.dirname(fileURLToPath(import.meta.url))",
        "const __dirname = dirname(fileURLToPath(import.meta.url));",
        "const __dirname = fileURLToPath(new URL('.', import.meta.url))",
    ] {
        assert_eq!(with(own, "", beside), ["@ -> src"], "{own}");
    }
    assert_eq!(with("const __dirname = process.cwd()", "", beside), [""; 0]);
}

/// Such a config can't run. Whoever writes one is in the middle of an edit.
#[test]
fn names_that_lead_to_themselves_end() {
    for config in [
        "const a = () => a;\nexport default a;",
        "const a = defineConfig(() => b);\nconst b = defineConfig(() => a);\nexport default a;",
        "const __dirname = path.resolve(__dirname, '.');\nexport default { resolve: { alias: { '@': path.resolve(__dirname, 'src') } } };",
    ] {
        assert_eq!(vite_aliases("vite.config.ts", &format!("// alias\n{config}")), []);
    }
}
