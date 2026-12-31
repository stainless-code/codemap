//! An export comes and goes, and calls lead to it that name it in no import:
//! somebody hands on the module as a whole.

use super::{Project, Way, each_at_once, open};

const LIB: &str = "export const other = 1;";
const WITH_MORE: &str = "export const other = 1;
export class Data { run() {} }
export const data = new Data();
export function id() {}";

/// The rest of the project. Neither barrel passes a new name on to `index.ts`.
const AROUND: &[(&str, &str)] = &[
    ("index.ts", "export { other } from \"./lib\";\nexport { api } from \"./api\";"),
    ("star.ts", "export * from \"./lib\";"),
    ("named.ts", "export { data as info, id as key } from \"./lib\";"),
];

/// What `api.ts` has, and how its importers write the two new names.
const HANDED_ON: &[(&str, [&str; 2])] = &[
    (
        "import * as lib from \"./lib\";\nexport const api = { lib };",
        ["api.lib.data", "api.lib.id"],
    ),
    ("import * as lib from \"./lib\";\nexport const api = lib;", ["api.data", "api.id"]),
    (
        "import * as lib from \"./lib\";\nexport function api() { return lib; }",
        ["api().data", "api().id"],
    ),
    (
        "import * as lib from \"./lib\";\nclass Api { lib = lib; }\nexport const api = new Api();",
        ["api.lib.data", "api.lib.id"],
    ),
    ("export const api = await import(\"./lib\");", ["api.data", "api.id"]),
    (
        "const load = () => import(\"./lib\");\nexport const api = await load();",
        ["api.data", "api.id"],
    ),
    (
        "import * as lib from \"./star\";\nexport const api = { lib };",
        ["api.lib.data", "api.lib.id"],
    ),
    (
        "import * as lib from \"./named\";\nexport const api = { lib };",
        ["api.lib.info", "api.lib.key"],
    ),
];

const FOUND: &str = "SELECT count(*) FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id
    WHERE c.file_path LIKE 'use%' AND s.file_path LIKE '%lib.%' AND s.kind <> 'class'";

/// Lets the names come and go. At least one call has to follow them.
fn come_and_go(files: &[(&str, &str)], [path, without, with]: [&str; 3]) {
    let project = Project::empty();
    for (path, text) in files {
        project.write(path, text);
    }
    project.write(path, without);
    project.run(Way::Update);
    for text in [with, without] {
        project.write(path, text);
        project.update(&[path]);
        let after = format!("{files:#?}\nwith {text}");
        project.assert_is_like_new(&after);
        let found: u32 = open(&project.new).query_row(FOUND, [], |row| row.get(0)).unwrap();
        assert_eq!(found > 0, text == with, "{after}");
    }
}

#[test]
fn a_new_name_of_a_module_that_is_handed_on() {
    let mut projects = Vec::new();
    // Whoever imports the module, too, isn't in `call_sources`.
    let also = "import { other } from \"./lib\";\nother;\n";
    for &(api, [data, id]) in HANDED_ON {
        for (from, also) in [("index", ""), ("api", ""), ("api", also)] {
            let import = format!("import {{ api }} from \"./{from}\";\n");
            let user = format!("{also}{import}{id}();\n{data}.run();");
            let taken = format!("{import}export const got = {data};");
            let far = format!("{also}import {{ got }} from \"./taken\";\ngot.run();");
            projects.push((api, vec![("use.ts", user)]));
            projects.push((api, vec![("taken.ts", taken), ("use.ts", far)]));
        }
    }
    each_at_once(projects, |(api, users)| {
        let users = users.iter().map(|(path, text)| (*path, text.as_str()));
        let files: Vec<_> = AROUND.iter().copied().chain([("api.ts", api)]).chain(users).collect();
        come_and_go(&files, ["lib.ts", LIB, WITH_MORE]);
    });
}

/// Only an import can name a base.
#[test]
fn a_new_base_of_a_module_that_is_handed_on() {
    let ways = [
        ("", "import * as api from \"./lib\";"),
        ("", "import * as api from \"./star\";"),
        ("export * as api from \"./lib\";", "import { api } from \"./api\";"),
        ("export * as api from \"./star\";", "import { api } from \"./index\";"),
    ];
    let also = ["", "import { other } from \"./lib\";\nother;\n"];
    let projects = ways.into_iter().flat_map(|way| also.map(|also| (way, also)));
    each_at_once(projects, |((api, import), also)| {
        let own = format!("{import}\nexport class Own extends api.Data {{}}");
        let user = format!("{also}import {{ Own }} from \"./own\";\nnew Own().run();");
        let more = [("api.ts", api), ("own.ts", own.as_str()), ("use.ts", user.as_str())];
        let files: Vec<_> = AROUND.iter().copied().chain(more).collect();
        come_and_go(&files, ["lib.ts", LIB, WITH_MORE]);
    });
}

#[test]
fn a_new_name_of_a_python_module() {
    const WITHOUT: &str = "other = 1\n";
    const WITH: &str = "other = 1\n\nclass Data:\n    @classmethod\n    def run(cls):\n        pass\n\ndef id():\n    pass\n";
    let ways = [
        ("", "import pkg.lib\n", "pkg.lib"),
        ("", "import pkg.lib as lib\n", "lib"),
        ("", "from pkg import lib\n", "lib"),
        ("from . import lib\n", "import pkg\n", "pkg.lib"),
        ("from . import lib\n", "from pkg import lib\n", "lib"),
        ("from . import lib as inner\n", "import pkg\n", "pkg.inner"),
        ("from . import lib as inner\n", "from pkg import inner\n", "inner"),
        ("from . import sub\n", "import pkg\n", "pkg.sub.lib"),
        ("from .lib import *\n", "import pkg\n", "pkg"),
    ];
    let mut projects = Vec::new();
    for (package, import, module) in ways {
        for also in ["", "from pkg.lib import other\nprint(other)\n"] {
            let import = format!("{also}{import}");
            let own = format!("{import}\nclass Own({module}.Data):\n    pass\n");
            let user = format!("{also}from own import Own\nOwn.run()\n");
            let direct = format!("{import}{module}.id()\n{module}.Data.run()\n");
            projects.push((package, vec![("use.py", direct)]));
            projects.push((package, vec![("own.py", own), ("use.py", user)]));
        }
    }
    each_at_once(projects, |(package, users)| {
        let users = users.iter().map(|(path, text)| (*path, text.as_str()));
        let around =
            [("pkg/__init__.py", package), ("pkg/sub/__init__.py", "from .. import lib\n")];
        let files: Vec<_> = around.into_iter().chain(users).collect();
        come_and_go(&files, ["pkg/lib.py", WITHOUT, WITH]);
    });
}

/// `export * as lib from "./lib"` in `lib.ts` itself.
#[test]
fn a_new_name_of_a_module_that_hands_on_itself() {
    let itself = "export * as api from \"./lib\";\n";
    let import = "import { api } from \"./lib\";\n";
    let user = ("use.ts", format!("{import}api.id();"));
    let own = ("own.ts", format!("{import}export class Own extends api.Data {{}}"));
    let far = ("use.ts", "import { Own } from \"./own\";\nnew Own().run();".to_owned());
    each_at_once([vec![user], vec![own, far]], |users| {
        let files: Vec<_> = users.iter().map(|(path, text)| (*path, text.as_str())).collect();
        let [without, with] = [LIB, WITH_MORE].map(|text| format!("{itself}{text}"));
        come_and_go(&files, ["lib.ts", &without, &with]);
    });
}

/// Two `export *` with one name lead nowhere, until one of them goes.
#[test]
fn a_name_of_two_modules_that_leaves_one_of_them() {
    let both = "export * from \"./lib\";\nexport * from \"./second\";\nexport const other = 1;";
    let user =
        "import { api } from \"./api\";\nimport { other } from \"./both\";\nother;\napi.id();";
    let files = [
        ("lib.ts", "export function id() {}"),
        ("both.ts", both),
        ("api.ts", "import * as all from \"./both\";\nexport const api = all;"),
        ("use.ts", user),
    ];
    for id in ["export function id() {}", "export { id } from \"./third\";"] {
        let third = [("third.ts", "export function id() {}")];
        let files: Vec<_> = files.into_iter().chain(third).collect();
        come_and_go(&files, ["second.ts", id, "const rest = 1;"]);
    }
}

/// The class keeps its name, so nothing but the import leads to the call.
#[test]
fn a_member_comes_that_only_an_importer_calls() {
    let user = "import { Store } from \"./lib\";\nnew Store().save();";
    let [without, with] =
        ["", "save() {}"].map(|member| format!("export class Store {{ {member} }}"));
    come_and_go(&[("use.ts", user)], ["lib.ts", &without, &with]);
}

/// `call_sources` never names a file for itself.
#[test]
fn a_new_name_of_a_barrel_that_calls_it_through_another_file() {
    let barrel = "export * from \"./lib\";\nimport { api } from \"./api\";\napi.id();";
    let api = "import * as all from \"./use\";\nexport const api = all;";
    come_and_go(&[("use.ts", barrel), ("api.ts", api)], ["lib.ts", LIB, WITH_MORE]);
}

/// `protoc` writes such pairs. What a stub has isn't in the module itself.
#[test]
fn a_new_name_in_the_stub_beside_a_module() {
    let module = ("lib.py", "def __getattr__(name):\n    pass\n");
    let user = ("use.py", "from lib import run\nrun()\n");
    let [without, with] = ["def other(): ...\n", "def run(): ...\n"];
    come_and_go(&[module, user], ["lib.pyi", without, with]);
}

/// `widgets` is a package from elsewhere, until something shows that the project has
/// a folder of that name. The import leads to no file in both cases.
#[test]
fn a_name_that_becomes_a_folder_of_the_project() {
    let on_path =
        "import os, sys\nsys.path.insert(0, os.path.join(os.path.dirname(__file__), 'lib'))\n";
    let use_it = "def later():\n    import widgets.parts\n    widgets.parts.Box()\n";
    let cases = [
        // Without it, `shop` is a folder of scripts, and each looks beside itself.
        ("shop/widgets/__init__.py", "shop/run.py", ["shop/__init__.py", ""], false),
        ("tests/lib/widgets/__init__.py", "tests/run.py", ["tests/conftest.py", on_path], true),
    ];
    for (folder, user, [decides, text], is_own) in cases {
        let project = Project::empty();
        project.write(folder, "");
        project.write(user, use_it);
        project.run(Way::Update);
        for is_there in [true, false, true] {
            if is_there {
                project.write(decides, text);
            } else {
                project.remove(decides);
            }
            project.run(Way::Update);
            project.assert_is_like_new(&format!("{decides}: {is_there}"));
            let kind: String = project.ask("SELECT callee_resolution_kind FROM calls");
            assert_eq!(kind == "unresolved", is_there == is_own, "{decides}: {is_there}");
        }
    }
}

/// The import leads to the `.py`, and the name stands in the `.pyi`.
#[test]
fn a_stub_comes_and_goes_beside_a_module() {
    let project = Project::empty();
    project.write("gen.py", "globals()");
    project.write("use.py", "from gen import made\ndef run():\n    made()\n");
    project.run(Way::Update);
    for has_stub in [true, false] {
        if has_stub {
            project.write("gen.pyi", "def made() -> int: ...");
        } else {
            project.remove("gen.pyi");
        }
        project.run(Way::Update);
        project.assert_is_like_new(if has_stub { "with a stub" } else { "without it" });
        let found: u32 = open(&project.new)
            .query_row("SELECT count(callee_symbol_id) FROM calls", [], |row| row.get(0))
            .unwrap();
        assert_eq!(found > 0, has_stub);
    }
}
