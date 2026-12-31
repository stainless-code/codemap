use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use codemap_project::{PINNED, Refusal, program};

use crate::archive::first_line;
use crate::cache::way_out;
use crate::{Pin, refuse};

const LONGEST_TRY: Duration = Duration::from_secs(15);

/// A codemap that was downloaded.
#[derive(Debug)]
pub(crate) enum Program {
    Own(PathBuf),
    /// Up to 0.18, with its own Node.
    WithNode {
        node: PathBuf,
        entry: PathBuf,
    },
}

impl Program {
    /// Nothing if there is none, or only a part of one.
    pub(crate) fn find(folder: &Path) -> Option<Self> {
        let library = folder.join("lib");
        let (runtime, scripts) = (library.join("runtime"), library.join("dist"));
        if runtime.exists() || scripts.exists() {
            let node = runtime.join(if cfg!(windows) { "node.exe" } else { "node" });
            let entry = scripts.join("index.mjs");
            return (node.is_file() && entry.is_file()).then_some(Self::WithNode { node, entry });
        }
        let program =
            if cfg!(windows) { library.join("codemap.exe") } else { folder.join("codemap") };
        program.is_file().then_some(Self::Own(program))
    }

    fn command(&self) -> Command {
        let mut command = match self {
            Self::Own(program) => program::command(program),
            Self::WithNode { node, entry } => {
                let mut command = program::command(node);
                command.arg(entry);
                command
            }
        };
        // It has a pin itself, and must not look for another one.
        command.env(PINNED, "1");
        command
    }

    /// Whether it starts here, and is what it should be.
    pub(crate) fn try_version(&self, version: &str) -> Result<(), String> {
        let mut command = self.command();
        command.arg("--version").stdin(Stdio::null());
        let started = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
        let mut child = started.map_err(|error| self.explain(&error))?;
        let end = Instant::now() + LONGEST_TRY;
        // It says one line, so nothing waits for a reader.
        while child.try_wait().map_err(|error| error.to_string())?.is_none() {
            if Instant::now() > end {
                drop(child.kill());
                drop(child.wait());
                return Err("the downloaded codemap doesn't end".to_owned());
            }
            thread::sleep(Duration::from_millis(5));
        }
        let done = child.wait_with_output().map_err(|error| error.to_string())?;
        if !done.status.success() {
            let said = first_line(&done.stderr).or_else(|| first_line(&done.stdout));
            return Err(said.unwrap_or_else(|| done.status.to_string()));
        }
        let reported = first_line(&done.stdout).unwrap_or_else(|| "(empty)".to_owned());
        if reported == version {
            return Ok(());
        }
        Err(format!("downloaded codemap reports version {reported}, expected {version}"))
    }

    fn explain(&self, error: &std::io::Error) -> String {
        let is_missing = error.kind() == std::io::ErrorKind::NotFound;
        if matches!(self, Self::WithNode { .. }) && is_missing && cfg!(target_os = "linux") {
            return format!(
                "{error}; this version has its own Node, which needs glibc and doesn't run on musl systems such as Alpine"
            );
        }
        if cfg!(unix) && error.kind() == std::io::ErrorKind::PermissionDenied {
            return format!(
                "the downloaded program isn't allowed to run: {error}. If its disk allows no programs (noexec), set XDG_CACHE_HOME to a folder on another one"
            );
        }
        error.to_string()
    }

    /// Only comes back if it can't be started.
    pub(crate) fn replace_this(&self, args: &[OsString], root: &Path, pin: &Pin) -> Refusal {
        let mut command = self.command();
        command.args(args).env("CODEMAP_ROOT", root);
        let error = replace_with(command);
        let reason = self.explain(&error);
        refuse(format!(
            "could not start the pinned codemap {} ({reason}); {}",
            pin.version,
            way_out(pin)
        ))
    }
}

/// The same process goes on as the other program, so the terminal, signals and
/// whoever started it see only one.
#[cfg(unix)]
fn replace_with(mut command: Command) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    command.exec()
}

#[cfg(windows)]
fn replace_with(mut command: Command) -> std::io::Error {
    use std::sync::Arc;
    use std::sync::atomic::AtomicBool;

    // The console tells both, and the other program decides what it means.
    let ignored = Arc::new(AtomicBool::new(false));
    drop(signal_hook::flag::register(signal_hook::consts::SIGINT, ignored));
    let running = command.spawn();
    // The other one has its own, and decides itself how long it stays there.
    program::leave_this_folder();
    match running.and_then(|mut running| running.wait()) {
        #[expect(clippy::exit, reason = "the other program did all the work")]
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => error,
    }
}
