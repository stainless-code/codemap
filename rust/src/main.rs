mod css;
mod js;
mod markers;
mod rows;

use std::io::{self, BufRead, Write};
use std::path::Path;

/// For the comparison with the TypeScript version: reads paths from stdin and
/// prints what each file holds, one JSON object per line.
fn main() -> io::Result<()> {
    let root = std::env::args().nth(1).unwrap_or_else(|| ".".to_owned());
    let mut out = io::BufWriter::new(io::stdout().lock());
    for path in io::stdin().lock().lines() {
        let path = path?;
        let bytes = std::fs::read(Path::new(&root).join(&path))?;
        let source = String::from_utf8_lossy(&bytes);
        let sheet = css::extract(&source, &path);
        let row = serde_json::json!({
            "path": path,
            "variables": sheet.variables,
            "classes": sheet.classes,
            "keyframes": sheet.keyframes,
            "imports": sheet.imports,
            "markers": markers::markers(&source),
            "suppressions": markers::suppressions(&source),
        });
        writeln!(out, "{row}")?;
    }
    out.flush()
}
