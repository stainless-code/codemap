//! Whether a project gives its packages to others: a command that uploads them, or a
//! README that says how to install them.

use std::sync::LazyLock;

use codemap_project::{Config, Refusal};
use regex::Regex;
use rustc_hash::FxHashSet;

use crate::{LineCounter, read_texts};

/// What the files of a project say about publishing.
#[derive(Debug, Default)]
pub struct Publishing {
    /// The first place with a command that uploads a package, `release.yml:12`.
    pub command: Option<String>,
    /// What a README tells people to install, as [`plain_name`] has it.
    installed: FxHashSet<String>,
}

impl Publishing {
    /// Whether a README says how to install this package.
    pub fn installs(&self, name: &str) -> bool {
        self.installed.contains(&plain_name(name))
    }
}

enum Sign {
    Command(String),
    Install(String),
}

static UPLOAD: LazyLock<Regex> = LazyLock::new(|| {
    let commands =
        r"(?:twine|setup\.py\b.*?) upload\b|\b(?:uv|poetry|flit|hatch|pdm|maturin) publish\b";
    let actions = "gh-action-pypi-publish|python-semantic-release";
    Regex::new(&format!("{commands}|{actions}")).expect("a valid pattern")
});

static INSTALL: LazyLock<Regex> = LazyLock::new(|| {
    let tools = r"(?:pip3?|pipx|uv|conda|mamba|poetry|pdm)";
    let pattern = format!(r"\b(?:{tools} +(?:tool +|pip +)?(?:install|add|run)|uvx) +([^\n`]+)");
    Regex::new(&pattern).expect("a valid pattern")
});

/// `given` are all files that there are, if Git can't list them.
pub fn find_publishing(config: &Config, given: Option<&[String]>) -> Result<Publishing, Refusal> {
    let signs = read_texts(
        config,
        given,
        |path| is_readme(path) || has_commands(path),
        |text, path| if is_readme(path) { installs_in(text) } else { uploads_in(text, path) },
    )?;
    let mut publishing = Publishing::default();
    for sign in signs {
        match sign {
            Sign::Install(name) => {
                publishing.installed.insert(name);
            }
            Sign::Command(place) => {
                publishing.command.get_or_insert(place);
            }
        }
    }
    Ok(publishing)
}

fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn is_readme(path: &str) -> bool {
    name_of(path).get(..6).is_some_and(|start| start.eq_ignore_ascii_case("readme"))
}

/// Workflows, scripts and build files, and the notes on how to make a release.
fn has_commands(path: &str) -> bool {
    let name = name_of(path).to_ascii_lowercase();
    let ending = name.rsplit_once('.').map_or("", |(_, ending)| ending);
    match ending {
        "yml" | "yaml" | "sh" | "bash" | "fish" | "ps1" | "bat" | "ini" | "cfg" | "toml" | "mk" => {
            true
        }
        "py" => is_about_releases(&name) || matches!(&*name, "noxfile.py" | "tasks.py"),
        "md" | "rst" | "txt" => is_about_releases(&name) || name.starts_with("contributing"),
        _ => matches!(&*name, "makefile" | "justfile" | "jenkinsfile" | "release"),
    }
}

/// `release.md`, `releases.py`, `RELEASING.rst`
fn is_about_releases(name: &str) -> bool {
    name.contains("release") || name.contains("releasing")
}

fn uploads_in(text: &str, path: &str) -> Vec<Sign> {
    let place = UPLOAD.find(text).map(|found| {
        let line = LineCounter { text, line: 1, start: 0 }.at(found.start());
        Sign::Command(format!("{path}:{line}"))
    });
    place.into_iter().collect()
}

/// `shop` in `pip install -U "shop[web]>=2"`
fn installs_in(text: &str) -> Vec<Sign> {
    let mut names = Vec::new();
    for found in INSTALL.captures_iter(text) {
        for word in found[1].split([' ', '`', '"', '\'', ',', ';', '<', ')']) {
            let end = word.find(['[', '=', '>', '~', '!', '@']).unwrap_or(word.len());
            let name = &word[..end];
            if name.starts_with(|c: char| c.is_ascii_alphanumeric()) && !name.contains('/') {
                names.push(Sign::Install(plain_name(name)));
            }
        }
    }
    names
}

/// `zope-interface` for `Zope.Interface`, because PyPI takes them for the same.
/// <https://packaging.python.org/en/latest/specifications/name-normalization/>
fn plain_name(name: &str) -> String {
    let mut plain = String::with_capacity(name.len());
    for part in name.split(['-', '_', '.']).filter(|part| !part.is_empty()) {
        if !plain.is_empty() {
            plain.push('-');
        }
        plain.push_str(&part.to_ascii_lowercase());
    }
    plain
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_readme_names_what_it_installs() {
        let names = |text: &str| -> Vec<String> {
            let signs = installs_in(text).into_iter();
            signs
                .filter_map(|sign| match sign {
                    Sign::Install(name) => Some(name),
                    Sign::Command(_) => None,
                })
                .collect()
        };
        assert_eq!(names("$ python -m pip install -U \"Zope.Shop[web]>=2\"\n"), ["zope-shop"]);
        assert_eq!(names("Run `uvx shop`, or `pipx install shop`."), ["shop", "shop"]);
        assert_eq!(names("uv add shop --dev"), ["shop"]);
        assert_eq!(names("pip install -r requirements/dev.txt\npip install -e ."), [""; 0]);
    }

    #[test]
    fn a_command_uploads_a_package() {
        let is_upload = |text: &str| !uploads_in(text, "ci.yml").is_empty();
        assert!(is_upload("run: python -m twine upload dist/*"));
        assert!(is_upload("uses: pypa/gh-action-pypi-publish@release/v1"));
        assert!(is_upload("python setup.py sdist upload -r pypi"));
        assert!(is_upload("- run: uv publish --index internal"));
        assert!(!is_upload("run: npm publish"));
        assert!(!is_upload("uses: actions/upload-artifact@v5"));
    }
}
