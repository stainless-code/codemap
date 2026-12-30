use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use codemap_project::Config;

use crate::answer::{Answer, Failure};
use crate::index::{Index, PATIENCE};
use crate::life::{self, Life};
use crate::stop::Stop;
use crate::tools::{self, Tool};

const PATIENCE_AT_SIGNAL: Duration = Duration::from_secs(10);

/// The project that a server answers for.
#[derive(Debug)]
pub struct Project {
    /// As the person named it
    pub root: PathBuf,
    /// It was found above the folder that the server started in.
    pub is_above_here: bool,
    pub config: Config,
    /// What the program takes to make the index: the options for this project,
    /// and the hidden command for a run that ends with its server.
    pub index_command: Vec<String>,
    /// Whether to follow the files from the start.
    pub watches: bool,
}

/// It lives as long as the program.
#[derive(Debug)]
pub(crate) struct Server {
    pub(crate) project: Project,
    pub(crate) index: Index,
    pub(crate) life: Life,
    pub(crate) schema: OnceLock<String>,
}

/// One question to a tool or a resource.
#[derive(Debug)]
pub(crate) struct Call {
    pub(crate) stop: Stop,
    /// Until then it waits for the index.
    pub(crate) deadline: Instant,
}

impl Call {
    pub(crate) fn new(stop: Stop) -> Self {
        Self { stop, deadline: Instant::now() + PATIENCE }
    }
}

impl Server {
    pub(crate) fn start(
        project: Project,
        label: &'static str,
        after_signal: &'static str,
    ) -> &'static Self {
        let index = Index::new(project.index_command.clone());
        let life = Life::new(label);
        let server = Box::new(Self { project, index, life, schema: OnceLock::new() });
        let server: &'static Self = Box::leak(server);
        life::on_signal(move |signal| {
            server.end(&format!("{signal}{after_signal}"), PATIENCE_AT_SIGNAL);
        });
        if server.project.watches {
            server.index.prepare(&server.project.config);
        }
        server
    }

    /// `patience` is for the calls that somebody still waits for.
    pub(crate) fn end(&self, reason: &str, patience: Duration) {
        self.life.end(reason, patience, || self.index.stop(&self.project.config));
    }

    /// `args` were checked.
    pub(crate) fn answer(
        &'static self,
        tool: &Tool,
        args: serde_json::Value,
        stop: Stop,
    ) -> Result<Answer, Failure> {
        tools::answer(self, tool, args, &Call::new(stop))
    }
}
