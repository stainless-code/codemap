/// Whether the ending says so. A script can have none, see [`runs_python`].
pub fn has_python_ending(path: &str) -> bool {
    matches!(path.rsplit_once('.'), Some((_, "py" | "pyi")))
}

/// The same for Go.
pub fn has_go_ending(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ending)| ending.eq_ignore_ascii_case("go"))
}

/// Files that say where the packages of a project in Python are, or that somebody
/// starts from their own folder.
const PYTHON_MANIFESTS: [&str; 6] =
    ["pyproject.toml", "setup.py", "setup.cfg", "pytest.ini", "tox.ini", "manage.py"];

/// Whether a file has one of the names that decide where imports in Python lead.
pub fn is_python_manifest(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(|name| PYTHON_MANIFESTS.contains(&name))
        || is_python_settings(path)
}

/// The settings of a Django project, and what a server starts. They run before the rest,
/// so a folder that they add to `sys.path` counts for all files.
pub fn is_python_settings(path: &str) -> bool {
    let mut parts = path.rsplit('/');
    matches!(parts.next(), Some("settings.py" | "wsgi.py" | "asgi.py"))
        || has_python_ending(path) && parts.next() == Some("settings")
}

/// Whether a file has one of the names that decide where imports in Go lead.
pub fn is_go_manifest(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(|name| matches!(name, "go.mod" | "go.work"))
}

/// Deno reads the first one that is there.
pub const DENO_CONFIGS: [&str; 2] = ["deno.json", "deno.jsonc"];

/// Whether a file says where imports lead in a project of Deno. An
/// `import_map.json` can have any name, and this is the usual one.
pub fn is_deno_config(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .is_some_and(|name| DENO_CONFIGS.contains(&name) || name == "import_map.json")
}

/// Vite reads the first one that is there.
/// <https://vite.dev/config/>
pub const VITE_CONFIGS: [&str; 6] = [
    "vite.config.js",
    "vite.config.mjs",
    "vite.config.ts",
    "vite.config.cjs",
    "vite.config.mts",
    "vite.config.cts",
];

/// Whether the first line of a file starts it with Python: `#!/usr/bin/env
/// python3`, `#!/usr/bin/python -u`.
pub fn runs_python(first_line: &str) -> bool {
    let Some(command) = first_line.strip_prefix("#!") else { return false };
    let mut words = command.split_ascii_whitespace();
    let program = |word: &str| word.rsplit('/').next().unwrap_or(word).to_owned();
    let mut name = words.next().map_or_else(String::new, program);
    if name == "env" {
        name =
            words.find(|word| !word.starts_with('-') && !word.contains('=')).map_or(name, program);
    }
    let version = name.strip_prefix("python").or_else(|| name.strip_prefix("pypy"));
    version.is_some_and(|version| version.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.'))
}
