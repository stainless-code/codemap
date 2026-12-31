//! How tools for documentation put a file into a page.

use std::sync::LazyLock;

use regex::Regex;

/// What stands in front of the path, on its line.
static BEFORE: LazyLock<Regex> = LazyLock::new(|| {
    let path = r#"[^\s"'`()<>]*$"#;
    let ways = [
        // VitePress: `<<< @/a.ts#region{2,4} [title]`
        r"^\s*<<<\s*",
        // VuePress: `@[code{1-10} js](../a.js)`
        r"@\[code[^\]]*\]\(",
        // mdBook: `{{#include a.rs:2:10}}`, also `rustdoc_include` and `playground`
        r"\{\{#\w*(?:include|playground|playpen)\s+",
        // MkDocs: `--8<-- "a.ts:4:6"`
        r#"(?:^|[^;-])-+8<-+\s*["']"#,
        // MkDocs, Jekyll and others: `{!a.ts!}`, `{% include "a.ts" %}`
        r"\{!\s*",
        r#"\{%-?\s*include[\w-]*\s+["']?"#,
        // Hugo: `{{% readfile "a.ts" %}}`, `{{< code file="a.ts" >}}`
        r#"\{\{[<%]\s*[\w/-]+\s[^}]*["']"#,
        // Sphinx and MyST: `.. literalinclude:: a.py`, "```{literalinclude} a.py"
        r"^\s*\.\.\s+(?:[\w-]+:)?(?:literal)?include::\s*",
        r"\{(?:literal)?include\}\s*",
        // AsciiDoc: `include::a.ts[]`
        r"^\s*include::",
        // MDX: `{/* @import {X} from "./a.js" */}`, which gives the page its types
        r#"\{/\*\*?\s*@import\b[^"']*\bfrom\s*["']"#,
        // VitePress and VuePress: `<!--@include: ./a.md{3,}-->`; embedme: `<!-- embedme a.ts -->`
        r"<!--\s*(?:@?include:?|embedme)\s*",
        // markdown-magic: `<!-- docs CODE src="./a.js" -->`, `(CODE:src=./a.js)`
        r#"\b(?:CODE|FILE)\b[^>]*\bsrc=["']?"#,
        // Vocs: `// [!include ~/snippets/a.ts:region]`
        r"\[!include\s+",
        // TypeDoc: `{@includeCode ./a.ts#region}`
        r"\{@include(?:Code)?\s+",
        // gatsby-remark-embed-snippet: `embed:a.js`
        r"`embed:",
        // remark-code-import: "```js file=./a.js#L3-L6"
        r#"^\s*(?:```|~~~).*\bfile=["']?(?:<rootDir>/)?"#,
        // Components of a page: `<include>a.ts</include>`, `<Code src="./a.ts" />`
        r"<include\b[^>]*>\s*",
        r#"<[A-Z][\w.]*\s[^<>]*\b(?:src|file|path|source|code)=\{?["'`]"#,
    ];
    let ways = ways.map(|way| format!("(?:{way}{path})"));
    Regex::new(&ways.join("|")).expect("a valid pattern")
});

/// Docsify: `[title](a.js ':include :type=code')`
static BEHIND: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^[^)\n]*\s["']:include"#).expect("a valid pattern"));

/// Whether the page gets this file, whose name is at `at`.
pub(crate) fn is_include(text: &str, at: usize) -> bool {
    let start = text[..at].rfind('\n').map_or(0, |end| end + 1);
    let before = &text[start..at];
    BEFORE.is_match(before) || BEHIND.is_match(&text[at..]) || is_in_block(text, start, before)
}

/// Of MkDocs: names between two lines `--8<--`, each on its own line.
fn is_in_block(text: &str, start: usize, before: &str) -> bool {
    let is_alone = !before.trim_ascii_start().contains(|c: char| c.is_ascii_whitespace());
    is_alone
        && text[..start].split('\n').filter(|line| line.trim_ascii() == "--8<--").count() % 2 == 1
}

/// `component: ./Example.tsx` in the front matter of a page. The page is found by
/// something that reads this, so the path counts from its folder.
pub(crate) fn is_in_front_matter(text: &str, at: usize) -> bool {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"^\s*(?:-\s+)?[\w-]+:\s*["']?\.\.?(?:/[^\s"']*)?$"#).expect("a valid pattern")
    });
    let before = &text[..at];
    let is_inside = before.starts_with("---") && !before[3..].contains("\n---");
    is_inside && ENTRY.is_match(&before[before.rfind('\n').map_or(0, |end| end + 1)..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn front_matter_names_the_file_beside_the_page() {
        let is_named = |text: &str| is_in_front_matter(text, text.find("/A.tsx").unwrap());
        assert!(is_named("---\ntitle: A\ncomponent: ./A.tsx\n---\n"));
        assert!(is_named("---\r\ncomponent: \"../b/A.tsx\"\r\n---\r\n"));
        for text in [
            "---\ntitle: A\n---\ncomponent: ./A.tsx\n",
            "component: ./A.tsx\n",
            "---\ntitle: see ./A.tsx\n---\n",
            "---\ncomponent: src/A.tsx\n---\n",
        ] {
            assert!(!is_named(text), "{text}");
        }
    }

    fn is_included(line: &str) -> bool {
        let text = format!("# Title\n\n{line}\nend");
        is_include(&text, text.find("x.ts").unwrap())
    }

    #[test]
    fn knows_how_tools_include_a_file() {
        for line in [
            "<<< @/docs/snippets/x.ts",
            "<<< ../x.ts#region{1,2 ts:line-numbers} [title]",
            "  <<< @/x.ts{2}",
            "@[code{3-10} js{3}:no-line-numbers](../x.ts)",
            "{{#include src/x.ts:2:10}}",
            "{{#rustdoc_include x.ts:anchor}}",
            "{{#playground x.ts editable}}",
            "--8<-- \"docs/x.ts:4:6\"",
            "--8<--\ndocs/a.ts\ndocs/x.ts\n--8<--",
            "{!docs/x.ts!}",
            "{% include-markdown \"../x.ts\" %}",
            "{% include_relative x.ts %}",
            "{{% readfile \"/x.ts\" %}}",
            "{{< code file=\"src/x.ts\" >}}",
            ".. literalinclude:: ../src/x.ts",
            "```{literalinclude} /src/x.ts",
            "include::../src/x.ts[tag=a]",
            "<!--@include: ./parts/x.ts{3,}-->",
            "<!-- embedme src/x.ts -->",
            "<!-- docs CODE src=\"./src/x.ts\" lines=2-4 -->",
            "<!-- AUTO-GENERATED-CONTENT:START (CODE:src=./src/x.ts) -->",
            "// [!include ~/snippets/x.ts:setup]",
            "{@includeCode ./x.ts#region}",
            "`embed:x.ts`",
            "```js file=./x.ts#L3-L6",
            "```js {1} file=<rootDir>/x.ts",
            "<include lang=\"ts\">./x.ts</include>",
            "<Code lang=\"ts\" src=\"./x.ts\" />",
            "<CodeBlock file={'./x.ts'}>",
            "[title](_media/x.ts ':include :type=code')",
            "{/* @import {Parts} from '../../shared/x.ts' */}",
        ] {
            assert!(is_included(line), "{line}");
        }
    }

    #[test]
    fn a_page_that_only_names_a_file_does_not_include_it() {
        for line in [
            "See `src/x.ts`.",
            "[the code](src/x.ts)",
            "```ts title=\"src/x.ts\"",
            "Run `node src/x.ts` to include it.",
            "// src/x.ts",
            ";--8<-- \"x.ts\"",
            "This includes src/x.ts",
            "<a href=\"src/x.ts\">",
            "--8<--\na.ts\n--8<--\nx.ts",
        ] {
            assert!(!is_included(line), "{line}");
        }
    }
}
