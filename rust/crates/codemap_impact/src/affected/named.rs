//! Code that has the name of a package only as a text: `loadPackage("mqtt")`,
//! `target: "pino-pretty"`.

use std::path::Path;
use std::sync::LazyLock;
use std::thread;

use codemap_modules::package_name;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::by_path::{CODE, before};
use crate::sql::rows;
use crate::strings::strings_in;

const THREADS: usize = 8;

/// A call whose name says that it loads what it gets, up to its first bracket:
/// `loadPackage(`, `require.resolve(`, `createRequire(import.meta.url)(`.
static LOADS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:\bload|Load|require|Require|\bimport|Import|\bmock|Mock)[\w$]*(?:\.[\w$]+)*\s*(?:<[^<>()]*>\s*)?(?:\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\s*)?\(\s*$",
    )
    .expect("a valid pattern")
});

/// Who names a package, by its name in an import.
#[derive(Debug, Default)]
pub(super) struct Named {
    /// Files that hand it to something that loads it.
    pub(super) loaded_in: FxHashMap<String, Vec<String>>,
    /// Other places, as `file:line`. A single word can mean anything, so only
    /// names such as `pino-pretty` count here.
    pub(super) elsewhere: FxHashMap<String, Vec<String>>,
}

struct Place {
    package: String,
    line: usize,
    is_loaded: bool,
}

/// `packages` by their names in an import.
pub(super) fn find(
    db: &Connection,
    root: &Path,
    packages: &FxHashSet<String>,
) -> rusqlite::Result<Named> {
    let mut named = Named::default();
    if packages.is_empty() {
        return Ok(named);
    }
    let any: Vec<String> = packages.iter().map(|name| regex::escape(name)).collect();
    let Ok(any) = Regex::new(&any.join("|")) else { return Ok(named) };
    let files: Vec<String> =
        rows(db, &format!("SELECT path FROM files WHERE {CODE} ORDER BY path"), [], |row| {
            row.get(0)
        })?;
    let look = |path: &String| {
        let text = codemap_disk::read(&root.join(path)).unwrap_or_default();
        let text = String::from_utf8_lossy(&text);
        if any.is_match(&text) { places_in(&text, packages) } else { Vec::new() }
    };
    let part = files.len().div_ceil(THREADS).max(1);
    let found: Vec<Vec<Place>> = thread::scope(|scope| {
        let look = &look;
        #[expect(
            clippy::needless_collect,
            reason = "all of them start before the first one is awaited"
        )]
        let parts: Vec<_> = files
            .chunks(part)
            .map(|files| scope.spawn(move || files.iter().map(look).collect::<Vec<_>>()))
            .collect();
        parts.into_iter().flat_map(|part| part.join().expect("looking doesn't panic")).collect()
    });
    for (path, places) in files.iter().zip(found) {
        for Place { package, line, is_loaded } in places {
            if is_loaded {
                let files = named.loaded_in.entry(package).or_default();
                if files.last() != Some(path) {
                    files.push(path.clone());
                }
            } else if package.contains(['@', '-', '.', '/']) {
                named.elsewhere.entry(package).or_default().push(format!("{path}:{line}"));
            }
        }
    }
    Ok(named)
}

fn places_in(source: &str, packages: &FxHashSet<String>) -> Vec<Place> {
    let named = strings_in(source).filter(|found| packages.contains(package_name(found.text)));
    named
        .map(|found| Place {
            package: package_name(found.text).to_owned(),
            line: source[..found.start].matches('\n').count() + 1,
            is_loaded: LOADS.is_match(before(source, &found)),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_can_load_what_it_gets() {
        let packages = ["mqtt", "@grpc/grpc-js"].map(str::to_owned).into_iter().collect();
        let is_loaded = |source: &str| {
            places_in(source, &packages).iter().map(|place| place.is_loaded).collect::<Vec<_>>()
        };
        for source in [
            "await loadPackage(\n  'mqtt',\n  'Client')",
            "this.loadPackageSync<Mqtt>('mqtt')",
            "createRequire(import.meta.url)('@grpc/grpc-js')",
            "createRequire(join(a, b()))('mqtt/lib/x.js')",
            "require.resolve('mqtt')",
            "import.meta.resolve(\"mqtt\")",
            "jest.mock('mqtt')",
            "vi.importActual(`mqtt`)",
        ] {
            assert_eq!(is_loaded(source), [true], "{source}");
        }
        for source in
            ["logger('mqtt')", "{ transport: 'mqtt' }", "download('mqtt')", "x === 'mqtt'"]
        {
            assert_eq!(is_loaded(source), [false], "{source}");
        }
        assert_eq!(is_loaded("// load('mqtt')\nload('mqtt-other')"), [false; 0]);
    }
}
