//! Commands that name a file and don't run it: `eslint src/a.ts`.

use codemap_text::js;

/// They start the program behind them.
const RUNNERS: [&str; 16] = [
    "npx",
    "bunx",
    "pnpx",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "deno",
    "exec",
    "dlx",
    "run",
    "RUN",
    "x",
    "sudo",
    "time",
    "cross-env",
];

const CHECKERS: [&str; 13] = [
    "biome",
    "cspell",
    "dprint",
    "eslint",
    "eslint_d",
    "jscpd",
    "oxfmt",
    "oxlint",
    "prettier",
    "standard",
    "stylelint",
    "tslint",
    "xo",
];

const MOVERS: [&str; 3] = ["echo", "git", "rm"];

/// These write JavaScript, unless they are told not to.
const COMPILERS: [&str; 3] = ["tsc", "tsgo", "vue-tsc"];

/// A checker does run what stands behind these.
const LOADS: [&str; 8] =
    ["--config", "--format", "--formatter", "--parser", "--plugin", "--rulesdir", "-c", "-f"];

/// These run the file behind them.
const INTERPRETERS: [&str; 22] = [
    "artillery",
    "babel-node",
    "bash",
    "electron",
    "esno",
    "jiti",
    "k6",
    "node",
    "nodemon",
    "python",
    "python3",
    "sh",
    "swc-node",
    "ts-node",
    "ts-node-dev",
    "ts-node-esm",
    "tsm",
    "tsx",
    "uv",
    "vite-node",
    "zsh",
    "zx",
];

/// Whether a document tells its readers to run the file at `at`:
/// `$ node scripts/a.js`.
pub(crate) fn runs(text: &str, at: usize, named_in: &str) -> bool {
    let (before, _) = command_around(text, at, named_in);
    let mut words: Vec<&str> = before.split(js::is_space).filter(|word| !word.is_empty()).collect();
    if !before.ends_with(js::is_space) {
        // The start of the name itself.
        words.pop();
    }
    let is_before = |word: &&str| matches!(*word, "$" | ">" | "%") || stands_before_a_program(word);
    match words.iter().find(|word| !is_before(word)) {
        Some(program) => {
            let option = words.last().copied().unwrap_or_default();
            INTERPRETERS.contains(program) && !is_watched(program, option)
        }
        None => words.iter().any(|word| matches!(*word, "bun" | "deno" | "bunx" | "npx")),
    }
}

/// Whether nodemon only watches what stands behind this option.
pub(crate) fn is_watched(program: &str, option: &str) -> bool {
    program == "nodemon" && matches!(option, "--watch" | "-w" | "--ignore" | "-i")
}

/// Whether the name at `at` stands in a command that doesn't run the file.
pub(crate) fn only_looks(text: &str, at: usize, named_in: &str) -> bool {
    let (before, behind) = command_around(text, at, named_in);
    let mut words = before.split(js::is_space).map(unquoted).filter(|word| !word.is_empty());
    let Some(program) = words.find(|word| !stands_before_a_program(word)) else {
        return false;
    };
    let program = program.rsplit('/').next().unwrap_or(program);
    if COMPILERS.contains(&program) {
        let mut all = before.split(js::is_space).chain(behind.split(js::is_space));
        return all.any(|word| unquoted(word) == "--noEmit");
    }
    if MOVERS.contains(&program) {
        return true;
    }
    // The last word is the start of the name itself.
    let is_name_complete = before.ends_with(js::is_space);
    let words: Vec<&str> = words.collect();
    let (name, options) = match &*words {
        [options @ .., name] if !is_name_complete => (*name, options),
        options => ("", options),
    };
    let option = options.last().copied().unwrap_or_default();
    is_watched(program, option)
        || CHECKERS.contains(&program) && !name.starts_with('-') && !LOADS.contains(&option)
}

/// The command that the name at `at` is a part of: up to the name, and from it.
fn command_around<'t>(text: &'t str, at: usize, named_in: &str) -> (&'t str, &'t str) {
    let start = text[..at].rfind('\n').map_or(0, |end| end + 1);
    let end = text[at..].find('\n').map_or(text.len(), |end| at + end);
    let (mut before, mut behind) = (&text[start..at], &text[at..end]);
    if [".json", ".toml"].iter().any(|ending| named_in.ends_with(ending)) {
        let quote = |text: &str| {
            text.match_indices('"').map(|(at, _)| at).find(|at| !text[..*at].ends_with('\\'))
        };
        while let Some(at) = quote(before) {
            before = &before[at + 1..];
        }
        behind = &behind[..quote(behind).unwrap_or(behind.len())];
    }
    let is_end = |c| matches!(c, '&' | '|' | ';' | '(' | ')' | '`');
    (before.rsplit(is_end).next().unwrap_or(before), behind.split(is_end).next().unwrap_or(behind))
}

/// `run:`, `-`, `NODE_ENV=test`, `npx` and `--yes`
fn stands_before_a_program(word: &str) -> bool {
    word.starts_with('-') || word.ends_with(':') || word.contains('=') || RUNNERS.contains(&word)
}

fn unquoted(word: &str) -> &str {
    word.trim_matches(['"', '\'', '\\', '@'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_document_tells_what_to_run() {
        let is_run = |text: &str| runs(text, text.find("/a.").unwrap(), "README.md");
        for text in [
            "node scripts/a.js",
            "$ NODE_ENV=test npx tsx ./scripts/a.ts --all",
            "Start it with `bun scripts/a.ts`.",
            "- `deno run -A scripts/a.ts`",
            "URL=https://example.com k6 run load/a.js",
            "cd x && node scripts/a.js",
        ] {
            assert!(is_run(text), "{text}");
        }
        for text in [
            "The script scripts/a.js is run by node.",
            "- scripts/a.js",
            "`scripts/a.js`",
            "npx eslint scripts/a.js",
            "node_modules/x/a.js",
            "On a node scripts/a.js does nothing",
        ] {
            assert!(!is_run(text), "{text}");
        }
    }

    fn is_only_looked_at(text: &str, named_in: &str) -> bool {
        only_looks(text, text.find("a.ts").unwrap(), named_in)
    }

    #[test]
    fn a_checker_does_not_run_what_it_reads() {
        for (text, named_in) in [
            (r#""lint": "eslint src/a.ts","#, "package.json"),
            (r#""lint": "npx --yes eslint . \"src/a.ts\"","#, "package.json"),
            (r#""lint": "node x.js && CI=1 prettier --check src/a.ts","#, "package.json"),
            (r#"{"a":"node b.js","types":"tsc src/a.ts --noEmit"}"#, "package.json"),
            ("lint = \"biome check src/a.ts\"", "mise.toml"),
            ("      - run: pnpm exec eslint 'src/a.ts'", "ci.yml"),
            ("lint:\n  @eslint a.ts", "justfile"),
            ("RUN rm -f src/a.ts", "Dockerfile"),
            ("./node_modules/.bin/eslint src/a.ts", "check.sh"),
            ("git add -f src/a.ts", "release.sh"),
        ] {
            assert!(is_only_looked_at(text, named_in), "{text}");
        }
    }

    #[test]
    fn other_commands_use_the_file() {
        for (text, named_in) in [
            (r#""build": "tsc src/a.ts --outDir dist","#, "package.json"),
            (r#""lint": "eslint --config tools/a.ts src","#, "package.json"),
            (r#""lint": "eslint --config=tools/a.ts src","#, "package.json"),
            (r#""lint": "eslint src && node src/a.ts","#, "package.json"),
            (r#""lint": "prettier --check $(node src/a.ts)","#, "package.json"),
            (r#"{"eslint": "src/a.ts"}"#, "package.json"),
            ("eslint: src/a.ts", "ci.yml"),
            ("cp src/a.ts dist", "build.sh"),
            ("bun src/a.ts", "build.sh"),
            ("eslint src\nsrc/a.ts", "build.sh"),
            ("src/a.ts", "build.sh"),
        ] {
            assert!(!is_only_looked_at(text, named_in), "{text}");
        }
    }
}
