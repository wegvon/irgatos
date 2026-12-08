//! Git-backed recordings of workspace changes during a turn. These snapshots
//! record what changed. Shared reviews require successful edit evidence for
//! each displayed file, without inferring which process owns individual lines.
use super::*;
use std::collections::HashMap;
use std::io::Write;
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(test)]
mod tests;

/// Refs that keep each turn's snapshot commits reachable. They live outside
/// `refs/heads` and `refs/tags`, so branches, the index and pushes never see them.
pub(super) const CHECKPOINT_REFS: &str = "refs/irgatos/checkpoints";
/// The namespace written by earlier releases. It is still read and collected.
const LEGACY_CHECKPOINT_REFS: &str = "refs/irgat/checkpoints";
/// Completed turns kept per session. Older turns lose their refs, so Git's
/// own garbage collection can drop their snapshot objects.
pub(super) const MAX_TURN_CHECKPOINTS: usize = 50;
pub(super) const MAX_CHECKPOINT_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedTurn {
    id: String,
    before: Option<String>,
    after: Option<String>,
    head: Option<String>,
    shared: bool,
    error: Option<String>,
    #[serde(default)]
    dismissed: BTreeSet<String>,
    /// Files reported by this session's successful structured edit tools.
    /// Older shared snapshots have no attribution evidence and stay out of the card.
    #[serde(default)]
    edited: BTreeSet<String>,
}

#[derive(Serialize, Deserialize)]
struct TurnReview {
    cwd: String,
    repo: String,
    /// Shared Git directory, so refs can be removed after a linked worktree is.
    #[serde(default)]
    common: Option<String>,
    active: Option<RecordedTurn>,
    latest: Option<RecordedTurn>,
}

#[derive(Serialize, Deserialize)]
struct SavedTurn {
    cwd: String,
    repo: String,
    #[serde(default)]
    common: Option<String>,
    turn: RecordedTurn,
}

#[derive(Clone, PartialEq, Eq)]
struct Blob {
    mode: String,
    oid: String,
}

struct Change {
    relative: String,
    before: Option<Blob>,
    after: Option<Blob>,
    status: String,
    additions: i64,
    deletions: i64,
}

impl CheckpointStore {
    pub(super) fn begin_turn(&self, session_id: &str, cwd: &str, id: &str) -> Result<(), String> {
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        let discovered = run_git(&root, &["rev-parse", "--show-toplevel"]);
        if let Err(error) = &discovered {
            if error.contains("not a git repository")
                && read_review(&self.session_dir(session_id))?.is_none()
            {
                // Preserve structured-edit review for folders without Git.
                return self.ensure_manifest(session_id, cwd);
            }
        }
        let dir = self.session_dir(session_id);
        let mut review = read_review(&dir)?
            .filter(|saved| saved.cwd == path_to_js(&root))
            .unwrap_or(TurnReview {
                cwd: path_to_js(&root),
                repo: String::new(),
                common: None,
                active: None,
                latest: None,
            });
        let pending = review
            .active
            .clone()
            .filter(|turn| turn.before.is_some() && turn.error.is_none());
        if let Some(pending) = &pending {
            // A reload can interrupt checkpoint completion after the provider
            // already wrote files. Continue from that original boundary.
            self.finish_turn(session_id, cwd, &pending.id)?;
            review = read_review(&dir)?.ok_or("Missing continued turn review")?;
        }
        let mut turn = RecordedTurn {
            id: id.into(),
            before: pending.as_ref().and_then(|turn| turn.before.clone()),
            after: None,
            head: if let Some(pending) = &pending {
                pending.head.clone()
            } else {
                run_git(&root, &["rev-parse", "--verify", "HEAD"])
                    .ok()
                    .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
            },
            shared: pending.as_ref().is_some_and(|turn| turn.shared),
            error: None,
            dismissed: BTreeSet::new(),
            edited: pending
                .as_ref()
                .map(|turn| turn.edited.clone())
                .unwrap_or_default(),
        };
        // Publish the pending state first. A failed baseline must not leave the
        // previous turn's card underneath the new response.
        review.active = Some(turn.clone());
        write_review(&dir, &review)?;
        let capture = (|| {
            review.repo = String::from_utf8(discovered?)
                .map_err(|e| e.to_string())?
                .trim_end_matches(['\r', '\n'])
                .to_string();
            review.common = run_git(
                &root,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
            )
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .map(|common| common.trim_end_matches(['\r', '\n']).to_string());
            // Shared checkouts can include another session's writes. Keep the
            // recorded diff exact, but never offer to restore those turns.
            for (other_dir, mut other) in self.active_turns(&root, session_id)? {
                turn.shared = true;
                if let Some(active) = other.active.as_mut() {
                    active.shared = true;
                }
                write_review(&other_dir, &other)?;
            }
            let reference = turn_ref(session_id, id, "before");
            if let Some(before) = &turn.before {
                run_git(&root, &["update-ref", &reference, before])?;
                Ok(before.clone())
            } else {
                capture_workspace(&root, &reference)
            }
        })();
        match capture {
            Ok(oid) => turn.before = Some(oid),
            Err(error) => turn.error = Some(error),
        }
        review.active = Some(turn.clone());
        write_review(&dir, &review)?;
        match turn.error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub(super) fn finish_turn(&self, session_id: &str, cwd: &str, id: &str) -> Result<(), String> {
        let dir = self.session_dir(session_id);
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(());
        };
        let Some(mut turn) = review.active.take().filter(|turn| turn.id == id) else {
            return Ok(());
        };
        if turn.before.is_some() {
            match capture_workspace(Path::new(&review.cwd), &turn_ref(session_id, id, "after")) {
                Ok(oid) => turn.after = Some(oid),
                Err(error) => turn.error = Some(error),
            }
        }
        let error = turn.error.clone();
        write_json(
            &dir.join("turns").join(format!("{id}.json")),
            &SavedTurn {
                cwd: review.cwd.clone(),
                repo: review.repo.clone(),
                common: review.common.clone(),
                turn: turn.clone(),
            },
        )?;
        review.latest = Some(turn);
        write_review(&dir, &review)?;
        if let Err(prune) =
            self.prune_session_checkpoints(session_id, MAX_TURN_CHECKPOINTS, MAX_CHECKPOINT_AGE)
        {
            eprintln!("Checkpoint cleanup will need a retry: {prune}");
        }
        match error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub(super) fn has_turn_review(&self, session_id: &str, cwd: &str) -> Result<bool, String> {
        Ok(self.matching_turn_review(session_id, cwd)?.is_some())
    }

    pub(super) fn capture_turn_paths(
        &self,
        session_id: &str,
        cwd: &str,
        paths: &[String],
    ) -> Result<bool, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(false);
        };
        let Some(active) = review.active.as_mut() else {
            // Late tool events must not change the last completed turn.
            return Ok(true);
        };
        let workspace = project_root(cwd)?;
        let mut dirty = false;
        for path in paths {
            if let Ok(relative) = resolve_edit_path(&workspace, Path::new(&review.cwd), path) {
                dirty |= active.edited.insert(relative);
            }
        }
        if dirty {
            write_review(&self.session_dir(session_id), &review)?;
        }
        Ok(true)
    }

    /// Repair the interrupted-turn state left by versions that replaced its
    /// baseline on Continue. Only transcript-confirmed edits can be recovered.
    pub(super) fn recover_orphaned_turn(
        &self,
        session_id: &str,
        cwd: &str,
        paths: &[String],
    ) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(());
        };
        if review.active.is_some() {
            return Ok(());
        }
        let turn = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        if !turn.edited.is_empty() || !changes(root, turn)?.is_empty() {
            return Ok(());
        }
        let workspace = project_root(cwd)?;
        let edited: BTreeSet<_> = paths
            .iter()
            .filter_map(|path| resolve_edit_path(&workspace, root, path).ok())
            .collect();
        if edited.is_empty() {
            return Ok(());
        }
        let prefixes = session_ref_prefixes(session_id);
        let refs = run_git(
            root,
            &[
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname) %(objectname)",
                &prefixes[0],
                &prefixes[1],
            ],
        )?;
        let refs: Vec<_> = String::from_utf8_lossy(&refs)
            .lines()
            .filter_map(|line| {
                line.split_once(' ')
                    .map(|(name, oid)| (name.to_string(), oid.to_string()))
            })
            .collect();
        let names: HashSet<_> = refs.iter().map(|(name, _)| name.as_str()).collect();
        let dir = self.session_dir(session_id);
        for (reference, before) in &refs {
            let Some(id) = prefixes.iter().find_map(|prefix| {
                reference
                    .strip_prefix(prefix.as_str())
                    .and_then(|name| name.strip_suffix("/before"))
            }) else {
                continue;
            };
            if id == turn.id
                || prefixes
                    .iter()
                    .any(|prefix| names.contains(format!("{prefix}{id}/after").as_str()))
                || dir.join("turns").join(format!("{id}.json")).exists()
            {
                continue;
            }
            validate_id(id, "turn")?;
            let mut recovered = turn.clone();
            recovered.before = Some(before.clone());
            recovered.edited = edited.clone();
            // The orphan lost its original HEAD and overlap metadata. Review
            // remains available, but recovery must never make Undo available.
            recovered.head = None;
            recovered.shared = true;
            if !changes(root, &recovered)?
                .iter()
                .any(|change| edited.contains(&change.relative))
            {
                continue;
            }
            let mut archived = recovered.clone();
            archived.id = id.into();
            for saved in [archived, recovered.clone()] {
                write_json(
                    &dir.join("turns").join(format!("{}.json", saved.id)),
                    &SavedTurn {
                        cwd: review.cwd.clone(),
                        repo: review.repo.clone(),
                        common: review.common.clone(),
                        turn: saved,
                    },
                )?;
            }
            review.latest = Some(recovered);
            return write_review(&dir, &review);
        }
        Ok(())
    }

    fn matching_turn_review(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> Result<Option<TurnReview>, String> {
        let Some(review) = read_review(&self.session_dir(session_id))? else {
            return Ok(None);
        };
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        Ok((review.cwd == path_to_js(&root)).then_some(review))
    }

    fn active_turns(
        &self,
        root: &Path,
        except: &str,
    ) -> Result<Vec<(PathBuf, TurnReview)>, String> {
        let root = review_comparison_path(root);
        let mut active = Vec::new();
        if !self.root.exists() {
            return Ok(active);
        }
        for entry in std::fs::read_dir(&self.root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_name() == except {
                continue;
            }
            if let Some(review) = read_review(&entry.path())? {
                let other = review_comparison_path(Path::new(&review.cwd));
                if review.active.is_some() && (root.starts_with(&other) || other.starts_with(&root))
                {
                    active.push((entry.path(), review));
                }
            }
        }
        Ok(active)
    }

    pub(super) fn turn_status(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let turn = completed_turn(&review)?;
        let root = PathBuf::from(&review.cwd);
        let head = run_git(&root, &["rev-parse", "--verify", "HEAD"])
            .ok()
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string());
        let recorded = changes(&root, turn)?;
        let resolved = resolved_turn_paths(&root, turn, &recorded, head.as_deref())?;
        if !resolved.is_empty() {
            // Dismiss accepted work durably so later edits cannot resurrect
            // this turn's card. Its saved snapshots remain available to review.
            review.latest.as_mut().unwrap().dismissed.extend(resolved);
            write_review(&self.session_dir(session_id), &review)?;
        }
        let turn = completed_turn(&review)?;
        let can_restore =
            !turn.shared && head == turn.head && self.active_turns(&root, session_id)?.is_empty();
        let shown: Vec<_> = recorded
            .into_iter()
            .filter(|change| !turn.dismissed.contains(&change.relative))
            .filter(|change| !turn.shared || turn.edited.contains(&change.relative))
            .collect();
        let restorable = if can_restore {
            restorable_paths(&root, &shown)?
        } else {
            HashSet::new()
        };
        let files = shown
            .into_iter()
            .map(|change| {
                let undoable = restorable.contains(&change.relative);
                CheckpointFile {
                    path: path_to_js(&root.join(&change.relative)),
                    relative: change.relative,
                    status: change.status,
                    additions: change.additions,
                    deletions: change.deletions,
                    exact: true,
                    undoable,
                }
            })
            .collect();
        Ok(Some(CheckpointStatus { files }))
    }

    pub(super) fn turn_file_diff(
        &self,
        session_id: &str,
        cwd: &str,
        relative: &str,
    ) -> Result<Option<CheckpointFileDiff>, String> {
        let Some(review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let turn = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        let relative = resolve_turn_path(relative)?;
        let change = changes(root, turn)?
            .into_iter()
            .find(|change| change.relative == relative)
            .ok_or("This file did not change during the recorded turn")?;
        let original = read_blob(root, change.before.as_ref())?;
        let current = read_blob(root, change.after.as_ref())?;
        let too_large =
            matches!(original, FileState::Skipped) || matches!(current, FileState::Skipped);
        let binary = state_is_binary(&original) || state_is_binary(&current);
        let (original, current) = if too_large || binary {
            (String::new(), String::new())
        } else {
            (state_text(original), state_text(current))
        };
        Ok(Some(CheckpointFileDiff {
            path: path_to_js(&root.join(&relative)),
            relative,
            status: change.status,
            original,
            current,
            binary,
            too_large,
        }))
    }

    pub(super) fn keep_turn(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let recorded = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        let dismissed = match relative {
            Some(relative) => vec![resolve_turn_path(relative)?],
            None => changes(root, recorded)?
                .into_iter()
                .map(|change| change.relative)
                .collect(),
        };
        review.latest.as_mut().unwrap().dismissed.extend(dismissed);
        write_review(&self.session_dir(session_id), &review)?;
        self.turn_status(session_id, cwd)
    }

    pub(super) fn undo_turn(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let status = self.turn_status(session_id, cwd)?.unwrap();
        let root = Path::new(&review.cwd);
        let relative = relative.map(resolve_turn_path).transpose()?;
        let selected: Vec<_> = status
            .files
            .iter()
            .filter(|file| {
                relative
                    .as_ref()
                    .is_none_or(|relative| *relative == file.relative)
            })
            .collect();
        if selected.iter().any(|file| !file.undoable) {
            return Err("Cannot safely undo this turn: the workspace was shared, the branch moved, or a recorded file changed afterward".into());
        }
        let turn = completed_turn(&review)?;
        let selected: HashSet<_> = selected.iter().map(|file| file.relative.as_str()).collect();
        let changes: Vec<_> = changes(root, turn)?
            .into_iter()
            .filter(|change| selected.contains(change.relative.as_str()))
            .collect();
        // Validate all paths again before restoring any, preserving later edits
        // and refusing symlink traversal. The user's Git index is never reset.
        if restorable_paths(root, &changes)?.len() != changes.len() {
            return Err("Cannot safely undo: a recorded file changed after the checkpoint".into());
        }
        let before = turn.before.as_deref().ok_or("Missing turn baseline")?;
        // One worktree-only restore for every recorded path. Unlike
        // `git checkout <tree> -- <paths>`, it never writes `.git/index`.
        let mut pathspecs = Vec::new();
        for change in changes.iter().filter(|change| change.before.is_some()) {
            pathspecs.extend_from_slice(change.relative.as_bytes());
            pathspecs.push(0);
        }
        if !pathspecs.is_empty() {
            run_git_with_input(
                root,
                &[
                    "restore",
                    "--source",
                    before,
                    "--worktree",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                &pathspecs,
            )?;
        }
        let baseline = run_git(root, &["show", "-s", "--format=%ct", before])
            .ok()
            .and_then(|bytes| String::from_utf8_lossy(&bytes).trim().parse().ok());
        for change in changes.iter().filter(|change| change.before.is_none()) {
            std::fs::remove_file(root.join(&change.relative)).map_err(|e| e.to_string())?;
            remove_created_dirs(root, &change.relative, before, baseline);
        }
        self.keep_turn(session_id, cwd, relative.as_deref())
    }

    pub(super) fn forget_turns(&self, session_id: &str) -> Result<(), String> {
        let dir = self.session_dir(session_id);
        let mut repos = BTreeSet::new();
        if let Some(review) = read_review(&dir)? {
            repos.extend(ref_root(
                &review.cwd,
                &review.repo,
                review.common.as_deref(),
            ));
        }
        let history = dir.join("turns");
        if history.exists() {
            for entry in std::fs::read_dir(history).map_err(|e| e.to_string())? {
                let saved: SavedTurn = serde_json::from_slice(
                    &std::fs::read(entry.map_err(|e| e.to_string())?.path())
                        .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;
                repos.extend(ref_root(&saved.cwd, &saved.repo, saved.common.as_deref()));
            }
        }
        for repo in repos {
            let repo = repo.as_path();
            let refs = session_refs(repo, session_id)?;
            delete_refs(repo, refs.iter().map(|entry| entry.name.as_str()))?;
        }
        Ok(())
    }

    /// Drop the refs and saved records of turns beyond `max_turns` or older
    /// than `max_age`. The active and latest turns always stay reviewable.
    /// Returns the pruned turn ids.
    pub(super) fn prune_session_checkpoints(
        &self,
        session_id: &str,
        max_turns: usize,
        max_age: Duration,
    ) -> Result<Vec<String>, String> {
        let dir = self.session_dir(session_id);
        let Some(review) = read_review(&dir)? else {
            return Ok(Vec::new());
        };
        let Some(root) = ref_root(&review.cwd, &review.repo, review.common.as_deref()) else {
            return Ok(Vec::new());
        };
        let root = root.as_path();
        let retained: Vec<&RecordedTurn> = [review.active.as_ref(), review.latest.as_ref()]
            .into_iter()
            .flatten()
            .collect();
        // A recovered review can reuse another turn's baseline, so retained
        // snapshots are protected by commit as well as by turn id.
        let protected: HashSet<&str> = retained
            .iter()
            .flat_map(|turn| [turn.before.as_deref(), turn.after.as_deref()])
            .flatten()
            .collect();
        let refs = session_refs(root, session_id)?;
        let mut keep: HashSet<&str> = retained.iter().map(|turn| turn.id.as_str()).collect();
        keep.extend(
            refs.iter()
                .filter(|entry| protected.contains(entry.oid.as_str()))
                .map(|entry| entry.turn.as_str()),
        );
        let mut newest: HashMap<&str, u64> = HashMap::new();
        for entry in &refs {
            let time = newest.entry(entry.turn.as_str()).or_default();
            *time = (*time).max(entry.time);
        }
        let mut turns: Vec<_> = newest.into_iter().collect();
        // Retained turns count toward the limit first, then the newest.
        turns.sort_by(|a, b| {
            keep.contains(b.0)
                .cmp(&keep.contains(a.0))
                .then(b.1.cmp(&a.1))
                .then(a.0.cmp(b.0))
        });
        let cutoff = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .saturating_sub(max_age)
            .as_secs();
        let pruned: BTreeSet<String> = turns
            .iter()
            .enumerate()
            .filter(|(rank, (id, time))| {
                !keep.contains(id) && (*rank >= max_turns || *time < cutoff)
            })
            .map(|(_, (id, _))| id.to_string())
            .collect();
        delete_refs(
            root,
            refs.iter()
                .filter(|entry| pruned.contains(&entry.turn))
                .map(|entry| entry.name.as_str()),
        )?;
        for id in &pruned {
            let saved = dir.join("turns").join(format!("{id}.json"));
            if saved.exists() {
                std::fs::remove_file(saved).map_err(|e| e.to_string())?;
            }
        }
        Ok(pruned.into_iter().collect())
    }
}

fn review_comparison_path(path: &Path) -> PathBuf {
    // path_to_js replaces Windows separators, including in canonical verbatim
    // paths. Restore native separators before comparing path components.
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().replace('/', "\\"))
    } else {
        path.to_path_buf()
    }
}

fn completed_turn(review: &TurnReview) -> Result<&RecordedTurn, String> {
    let turn = review
        .active
        .as_ref()
        .or(review.latest.as_ref())
        .ok_or("No recorded turn is available")?;
    if let Some(error) = &turn.error {
        return Err(format!("Could not record workspace changes: {error}"));
    }
    if review.active.is_some() {
        return Err("The turn ended without a final workspace checkpoint".into());
    }
    if turn.before.is_none() || turn.after.is_none() {
        return Err("The turn's workspace checkpoints are incomplete".into());
    }
    Ok(turn)
}

fn turn_ref(session: &str, turn: &str, side: &str) -> String {
    format!("{CHECKPOINT_REFS}/{session}/{turn}/{side}")
}

fn session_ref_prefixes(session: &str) -> [String; 2] {
    [
        format!("{CHECKPOINT_REFS}/{session}/"),
        format!("{LEGACY_CHECKPOINT_REFS}/{session}/"),
    ]
}

struct SessionRef {
    turn: String,
    name: String,
    oid: String,
    time: u64,
}

/// Where a session's refs can be edited: its checkout, or the shared Git
/// directory after a linked worktree was removed.
fn ref_root(cwd: &str, repo: &str, common: Option<&str>) -> Option<PathBuf> {
    [Some(cwd), Some(repo), common]
        .into_iter()
        .flatten()
        .map(PathBuf::from)
        .find(|path| !path.as_os_str().is_empty() && path.is_dir())
}

/// Every checkpoint ref a session owns in this repository, in both namespaces.
fn session_refs(root: &Path, session: &str) -> Result<Vec<SessionRef>, String> {
    let prefixes = session_ref_prefixes(session);
    let out = run_git(
        root,
        &[
            "for-each-ref",
            "--format=%(refname) %(objectname) %(committerdate:unix)",
            &prefixes[0],
            &prefixes[1],
        ],
    )?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split(' ');
            let (name, oid, time) = (fields.next()?, fields.next()?, fields.next()?);
            let turn = prefixes
                .iter()
                .find_map(|prefix| name.strip_prefix(prefix.as_str()))?
                .split('/')
                .next()?;
            Some(SessionRef {
                turn: turn.to_string(),
                name: name.to_string(),
                oid: oid.to_string(),
                time: time.parse().unwrap_or(0),
            })
        })
        .collect())
}

/// Delete refs in one transaction. Ref names cannot contain whitespace.
fn delete_refs<'a>(root: &Path, refs: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    let input: String = refs
        .into_iter()
        .map(|reference| format!("delete {reference}\n"))
        .collect();
    if input.is_empty() {
        return Ok(());
    }
    run_git_with_input(root, &["update-ref", "--stdin"], input.as_bytes()).map(|_| ())
}

/// Remove directories the turn created for files it created. Git trees do
/// not record empty folders, so a folder must also have been born after the
/// baseline's (whole-second) timestamp. Without birth times nothing is removed.
fn remove_created_dirs(root: &Path, relative: &str, before: &str, baseline: Option<u64>) {
    let Some(baseline) = baseline else {
        return;
    };
    let mut parent = Path::new(relative).parent();
    while let Some(dir) = parent.filter(|dir| !dir.as_os_str().is_empty()) {
        let born = std::fs::metadata(root.join(dir))
            .and_then(|meta| meta.created())
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|time| time.as_secs());
        let recorded = format!("{before}:./{}", path_to_js(dir));
        if born.is_none_or(|born| born <= baseline)
            || run_git(root, &["cat-file", "-e", &recorded]).is_ok()
            || std::fs::remove_dir(root.join(dir)).is_err()
        {
            break;
        }
        parent = dir.parent();
    }
}

// Git's NUL-delimited output already contains literal paths. Never trim them
// or interpret rename notation: those characters can be part of a filename.
fn resolve_turn_path(relative: &str) -> Result<String, String> {
    if relative.is_empty()
        || relative.contains('\0')
        || Path::new(relative).is_absolute()
        || Path::new(relative)
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
        || relative
            .split('/')
            .any(|part| part.is_empty() || matches!(part, "." | ".." | ".git"))
    {
        return Err("Invalid checkpoint path".into());
    }
    Ok(relative.into())
}

fn resolve_edit_path(workspace: &Path, root: &Path, path: &str) -> Result<String, String> {
    let path = expand_home(path);
    let relative = if path.is_absolute() {
        let relative = path
            .strip_prefix(workspace)
            .or_else(|_| path.strip_prefix(root))
            .map_err(|_| "Path is outside the project")?;
        path_to_js(relative)
    } else {
        path_to_js(&path)
    };
    resolve_turn_path(&relative)
}

fn git_command(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(crate::harness::gui_tool("git"));
    crate::hide_window_console(&mut command);
    command
        .args(["--no-pager", "-C"])
        .arg(root)
        .args(["-c", "core.fsmonitor=false"])
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("PATH", crate::harness::gui_search_path());
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        command.env_remove(name);
    }
    command
}

fn checked_output(command: &mut Command) -> Result<Vec<u8>, String> {
    let output = command.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(output.stdout)
}

pub(super) fn run_git(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    checked_output(&mut git_command(root, args))
}

fn run_git_with_input(root: &Path, args: &[&str], input: &[u8]) -> Result<Vec<u8>, String> {
    let mut child = git_command(root, args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("Git input is unavailable")?;
    let input = input.to_vec();
    // Write from another thread so a large reply cannot block a large request.
    let writer = std::thread::spawn(move || stdin.write_all(&input));
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    let written = writer.join().map_err(|_| "Git input writer panicked")?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    written.map_err(|e| e.to_string())?;
    Ok(output.stdout)
}

/// Whether `root` is inside a Git working tree that turn checkpoints can record.
pub(super) fn is_git_workspace(root: &Path) -> bool {
    run_git(root, &["rev-parse", "--is-inside-work-tree"])
        .is_ok_and(|bytes| bytes.starts_with(b"true"))
}

struct PrivateIndex(PathBuf);
impl Drop for PrivateIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(self.0.with_extension("lock"));
    }
}

pub(super) fn capture_workspace(root: &Path, reference: &str) -> Result<String, String> {
    if run_git(root, &["config", "--bool", "core.sparseCheckout"])
        .ok()
        .is_some_and(|bytes| bytes.starts_with(b"true"))
    {
        return Err("Workspace checkpoints are unavailable for sparse checkouts".into());
    }
    let index = PrivateIndex(
        std::env::temp_dir().join(format!("irgat-checkpoint-{}", uuid::Uuid::new_v4())),
    );
    let run = |args: &[&str]| {
        checked_output(
            git_command(root, args)
                .env("GIT_INDEX_FILE", &index.0)
                .env("GIT_AUTHOR_NAME", "Irgatos")
                .env("GIT_AUTHOR_EMAIL", "checkpoint@irgat.local")
                .env("GIT_COMMITTER_NAME", "Irgatos")
                .env("GIT_COMMITTER_EMAIL", "checkpoint@irgat.local"),
        )
    };
    if run_git(root, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        run(&["read-tree", "HEAD"])?;
    } else {
        run(&["read-tree", "--empty"])?;
    }
    let durable = [
        "-c",
        "core.fsync=objects,reference",
        "-c",
        "core.fsyncMethod=fsync",
    ];
    run(&[durable.as_slice(), &["add", "-A", "--", "."]].concat())?;
    let tree = String::from_utf8(run(&[durable.as_slice(), &["write-tree"]].concat())?)
        .map_err(|e| e.to_string())?;
    let commit = String::from_utf8(run(&[
        durable.as_slice(),
        &[
            "commit-tree",
            tree.trim(),
            "-m",
            "Irgatos workspace checkpoint",
        ],
    ]
    .concat())?)
    .map_err(|e| e.to_string())?;
    run(&[
        durable.as_slice(),
        &["update-ref", reference, commit.trim()],
    ]
    .concat())?;
    Ok(commit.trim().to_string())
}

fn changes(root: &Path, turn: &RecordedTurn) -> Result<Vec<Change>, String> {
    let before = turn.before.as_deref().ok_or("Missing turn baseline")?;
    let after = turn.after.as_deref().ok_or("Missing turn result")?;
    let args = [
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-abbrev",
        "-z",
    ];
    let raw = run_git(
        root,
        &[args.as_slice(), &["--raw", before, after, "--", "."]].concat(),
    )?;
    let numstat = run_git(
        root,
        &[args.as_slice(), &["--numstat", before, after, "--", "."]].concat(),
    )?;
    let mut stats = BTreeMap::new();
    for row in numstat
        .split(|byte| *byte == 0)
        .filter(|row| !row.is_empty())
    {
        let mut fields = row.splitn(3, |byte| *byte == b'\t');
        let additions = fields.next().ok_or("Invalid checkpoint line counts")?;
        let deletions = fields.next().ok_or("Invalid checkpoint line counts")?;
        let path = fields.next().ok_or("Invalid checkpoint path")?;
        let count = |bytes: &[u8]| -> Result<i64, String> {
            if bytes == b"-" {
                return Ok(0);
            }
            String::from_utf8_lossy(bytes)
                .parse()
                .map_err(|_| "Invalid checkpoint line counts".into())
        };
        stats.insert(path.to_vec(), (count(additions)?, count(deletions)?));
    }
    let mut records = raw.split(|byte| *byte == 0).filter(|row| !row.is_empty());
    let mut out = Vec::new();
    while let Some(header) = records.next() {
        let path = records.next().ok_or("Invalid checkpoint path")?;
        let fields: Vec<_> = std::str::from_utf8(header)
            .map_err(|e| e.to_string())?
            .split_whitespace()
            .collect();
        if fields.len() != 5 || !fields[0].starts_with(':') {
            return Err("Invalid checkpoint file status".into());
        }
        let blob = |mode: &str, oid: &str| {
            (mode != "000000").then(|| Blob {
                mode: mode.into(),
                oid: oid.into(),
            })
        };
        let (additions, deletions) = stats.remove(path).ok_or("Missing checkpoint line counts")?;
        out.push(Change {
            relative: String::from_utf8(path.to_vec()).map_err(|e| e.to_string())?,
            before: blob(&fields[0][1..], fields[2]),
            after: blob(fields[1], fields[3]),
            status: match fields[4] {
                "A" => "added",
                "D" => "deleted",
                _ => "modified",
            }
            .into(),
            additions,
            deletions,
        });
    }
    out.sort_by(|a, b| a.relative.cmp(&b.relative));
    Ok(out)
}

fn resolved_turn_paths(
    root: &Path,
    turn: &RecordedTurn,
    recorded: &[Change],
    head: Option<&str>,
) -> Result<Vec<String>, String> {
    let Some(head) = head.filter(|head| Some(*head) != turn.head.as_deref()) else {
        return Ok(Vec::new());
    };
    if recorded
        .iter()
        .all(|change| turn.dismissed.contains(&change.relative))
    {
        return Ok(Vec::new());
    }
    let diff = [
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
    ];
    let after = turn.after.as_deref().ok_or("Missing turn result")?;
    let differs_from_result =
        git_paths(root, &[diff.as_slice(), &[after, head, "--", "."]].concat())?;
    let mut pending = git_paths(root, &[diff.as_slice(), &[head, "--", "."]].concat())?;
    pending.extend(git_paths(
        root,
        &[
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".",
        ],
    )?);
    // A file is resolved when its recorded result is in HEAD, even if someone
    // edited it again, or when it is clean after a commit that included more edits.
    Ok(recorded
        .iter()
        .filter(|change| {
            !turn.dismissed.contains(&change.relative)
                && (!differs_from_result.contains(&change.relative)
                    || !pending.contains(&change.relative))
        })
        .map(|change| change.relative.clone())
        .collect())
}

fn git_paths(root: &Path, args: &[&str]) -> Result<HashSet<String>, String> {
    run_git(root, args)?
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8(path.to_vec()).map_err(|e| e.to_string()))
        .collect()
}

/// Recorded changes whose worktree file still holds the turn's result, so a
/// restore cannot overwrite later edits. Files are hashed in one Git process.
fn restorable_paths<'a>(
    root: &Path,
    changes: impl IntoIterator<Item = &'a Change>,
) -> Result<HashSet<String>, String> {
    let mut out = HashSet::new();
    let mut expected = Vec::new();
    for change in changes {
        if path_contains_symlink(root, &change.relative)
            || [change.before.as_ref(), change.after.as_ref()]
                .into_iter()
                .flatten()
                .any(|blob| !matches!(blob.mode.as_str(), "100644" | "100755"))
        {
            continue;
        }
        let path = root.join(&change.relative);
        match (&change.after, std::fs::symlink_metadata(&path)) {
            (None, Err(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                out.insert(change.relative.clone());
            }
            (Some(after), Ok(meta)) if meta.is_file() => {
                let mode = if file_mode(&path).is_some_and(|mode| mode & 0o111 != 0) {
                    "100755"
                } else {
                    "100644"
                };
                if mode == after.mode {
                    expected.push((change.relative.as_str(), after.oid.as_str()));
                }
            }
            _ => {}
        }
    }
    if expected.is_empty() {
        return Ok(out);
    }
    // `--stdin-paths` reads repository-relative lines. Paths it cannot carry
    // are hashed alone.
    let prefix = String::from_utf8(run_git(root, &["rev-parse", "--show-prefix"])?)
        .map_err(|e| e.to_string())?;
    let prefix = prefix.strip_suffix('\n').unwrap_or(&prefix);
    let (batched, mut single): (Vec<_>, Vec<_>) =
        expected.into_iter().partition(|(relative, _)| {
            let line = format!("{prefix}{relative}");
            !line.contains(['\n', '\r']) && !line.starts_with('"')
        });
    if !batched.is_empty() {
        let input: String = batched
            .iter()
            .map(|(relative, _)| format!("{prefix}{relative}\n"))
            .collect();
        let oids = run_git_with_input(root, &["hash-object", "--stdin-paths"], input.as_bytes())
            .map(|oids| {
                String::from_utf8_lossy(&oids)
                    .lines()
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            });
        match oids {
            Ok(oids) if oids.len() == batched.len() => {
                for ((relative, oid), current) in batched.into_iter().zip(oids) {
                    if current == oid {
                        out.insert(relative.to_string());
                    }
                }
            }
            // One unreadable file must only make that file non-restorable.
            _ => single.extend(batched),
        }
    }
    for (relative, oid) in single {
        if run_git(
            root,
            &["hash-object", &format!("--path={relative}"), "--", relative],
        )
        .is_ok_and(|bytes| String::from_utf8_lossy(&bytes).trim() == oid)
        {
            out.insert(relative.to_string());
        }
    }
    Ok(out)
}

fn read_blob(root: &Path, blob: Option<&Blob>) -> Result<FileState, String> {
    let Some(blob) = blob else {
        return Ok(FileState::Missing);
    };
    if blob.mode == "160000" {
        return Ok(FileState::Contents(
            format!("Subproject commit {}\n", blob.oid).into_bytes(),
        ));
    }
    let size = run_git(root, &["cat-file", "-s", &blob.oid])?;
    let size: u64 = String::from_utf8_lossy(&size)
        .trim()
        .parse()
        .map_err(|_| "Invalid checkpoint blob size")?;
    if size > MAX_TEXT_FILE_BYTES {
        return Ok(FileState::Skipped);
    }
    Ok(FileState::Contents(run_git(
        root,
        &["cat-file", "blob", &blob.oid],
    )?))
}

fn read_review(dir: &Path) -> Result<Option<TurnReview>, String> {
    state_file::read_json_or_recover(&dir.join("turn-review.json")).map(|(review, _)| review)
}

fn write_review(dir: &Path, review: &TurnReview) -> Result<(), String> {
    write_json(&dir.join("turn-review.json"), review)
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    state_file::write_json_atomic(path, value, false)
}
