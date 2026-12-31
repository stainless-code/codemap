//! A path in a string of code: whether the code loads the file, or only has its
//! name.

use std::sync::LazyLock;

use codemap_text::js;
use regex::Regex;

/// How far before the path a call can start.
const LONGEST_CALL: usize = 240;

/// Whether nobody can tell what the code does with the path at `at`.
pub(crate) fn is_only_a_name(text: &str, at: usize, named_in: &str) -> bool {
    !is_config(named_in) && !is_loaded(text, at)
}

/// A tool loads what stands there, as in `setupFiles: ["./test/setup.ts"]`.
fn is_config(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let is_hidden = path.split('/').any(|part| part.starts_with('.'));
    is_hidden
        || name.contains(".config.")
        || name.contains(".workspace.")
        || name.to_ascii_lowercase().starts_with("gulpfile.")
}

fn is_loaded(text: &str, at: usize) -> bool {
    static LOADS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?x)
            \b(?: require\.resolve | import\.meta\.(?:resolve|dirname|url) | __dirname
              | fork | spawn(?:Sync)? | exec(?:File)?(?:Sync)? | Worker | SharedWorker
              | (?:import|require)Actual | importMock | (?:do|un)?[mM]ock
              | addPlugin | loadChildren | register )\b
            [^;]* $
            | \b(?: from | import | src\s*= )\s* ["'`\\] [^"'`;]* $
            | \b\w* (?: import | Import | load | Load | require | Require ) \w* \s* \( [^;]* $"#,
        )
        .expect("a valid pattern")
    });
    let start = text.floor_char_boundary(at.saturating_sub(LONGEST_CALL));
    if LOADS.is_match(&text[start..at]) {
        return true;
    }
    // `new URL("./worker.ts", import.meta.url)`
    let line = text[at..].split('\n').take(2).collect::<Vec<_>>().join(" ");
    let behind = line.find(['"', '\'', '`']).map_or("", |end| &line[end + 1..]);
    let behind = &behind[js::spaces(behind)..];
    behind.starts_with(',') && behind[1..].trim_ascii_start().starts_with("import.meta.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_loads_some_paths_and_only_has_others() {
        let is_name =
            |text: &str, named_in| is_only_a_name(text, text.find("/a.ts").unwrap(), named_in);
        for text in [
            r#"new Worker(new URL("./a.ts", import.meta.url))"#,
            "new URL(\n  './a.ts',\n  import.meta.url,\n)",
            r#"fork(join(root, "src/a.ts"))"#,
            r#"spawn("node", ["src/a.ts"])"#,
            r#"path.join(__dirname, "../src/a.ts")"#,
            r#"require.resolve("./a.ts")"#,
            r#"vi.mock("./a.ts")"#,
            r#"import a from "@site/src/a.ts";"#,
            r#"await server.ssrLoadModule("/src/a.ts")"#,
            r#"'<script type="module" src="/src/a.ts"></script>'"#,
        ] {
            assert!(!is_name(text, "src/b.ts"), "{text}");
        }
        for text in [
            r#"const files = ["src/a.ts"];"#,
            r#"fork(x); const file = "src/a.ts";"#,
            r#"expect(path).toBe("src/a.ts")"#,
        ] {
            assert!(is_name(text, "src/b.ts"), "{text}");
        }
        for named_in in ["vite.config.ts", ".storybook/main.ts", "gulpfile.js"] {
            assert!(!is_name(r#"input: ["src/a.ts"]"#, named_in), "{named_in}");
        }
    }
}
