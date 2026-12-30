use std::path::{Path, PathBuf};

use codemap_project::{Refusal, VERSION, paths};
use serde_json::{Map, Value};

use crate::files::{self, Change};
use crate::parts::{self, Created, Part};
use crate::receipt::{Receipt, Written};
use crate::tools::{Format, SHARED_SKILLS, TOOLS, Tool};
use crate::{invocation, old_setup};

const STARTER: &str = include_str!("../../../../templates/starter-skill.md");
const SKILL: &str = "SKILL.md";
const POINTER: &str = "To find where code is defined, who uses it or what a change touches, run `codemap skill` and use the topic that fits.";
const INSTALL: &str = "codemap agents install";
const LEADS_OUT: &str = "a link on the way leads out of the project";

/// One line of an answer: what happened to a file, or how it is.
#[derive(Debug)]
pub struct AgentFile {
    pub state: &'static str,
    pub path: String,
    pub note: Option<String>,
}

impl AgentFile {
    pub fn kept(path: String, note: impl Into<String>) -> Self {
        Self { state: "kept", path, note: Some(note.into()) }
    }

    pub fn is_kept(&self) -> bool {
        self.state == "kept"
    }
}

/// The command that starts the server.
#[derive(Debug)]
pub struct Server(Vec<String>);

impl Server {
    pub fn in_project(root: &Path) -> Self {
        Self(invocation::find(root))
    }

    fn entry(&self, tool: &Tool) -> Value {
        let mcp = tool.mcp.as_ref();
        let (command, args) = self.0.split_first().expect("a command has words");
        let mut args = args.to_vec();
        args.push("mcp".to_owned());
        if mcp.is_some_and(|mcp| mcp.passes_root) {
            args.extend(["--root", "${workspaceFolder}"].map(str::to_owned));
        }
        let mut entry = Map::new();
        if mcp.is_some_and(|mcp| mcp.has_type) {
            entry.insert("type".to_owned(), "stdio".into());
        }
        entry.insert("command".to_owned(), command.clone().into());
        entry.insert("args".to_owned(), args.into());
        Value::Object(entry)
    }

    /// The entries as people paste them: the file, and its text.
    pub fn snippets(&self, tools: &[&Tool]) -> Vec<(&'static str, String)> {
        let mut snippets: Vec<(&str, String)> = Vec::new();
        for tool in tools {
            let Some(mcp) = &tool.mcp else { continue };
            let entry = self.entry(tool);
            let text = match mcp.format {
                Format::Json => parts::mcp_file("mcpServers", &entry).trim_ascii_end().to_owned(),
                Format::Toml => format!(
                    "[mcp_servers.codemap]\ncommand = {}\nargs = {}",
                    entry["command"], entry["args"]
                ),
            };
            match snippets.iter_mut().find(|(file, _)| *file == mcp.path) {
                Some(known) => known.1 = text,
                None => snippets.push((mcp.path, text)),
            }
        }
        snippets
    }
}

pub fn detect_tools(root: &Path) -> Vec<&'static Tool> {
    TOOLS.iter().filter(|tool| tool.detect.iter().any(|path| root.join(path).exists())).collect()
}

/// A folder for skills, and the tools that read it.
struct Place {
    skills: PathBuf,
    /// Nothing outside of it is touched.
    boundary: PathBuf,
    receipt: Receipt,
    tools: Vec<&'static Tool>,
}

impl Place {
    fn leads_out(&self, file: &Path) -> bool {
        paths::leads_out(&self.boundary, file)
    }
}

fn places_in(root: &Path, folder: Option<&Path>) -> Result<Vec<Place>, Refusal> {
    let place = |skills: &Path, boundary: &Path, tools| -> Result<Place, Refusal> {
        let receipt = Receipt::read(skills, boundary)?;
        Ok(Place { skills: skills.to_owned(), boundary: boundary.to_owned(), receipt, tools })
    };
    if let Some(folder) = folder {
        return Ok(vec![place(folder, folder, Vec::new())?]);
    }
    let mut places: Vec<Place> = Vec::new();
    for tool in &TOOLS {
        let skills = root.join(tool.skills);
        let real = paths::canonical(&skills);
        match places.iter_mut().find(|place| paths::canonical(&place.skills) == real) {
            Some(known) => known.tools.push(tool),
            None => places.push(place(&skills, root, vec![tool])?),
        }
    }
    Ok(places)
}

struct NamedPart {
    /// In the receipt
    name: &'static str,
    /// Writes it again
    command: String,
    part: Part,
}

fn parts_of(
    skills: &Path,
    tools: &[&'static Tool],
    root: &Path,
    server: Option<&Server>,
) -> Vec<NamedPart> {
    let reader = tools.iter().find(|tool| tool.skills != SHARED_SKILLS);
    let command = match reader {
        _ if tools.is_empty() => format!("{INSTALL} --dir {}", skills.display()),
        Some(reader) => format!("{INSTALL} --agent {}", reader.id),
        None => INSTALL.to_owned(),
    };
    let skill = Part::whole_file(skills.join("codemap").join(SKILL), STARTER);
    let mut parts = vec![NamedPart { name: SKILL, command, part: skill }];
    for tool in tools {
        let command = format!("{INSTALL} --agent {}", tool.id);
        if let Some(pointer) = tool.pointer {
            let part = Part::section(root.join(pointer), POINTER);
            parts.push(NamedPart { name: pointer, command: command.clone(), part });
        }
        if let (Some(server), Some(mcp)) = (server, &tool.mcp)
            && mcp.format == Format::Json
        {
            let part = Part::mcp_entry(root.join(mcp.path), server.entry(tool));
            parts.push(NamedPart { name: mcp.path, command: format!("{command} --mcp"), part });
        }
    }
    parts
}

fn display_path(root: &Path, file: &Path) -> String {
    paths::below(root, file).unwrap_or_else(|| file.display().to_string())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    /// Never written
    Absent,
    /// Written, and gone since
    Missing,
    UpToDate,
    OutOfDate,
    /// By hand, since codemap wrote it
    Changed,
    /// There is something without a receipt.
    Foreign,
}

impl State {
    fn of(part: &Part, wrote: Option<&Written>) -> Result<Self, Refusal> {
        let text = files::read_if_there(&part.file)?;
        let found = text.map(|text| part.find(&text)).transpose()?.flatten();
        let Some(found) = found else {
            return Ok(if wrote.is_none() { Self::Absent } else { Self::Missing });
        };
        let hash = parts::hash(&found);
        Ok(match wrote {
            _ if hash == parts::hash(&part.wanted) => Self::UpToDate,
            None => Self::Foreign,
            Some(wrote) if hash == wrote.sha256 => Self::OutOfDate,
            Some(_) => Self::Changed,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Self::Absent => "absent",
            Self::Missing => "missing",
            Self::UpToDate => "up to date",
            Self::OutOfDate => "out of date",
            Self::Changed => "changed",
            Self::Foreign => "foreign",
        }
    }
}

/// The place whose receipt has this part. Two tools may share a file.
fn holder_of(places: &[Place], place: usize, name: &str) -> usize {
    if name == SKILL {
        return place;
    }
    let holds = |place: &Place| place.receipt.written(name).is_some();
    places.iter().position(holds).unwrap_or(place)
}

#[derive(Debug)]
pub struct Install<'a> {
    pub root: &'a Path,
    pub tools: Vec<&'static Tool>,
    pub includes_shared: bool,
    pub folder: Option<&'a Path>,
    pub server: Option<&'a Server>,
}

pub fn install(options: &Install) -> Result<Vec<AgentFile>, Refusal> {
    let Install { root, tools, includes_shared, folder, server } = options;
    let mut files: Vec<AgentFile> = Vec::new();
    let mut places = places_in(root, *folder)?;
    for index in 0..places.len() {
        let place = &places[index];
        let is_shared = place.tools.iter().any(|tool| tool.skills == SHARED_SKILLS);
        let is_chosen = |tool: &&&Tool| tools.iter().any(|chosen| chosen.id == tool.id);
        let chosen: Vec<&Tool> = place.tools.iter().filter(is_chosen).copied().collect();
        let is_asked = folder.is_some() || (*includes_shared && is_shared);
        if !is_asked && chosen.is_empty() {
            continue;
        }
        for part in parts_of(&place.skills.clone(), &chosen, root, *server) {
            let path = display_path(root, &part.part.file);
            if files.iter().any(|file| file.path == path) {
                continue;
            }
            let file = install_part(&mut places, index, &part, path.clone());
            files.push(file.unwrap_or_else(|refusal| AgentFile::kept(path, refusal.0)));
        }
    }
    Ok(files)
}

fn install_part(
    places: &mut [Place],
    index: usize,
    NamedPart { name, part, .. }: &NamedPart,
    path: String,
) -> Result<AgentFile, Refusal> {
    let holder = holder_of(places, index, name);
    if places[holder].receipt.leads_out || places[index].leads_out(&part.file) {
        return Ok(AgentFile::kept(path, LEADS_OUT));
    }
    let receipt = &mut places[holder].receipt;
    let before = receipt.written(name);
    let created_before = before.as_ref().and_then(|before| before.created);
    let sha256 = parts::hash(&part.wanted);
    let state = State::of(part, before.as_ref())?;
    match state {
        State::Changed => {
            let what = if *name == SKILL { "it" } else { "Codemap's part of it" };
            let note = format!(
                "it was changed since Codemap wrote it. To get a new one, delete {what} and run this again"
            );
            return Ok(AgentFile::kept(path, note));
        }
        State::Foreign => {
            return Ok(AgentFile::kept(path, "there is one without a receipt from Codemap"));
        }
        State::UpToDate => {
            let is_known = before.as_ref().is_some_and(|before| before.sha256 == sha256);
            if !is_known {
                let created = if before.is_some() { created_before } else { created_alone(part)? };
                receipt.record(name, &Written { sha256, created }, None)?;
            }
            let note = "its receipt was missing and is written again";
            let note = before.is_none().then(|| note.to_owned());
            return Ok(AgentFile { state: state.name(), path, note });
        }
        State::Absent | State::Missing | State::OutOfDate => {}
    }
    let (text, created) = part.put(files::read_if_there(&part.file)?.as_deref())?;
    let is_update = state == State::OutOfDate;
    let written = Written { sha256, created: if is_update { created_before } else { created } };
    let change = Change { file: part.file.clone(), content: Some(text) };
    receipt.record(name, &written, Some(change))?;
    Ok(AgentFile { state: if is_update { "updated" } else { "wrote" }, path, note: None })
}

/// A file that holds nothing but this part was made by codemap.
fn created_alone(part: &Part) -> Result<Option<Created>, Refusal> {
    let (fresh, created) = part.put(None)?;
    let is_alone = parts::hash(&files::read(&part.file)?) == parts::hash(&fresh);
    Ok(created.filter(|_| is_alone))
}

/// All parts that codemap could have written there.
struct Installed {
    places: Vec<Place>,
    /// For each place
    parts: Vec<Vec<NamedPart>>,
}

impl Installed {
    fn look(root: &Path, folder: Option<&Path>) -> Result<Self, Refusal> {
        let server = Server::in_project(root);
        let places = places_in(root, folder)?;
        let parts = places
            .iter()
            .map(|place| parts_of(&place.skills, &place.tools, root, Some(&server)))
            .collect();
        Ok(Self { places, parts })
    }

    /// Visits what the receipts name.
    fn each_written(
        &mut self,
        root: &Path,
        mut visit: impl FnMut(
            &NamedPart,
            &Written,
            &mut Receipt,
            String,
        ) -> Result<Option<AgentFile>, Refusal>,
    ) -> Vec<AgentFile> {
        let mut files = Vec::new();
        for (place, parts) in self.places.iter_mut().zip(&self.parts) {
            for name in place.receipt.names() {
                let part = parts.iter().find(|part| part.name == name);
                let (Some(part), Some(written)) = (part, place.receipt.written(&name)) else {
                    let writer = place.receipt.version().unwrap_or("another version");
                    let note = format!(
                        "this version of Codemap doesn't know it. {VERSION} runs, {writer} wrote it"
                    );
                    files.push(AgentFile::kept(name, note));
                    continue;
                };
                let path = display_path(root, &part.part.file);
                if place.leads_out(&part.part.file) {
                    files.push(AgentFile::kept(path, LEADS_OUT));
                    continue;
                }
                match visit(part, &written, &mut place.receipt, path.clone()) {
                    Ok(file) => files.extend(file),
                    Err(refusal) => files.push(AgentFile::kept(path, refusal.0)),
                }
            }
        }
        files
    }

    fn unrecorded(&self, root: &Path, state: &'static str) -> Vec<AgentFile> {
        let mut files: Vec<AgentFile> = Vec::new();
        for (index, parts) in self.parts.iter().enumerate() {
            for part in parts {
                let path = display_path(root, &part.part.file);
                let holder = &self.places[holder_of(&self.places, index, part.name)].receipt;
                if holder.written(part.name).is_some() || files.iter().any(|file| file.path == path)
                {
                    continue;
                }
                if let Some(note) = why_unrecorded(&self.places[index], part) {
                    files.push(AgentFile { state, path, note: Some(note) });
                }
            }
        }
        files
    }
}

fn why_unrecorded(place: &Place, NamedPart { name, command, part }: &NamedPart) -> Option<String> {
    if place.receipt.leads_out || place.leads_out(&part.file) {
        return None;
    }
    match State::of(part, None).ok()? {
        State::UpToDate => Some(format!("it has no receipt. `{command}` writes one")),
        State::Foreign if *name == SKILL => {
            let is_old = old_setup::is_old_template(&files::read(&part.file).ok()?);
            (!is_old).then(|| {
                format!(
                    "it has no receipt and isn't the text of this version. If it isn't yours, delete it and run `{command}`"
                )
            })
        }
        _ => None,
    }
}

#[derive(Debug)]
pub struct Status {
    pub files: Vec<AgentFile>,
    /// The versions of codemap that wrote them last.
    pub versions: Vec<String>,
}

pub fn status(root: &Path, folder: Option<&Path>) -> Result<Status, Refusal> {
    let mut installed = Installed::look(root, folder)?;
    let mut files = installed.each_written(root, |part, written, _, path| {
        let state = State::of(&part.part, Some(written))?;
        let note = match state {
            State::UpToDate => None,
            State::Changed => Some("by hand, since Codemap wrote it".to_owned()),
            _ => Some(format!("write it again with `{}`", part.command)),
        };
        Ok(Some(AgentFile { state: state.name(), path, note }))
    });
    files.extend(installed.unrecorded(root, "no receipt"));
    let mut versions: Vec<String> = Vec::new();
    for version in installed.places.iter().filter_map(|place| place.receipt.version()) {
        if !versions.iter().any(|known| known == version) {
            versions.push(version.to_owned());
        }
    }
    Ok(Status { files, versions })
}

pub fn uninstall(root: &Path, folder: Option<&Path>) -> Result<Vec<AgentFile>, Refusal> {
    let mut installed = Installed::look(root, folder)?;
    let without_receipt = installed.unrecorded(root, "kept");
    let mut files = installed.each_written(root, |part, written, receipt, path| {
        let file = &part.part.file;
        match State::of(&part.part, Some(written))? {
            State::Changed => {
                return Ok(Some(AgentFile::kept(path, "it was changed since Codemap wrote it")));
            }
            State::Missing => {
                receipt.forget(part.name, None)?;
                return Ok(None);
            }
            _ => {}
        }
        let content = part.part.cut(&files::read(file)?, written.created)?;
        receipt.forget(part.name, Some(Change { file: file.clone(), content }))?;
        Ok(Some(AgentFile { state: "removed", path, note: None }))
    });
    files.extend(without_receipt);
    Ok(files)
}
