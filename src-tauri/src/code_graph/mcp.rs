//! The project-scoped `graphify` MCP server and the report excerpt an agent
//! hears about once per session.

use std::path::{Path, PathBuf};

use super::config::{self, GRAPH_FILE, REPORT_FILE};
use crate::shared_mcp::LaunchSpec;

pub const SERVER_NAME: &str = "graphify";
pub const SUMMARY_CHARS: usize = 1_500;
/// Report sections worth a turn's context; the rest point at CLI commands
/// that would write into the project.
const SUMMARY_SECTIONS: [&str; 3] = ["Summary", "God Nodes", "Community Hubs"];

/// The store folder of the nearest project at or above `cwd` with a built
/// graph, so a session in a subfolder still finds its project's graph.
pub fn ready_dir(data_dir: &Path, cwd: &str) -> Option<PathBuf> {
    let key = config::root_key(cwd).ok()?;
    key.ancestors()
        .map(|dir| config::project_dir(data_dir, dir))
        .find(|out| out.join(GRAPH_FILE).is_file())
}

pub fn launch_spec(out: &Path, runner: (PathBuf, Vec<String>)) -> LaunchSpec {
    let (command, mut args) = runner;
    args.push(out.join(GRAPH_FILE).to_string_lossy().into_owned());
    LaunchSpec {
        name: SERVER_NAME.into(),
        command: command.to_string_lossy().into_owned(),
        args,
        env: vec![
            ("GRAPHIFY_OUT".into(), out.to_string_lossy().into_owned()),
            ("GRAPHIFY_QUERY_LOG_DISABLE".into(), "1".into()),
        ],
    }
}

/// The report's summary, hubs and core nodes, capped at `SUMMARY_CHARS`.
pub fn report_excerpt(report: &str) -> String {
    let mut out = String::new();
    let mut keep = false;
    for line in report.lines() {
        if let Some(heading) = line.strip_prefix("## ") {
            keep = SUMMARY_SECTIONS.iter().any(|s| heading.starts_with(s));
        }
        if keep {
            out.push_str(line);
            out.push('\n');
        }
    }
    let out = out.trim();
    if out.chars().count() <= SUMMARY_CHARS {
        return out.to_string();
    }
    let mut cut: String = out.chars().take(SUMMARY_CHARS - 1).collect();
    cut.push('…');
    cut
}

pub fn summary(data_dir: &Path, cwd: &str) -> Option<String> {
    let out = ready_dir(data_dir, cwd)?;
    let report = std::fs::read_to_string(out.join(REPORT_FILE)).ok()?;
    let excerpt = report_excerpt(&report);
    (!excerpt.is_empty()).then_some(excerpt)
}
