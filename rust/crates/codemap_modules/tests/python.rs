//! Where an import of Python leads. The answers come from Python itself, as far
//! as it can say: `import json` beside each form of a `json` of one's own was
//! run in a script, with `-m`, from an installed `src/` and as pytest does it.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_modules::{PythonModules, Target};
use tempfile::TempDir;

struct Project {
    folder: TempDir,
}

impl Project {
    /// With files that hold nothing, or `path: text`.
    fn new(files: &[&str]) -> Self {
        let project = Self { folder: tempfile::tempdir().unwrap() };
        for file in files {
            let (path, text) = file.split_once(": ").unwrap_or((file, ""));
            let path = project.folder.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        project
    }

    /// The path of the file, or what else it is.
    fn target(&self, manifests: &[&str], file: &str, module: &str) -> String {
        let manifests: Vec<String> = manifests.iter().map(|&path| path.to_owned()).collect();
        match PythonModules::new(self.folder.path(), &manifests).find(file, module) {
            Target::File(path) => path,
            Target::Folder => "a folder".to_owned(),
            Target::StandardLibrary => "the library".to_owned(),
            Target::Package => "a package".to_owned(),
            Target::Missing => "missing".to_owned(),
        }
    }

    #[track_caller]
    fn assert_all(&self, manifests: &[&str], expected: &[(&str, &str, &str)]) {
        let wrong: Vec<String> = expected
            .iter()
            .map(|&(file, module, target)| {
                (file, module, target, self.target(manifests, file, module))
            })
            .filter(|(_, _, target, found)| target != found)
            .map(|(file, module, target, found)| {
                format!("`{module}` in {file}: {found} instead of {target}")
            })
            .collect();
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }
}

#[test]
fn a_module_with_the_name_of_its_package_does_not_hide_it() {
    // As in Poetry, whose package has no `__init__.py`.
    let project = Project::new(&["pyproject.toml", "src/shop/shop.py", "src/shop/cart/item.py"]);
    project.assert_all(
        &["pyproject.toml"],
        &[
            ("src/shop/shop.py", "shop.cart.item", "src/shop/cart/item.py"),
            ("src/shop/shop.py", "shop.shop", "src/shop/shop.py"),
            ("src/shop/cart/item.py", "shop.shop", "src/shop/shop.py"),
            ("src/shop/shop.py", "shop.nothing", "missing"),
        ],
    );
}

#[test]
fn a_relative_import_counts_from_its_folder() {
    let project = Project::new(&[
        "app/__init__.py",
        "app/main.py",
        "app/models/__init__.py",
        "app/models/user.py",
        "app/views.py",
        "app/data/plain.py",
    ]);
    project.assert_all(
        &[],
        &[
            ("app/main.py", ".views", "app/views.py"),
            ("app/main.py", ".", "app/__init__.py"),
            ("app/main.py", ".models", "app/models/__init__.py"),
            ("app/main.py", ".models.user", "app/models/user.py"),
            ("app/main.py", ".data", "a folder"),
            ("app/main.py", ".data.plain", "app/data/plain.py"),
            ("app/main.py", ".gone", "missing"),
            ("app/models/__init__.py", ".user", "app/models/user.py"),
            ("app/models/user.py", ".", "app/models/__init__.py"),
            ("app/models/user.py", "..views", "app/views.py"),
            ("app/models/user.py", "..", "app/__init__.py"),
            ("app/models/user.py", "....views", "missing"),
        ],
    );
}

#[test]
fn a_module_and_a_package_can_have_one_name() {
    let project = Project::new(&[
        "both/__init__.py",
        "both.py",
        "folder/inner.py",
        "folder.py",
        "typed.py",
        "typed.pyi",
        "stub.pyi",
        "stubs/__init__.pyi",
        "stubs/real.py",
        "use.py",
    ]);
    project.assert_all(
        &[],
        &[
            // The package goes before the module, and the module before a folder.
            ("use.py", "both", "both/__init__.py"),
            ("use.py", "folder", "folder.py"),
            ("use.py", "folder.inner", "missing"),
            // Python never reads a `.pyi`, so it counts only alone.
            ("use.py", "typed", "typed.py"),
            ("use.py", "stub", "stub.pyi"),
            ("use.py", "stubs", "stubs/__init__.pyi"),
            ("use.py", "stubs.real", "stubs/real.py"),
        ],
    );
}

#[test]
fn a_package_is_found_from_the_folder_around_it() {
    let project = Project::new(&[
        "backend/shop/__init__.py",
        "backend/shop/cart.py",
        "backend/shop/tests/__init__.py",
        "backend/shop/tests/test_cart.py",
        "backend/tool.py",
        "scripts/helper.py",
        "scripts/run.py",
    ]);
    project.assert_all(
        &[],
        &[
            ("backend/shop/tests/test_cart.py", "shop.cart", "backend/shop/cart.py"),
            ("backend/shop/cart.py", "tool", "backend/tool.py"),
            ("scripts/run.py", "helper", "scripts/helper.py"),
            // A file in a package doesn't see the ones beside it.
            ("backend/shop/cart.py", "tests", "a package"),
            ("scripts/run.py", "requests", "a package"),
            ("scripts/run.py", "requests.adapters", "a package"),
            ("scripts/run.py", "helper.gone", "missing"),
        ],
    );
}

#[test]
fn a_manifest_says_where_the_packages_are() {
    for (manifest, text) in [
        // Without a word about it, a folder `src` counts.
        ("pyproject.toml", "[project]\nname = 'shop'"),
        ("pyproject.toml", "this is no TOML ["),
        ("setup.py", "from setuptools import setup\nsetup()"),
        ("setup.cfg", "[metadata]\nname = shop"),
    ] {
        let manifest_with_text = format!("{manifest}: {text}");
        let project =
            Project::new(&[&manifest_with_text, "src/shop/__init__.py", "tests/test_shop.py"]);
        project.assert_all(&[manifest], &[("tests/test_shop.py", "shop", "src/shop/__init__.py")]);
    }
    for (manifest, text) in [
        ("pyproject.toml", "[tool.setuptools.package-dir]\n'' = 'lib'"),
        ("pyproject.toml", "[tool.setuptools.packages.find]\nwhere = ['lib']"),
        ("pyproject.toml", "[tool.hatch.build.targets.wheel]\npackages = ['lib/shop']"),
        ("pyproject.toml", "[tool.hatch.build.targets.wheel.sources]\n'lib' = ''"),
        ("pyproject.toml", "[tool.hatch.build.targets.wheel]\nsources = ['lib']"),
        ("pyproject.toml", "[tool.poetry]\npackages = [{ include = 'shop', from = 'lib' }]"),
        ("pyproject.toml", "[tool.pdm.build]\npackage-dir = 'lib'"),
        ("pyproject.toml", "[tool.uv.build-backend]\nmodule-root = 'lib'"),
        ("pyproject.toml", "[tool.maturin]\npython-source = 'lib'"),
        ("pyproject.toml", "[tool.pytest.ini_options]\npythonpath = ['.', 'lib']"),
        ("pyproject.toml", "[tool.pytest.ini_options]\npythonpath = 'lib'"),
        ("setup.py", "setup(package_dir={'': 'lib'}, packages=find_packages('lib'))"),
        ("setup.py", "setup(packages=find_packages(where=\"lib\"))"),
        ("setup.cfg", "[options]\npackage_dir =\n    = lib"),
        ("setup.cfg", "[options.packages.find]\nwhere = lib"),
        ("setup.cfg", "[tool:pytest]\npythonpath = lib"),
        ("pytest.ini", "[pytest]\npythonpath = . lib"),
    ] {
        let manifest_with_text = format!("{manifest}: {text}");
        let project =
            Project::new(&[&manifest_with_text, "lib/shop/__init__.py", "tests/test_shop.py"]);
        project.assert_all(&[manifest], &[("tests/test_shop.py", "shop", "lib/shop/__init__.py")]);
    }
}

#[test]
fn packages_of_one_repository_see_each_other() {
    let project = Project::new(&[
        "api/pyproject.toml",
        "api/src/tele/trace/__init__.py",
        "api/src/tele/util/re.py",
        "api/tests/test_trace.py",
        "sdk/pyproject.toml",
        "sdk/src/tele/sdk/trace.py",
        "sdk/src/tele/json/__init__.py",
        "sdk/src/tele/encoder/__init__.py",
        "sdk/tests/test_trace.py",
        "sdk/tests/util.py",
        "flat/pyproject.toml",
        "flat/plugin/__init__.py",
    ]);
    // `tele` has no __init__.py, so all folders with that name are one package.
    project.assert_all(
        &["api/pyproject.toml", "sdk/pyproject.toml", "flat/pyproject.toml"],
        &[
            ("sdk/src/tele/sdk/trace.py", "tele.trace", "api/src/tele/trace/__init__.py"),
            ("sdk/src/tele/sdk/trace.py", "tele.util.re", "api/src/tele/util/re.py"),
            ("api/tests/test_trace.py", "tele.sdk.trace", "sdk/src/tele/sdk/trace.py"),
            ("api/tests/test_trace.py", "tele", "a folder"),
            ("api/tests/test_trace.py", "tele.gone", "missing"),
            ("api/tests/test_trace.py", "plugin", "flat/plugin/__init__.py"),
            // The own folder of a test goes first.
            ("sdk/tests/test_trace.py", "util", "sdk/tests/util.py"),
            // Python starts in none of the folders inside of `src`.
            ("sdk/src/tele/encoder/__init__.py", "json", "the library"),
            ("sdk/src/tele/encoder/__init__.py", "encoder", "a package"),
        ],
    );
}

#[test]
fn only_code_where_python_starts_hides_the_library() {
    for (form, module, script) in [
        ("json.py", "json", "json.py"),
        ("json/__init__.py", "json", "json/__init__.py"),
        ("json/inner.py", "json", "the library"),
        // Python has loaded these before it looks into any folder.
        ("os.py", "os", "the library"),
        ("time.py", "time", "the library"),
        ("os/__init__.py", "os.path", "the library"),
    ] {
        let in_src = format!("src/{form}");
        let in_folder = format!("scripts/{form}");
        let beside_package = format!("app/{form}");
        let project = Project::new(&[
            form,
            &in_src,
            &in_folder,
            &beside_package,
            "scripts/run.py",
            "app/__init__.py",
            "app/main.py",
            "src/shop/__init__.py",
            "pyproject.toml",
        ]);
        let beside =
            if script == "the library" { script.to_owned() } else { format!("scripts/{form}") };
        project.assert_all(
            &["pyproject.toml"],
            &[
                ("scripts/run.py", module, &beside),
                // It is found from the root of the project, where `app` is.
                ("app/main.py", module, script),
                ("src/shop/__init__.py", module, "the library"),
            ],
        );
    }
}
