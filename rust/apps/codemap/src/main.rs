use std::io::{self, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let text = format!("schema {}", codemap_db::SCHEMA_VERSION);
    match writeln!(io::stdout(), "{text}") {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
