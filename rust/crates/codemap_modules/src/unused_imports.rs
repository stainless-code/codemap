//! What a program loses together with an import whose names it doesn't use.

use serde_json::Value;

use crate::Modules;
use crate::json;
use crate::specifier::{is_built_in, package_name};

impl Modules {
    /// Whether the compiler leaves out an import whose names the file doesn't
    /// use. TypeScript does, without `verbatimModuleSyntax`.
    pub fn drops_unused_imports(&self, file: &str) -> bool {
        let is_typescript = [".ts", ".tsx", ".mts", ".cts"].iter().any(|end| file.ends_with(end));
        is_typescript && self.resolver.tsconfigs().drop_unused_imports(&self.root.join(file))
    }

    /// Whether a package may do something when it is loaded. Its `package.json`
    /// has to say no, as in `"sideEffects": false`.
    pub fn package_may_run(&self, file: &str, specifier: &str) -> bool {
        if is_built_in(specifier) {
            return false;
        }
        let manifest = format!("node_modules/{}/package.json", package_name(specifier));
        let place = self.root.join(file);
        let found = place
            .ancestors()
            .skip(1)
            .find_map(|folder| codemap_disk::read(&folder.join(&manifest)).ok());
        let fields = found.and_then(|bytes| json::parse_object(&String::from_utf8_lossy(&bytes)));
        fields.is_none_or(|fields| fields.get("sideEffects") != Some(&Value::Bool(false)))
    }
}
