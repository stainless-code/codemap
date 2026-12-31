//! `--performance`: the time and the peak memory of each part of a run.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use std::{env, fs, io, thread};

use serde_json::{Value, json};

use crate::Line;

const SAMPLE_EVERY: Duration = Duration::from_millis(10);
/// The report goes to this file, too. A run that is killed leaves the phase in it.
const REPORT_FILE: &str = "CODEMAP_PERFORMANCE_JSON";
const SLOWEST: usize = 10;

macro_rules! phases {
    ($($phase:ident = $name:literal, $note:expr;)+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub(crate) enum Phase { $($phase,)+ }

        const PHASES: &[(Phase, &str, Option<&str>)] = &[$((Phase::$phase, $name, $note),)+];
    };
}

phases! {
    Collect = "collect", Some("file glob");
    Parse = "parse", Some("waiting for the parsers");
    Insert = "insert", Some("bulk SQL");
    IndexCreate = "index_create", Some("B-tree build");
    Bindings = "bindings", None;
    ModuleCycles = "module_cycles", None;
    ReExportChains = "re_export_chains", None;
    Heritage = "heritage", None;
    Calls = "calls", Some("call targets");
    Clones = "clones", None;
    Churn = "churn", Some("Git history");
    Stats = "stats", Some("row counts");
    Commit = "commit", Some("publish the rebuild");
    Look = "look", Some("what has changed");
    Other = "other", None;
}

/// Does nothing without `--performance`.
pub(crate) struct Phases(Option<Recorder>);

struct Recorder {
    memory: Arc<Memory>,
    times: [Duration; PHASES.len()],
    current: Phase,
    since: Instant,
    /// Milliseconds with the path.
    slowest_files: Vec<(u64, String)>,
    is_idle: bool,
    report_file: Option<String>,
}

struct Memory {
    phase: AtomicUsize,
    peaks: [AtomicU64; PHASES.len()],
    is_stopped: AtomicBool,
}

impl Memory {
    fn sample(&self) {
        if let Some(bytes) = memory_in_use() {
            let phase = self.phase.load(Ordering::Relaxed);
            self.peaks[phase].fetch_max(bytes, Ordering::Relaxed);
        }
    }
}

#[cfg(not(target_os = "freebsd"))]
fn memory_in_use() -> Option<u64> {
    memory_stats::memory_stats().map(|usage| usage.physical_mem as u64)
}

#[cfg(target_os = "freebsd")]
fn memory_in_use() -> Option<u64> {
    None
}

impl Phases {
    pub(crate) fn none() -> Self {
        Self(None)
    }

    pub(crate) fn start(is_wanted: bool) -> io::Result<Self> {
        if !is_wanted {
            return Ok(Self(None));
        }
        let memory = Arc::new(Memory {
            phase: AtomicUsize::new(Phase::Other as usize),
            peaks: std::array::from_fn(|_| AtomicU64::new(0)),
            is_stopped: AtomicBool::new(false),
        });
        let sampled = Arc::clone(&memory);
        thread::Builder::new().name("codemap-memory".to_owned()).spawn(move || {
            while !sampled.is_stopped.load(Ordering::Relaxed) {
                sampled.sample();
                thread::sleep(SAMPLE_EVERY);
            }
        })?;
        let mut recorder = Recorder {
            memory,
            times: [Duration::ZERO; PHASES.len()],
            current: Phase::Other,
            since: Instant::now(),
            slowest_files: Vec::new(),
            is_idle: false,
            report_file: env::var(REPORT_FILE).ok().filter(|file| !file.is_empty()),
        };
        recorder.write_unfinished();
        Ok(Self(Some(recorder)))
    }

    pub(crate) fn enter(&mut self, phase: Phase) {
        let Some(recorder) = &mut self.0 else { return };
        recorder.close();
        recorder.current = phase;
        recorder.memory.phase.store(phase as usize, Ordering::Relaxed);
        // The two that take turns with each file would write it too often.
        if !matches!(phase, Phase::Parse | Phase::Insert)
            || recorder.times[phase as usize].is_zero()
        {
            recorder.memory.sample();
            recorder.write_unfinished();
        }
    }

    pub(crate) fn add_parsed(&mut self, path: &str, took: Duration) {
        let Some(recorder) = &mut self.0 else { return };
        let milliseconds = whole_milliseconds(took);
        let files = &mut recorder.slowest_files;
        let place = files.partition_point(|&(other, _)| other >= milliseconds);
        if place < SLOWEST {
            files.insert(place, (milliseconds, path.to_owned()));
            files.truncate(SLOWEST);
        }
    }

    /// No file had to be read or linked again.
    pub(crate) fn note_idle(&mut self) {
        if let Some(recorder) = &mut self.0 {
            recorder.is_idle = true;
        }
    }

    pub(crate) fn finish(mut self, report: &mut dyn FnMut(Line)) {
        let Some(mut recorder) = self.0.take() else { return };
        recorder.close();
        recorder.memory.is_stopped.store(true, Ordering::Relaxed);
        recorder.write_finished();
        recorder.print(report);
    }
}

impl Recorder {
    fn close(&mut self) {
        let now = Instant::now();
        self.times[self.current as usize] += now - self.since;
        self.since = now;
    }

    /// Rounded up, so that `0` is only a phase that didn't run.
    fn time(&self, phase: Phase) -> u64 {
        let nanoseconds = self.times[phase as usize].as_nanos();
        nanoseconds.div_ceil(1_000_000).try_into().unwrap_or(u64::MAX)
    }

    fn peak(&self, phase: Phase) -> u64 {
        self.memory.peaks[phase as usize].load(Ordering::Relaxed)
    }

    fn whole_run(&self) -> u64 {
        PHASES.iter().map(|&(phase, ..)| self.time(phase)).sum()
    }

    fn write_unfinished(&mut self) {
        let (_, name, _) = PHASES[self.current as usize];
        self.write(&json!({ "unfinished_phase": name }));
    }

    fn write_finished(&mut self) {
        let mut content: BTreeMap<String, Value> = PHASES
            .iter()
            .map(|&(phase, name, _)| (format!("{name}_ms"), self.time(phase).into()))
            .collect();
        let before = [Phase::Look, Phase::Collect, Phase::Churn, Phase::Commit]
            .map(|phase| self.time(phase));
        let whole = self.whole_run();
        content.insert("run_ms".to_owned(), whole.into());
        let total = if self.is_idle { 0 } else { whole - before.iter().sum::<u64>() };
        content.insert("total_ms".to_owned(), total.into());
        let peaks: BTreeMap<&str, u64> =
            PHASES.iter().map(|&(phase, name, _)| (name, self.peak(phase))).collect();
        content.insert("peak_memory_bytes".to_owned(), json!(peaks));
        let files: Vec<Value> = self
            .slowest_files
            .iter()
            .map(|(milliseconds, path)| json!({ "path": path, "parse_ms": milliseconds }))
            .collect();
        content.insert("slowest_files".to_owned(), files.into());
        self.write(&json!(content));
    }

    /// Complete or not at all: another program may be reading it.
    fn write(&mut self, content: &Value) {
        let Some(file) = &self.report_file else { return };
        let next = format!("{file}.tmp");
        let written = fs::write(&next, content.to_string()).and_then(|()| fs::rename(&next, file));
        if written.is_err() {
            self.report_file = None;
        }
    }

    fn print(&self, report: &mut dyn FnMut(Line)) {
        let mut print = |line: String| report(Line::Result(line));
        let row = |name: &str, time: u64, peak: u64, note: Option<&str>| {
            let note = note.map_or_else(String::new, |note| format!("  ({note})"));
            let peak = (peak + 512 * 1024) / (1024 * 1024);
            format!("    {:<18}{time:>7}{peak:>9} MB{note}", format!("{name}:"))
        };
        print("  Performance breakdown (ms) and peak memory".to_owned());
        for &(phase, name, note) in PHASES {
            print(row(name, self.time(phase), self.peak(phase), note));
        }
        let peak = PHASES.iter().map(|&(phase, ..)| self.peak(phase)).max().unwrap_or_default();
        print(row("run", self.whole_run(), peak, Some("all phases")));
        if !self.slowest_files.is_empty() {
            print(format!("  Top {} slowest files (parse ms)", self.slowest_files.len()));
            for (milliseconds, path) in &self.slowest_files {
                print(format!("    {milliseconds:>5}  {path}"));
            }
        }
        print(String::new());
    }
}

impl Drop for Recorder {
    /// Also when the run fails.
    fn drop(&mut self) {
        self.memory.is_stopped.store(true, Ordering::Relaxed);
    }
}

fn whole_milliseconds(time: Duration) -> u64 {
    time.as_millis().try_into().unwrap_or(u64::MAX)
}
