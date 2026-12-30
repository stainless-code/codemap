//! For the comparison with the TypeScript version, see `tasks/compare-files.ts`.

use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::Instant;

use codemap_js::Allocator;
use codemap_text::{markers, suppressions};
use rayon::prelude::*;
use serde_json::{Value, json};

/// Reads paths from stdin and prints what each file holds, one JSON object per
/// line. With `--time`: only how long reading all of them took.
fn main() -> io::Result<()> {
    let mut arguments: Vec<_> = std::env::args().skip(1).collect();
    let is_timed = arguments.iter().any(|argument| argument == "--time");
    arguments.retain(|argument| argument != "--time");
    let root = arguments.first().map_or(".", String::as_str);
    let paths: Vec<_> = io::stdin().lock().lines().collect::<io::Result<_>>()?;
    let mut out = io::BufWriter::new(io::stdout().lock());
    if is_timed {
        writeln!(out, "{}", time(Path::new(root), &paths)?)?;
        return out.flush();
    }
    for path in paths {
        let source = read(Path::new(root), &path)?;
        writeln!(out, "{}", rows_of(&path, &source))?;
    }
    out.flush()
}

fn read(root: &Path, path: &str) -> io::Result<String> {
    let bytes = std::fs::read(root.join(path))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn rows_of(path: &str, source: &str) -> Value {
    let mut rows = if Path::new(path).extension().is_some_and(|ending| ending == "css") {
        json!(codemap_css::extract(source, path))
    } else if codemap_js::has_script_parts(path) {
        json!(codemap_js::extract_script_parts(&Allocator::new(), source, path))
    } else {
        json!(codemap_js::extract(&Allocator::new(), source, path, false))
    };
    rows["path"] = json!(path);
    rows["markers"] = json!(markers(source));
    rows["suppressions"] = json!(suppressions(source));
    rows
}

/// With as many threads as `RAYON_NUM_THREADS` says.
fn time(root: &Path, paths: &[String]) -> io::Result<String> {
    let sources: Vec<_> = paths.iter().map(|path| read(root, path)).collect::<io::Result<_>>()?;
    let start = Instant::now();
    let count: usize = paths
        .par_iter()
        .zip(&sources)
        .map_init(Allocator::new, |arena, (path, source)| {
            let count = codemap_js::extract(arena, source, path, false).references.len();
            arena.reset();
            count + markers(source).len() + suppressions(source).len()
        })
        .sum();
    let milliseconds = start.elapsed().as_millis();
    let threads = rayon::current_num_threads();
    Ok(format!("{} files, {count} rows, {threads} threads: {milliseconds} ms", paths.len()))
}
