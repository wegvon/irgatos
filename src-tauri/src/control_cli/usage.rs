//! Help text and the action names each mode accepts.

pub(super) const USAGE: &str = r#"Irgatos local control — supervise this orchestration run from the lead agent.

Usage: {exe} control ACTION [--json JSON | --input FILE|-] [--request-id ID]

Actions, with the JSON object each one takes:
  list      {}
            The run, every task with its status and latest result, and the
            harness/model IDs you may assign.
  delegate  {"title":"Short title","harness":"<id from list>",
             "model":"<id from list>","prompt":"Self-contained instructions",
             "files":["src/feature"],"dependsOn":["<taskId>"]}
            Queue a worker and return its taskId. "model" is optional and
            defaults to the first model list allows for that harness.
            "files" is the write scope: project-relative paths, where a
            directory covers its descendants and ["."] reserves the whole
            checkout. "dependsOn" holds taskIds that must be reviewed first.
  get       {"taskId":"..."}
            One task, including its latest result. While it runs, "progress"
            holds how long it has run, its recent steps and what it last
            wrote; list and wait carry the latest step as "doing". Check
            these between waits and steer or cancel an agent that drifts.
  wait      {"timeoutSeconds":20}
            Block until a task changes state, or until the timeout (0-25).
            Returns at once when paused, stopped, or nothing is running or queued.
  respond   {"taskId":"...","requestId":7,"decision":"allow"|"deny"}
            Answer an approval an agent is blocked on. Agents never prompt the
            user; list, get and wait report the prompt as that task's
            "needsInput", and it stays stopped until you decide.
  answer    {"taskId":"...","requestId":9,"answers":{"<questionId>":["<optionId>"]}}
            Answer a question an agent asked, or pass "skip":true instead of
            "answers". The question and its options come from needsInput.
  steer     {"taskId":"...","text":"..."}
            Redirect an agent that is still running, without discarding the
            work it has already done. Use this the moment you see it going
            the wrong way; message only lands once it has stopped.
  message   {"taskId":"...","text":"..."}
            Send a stopped worker another turn within its existing scope; it
            keeps its session, checkout and history.
  retry     {"taskId":"...","text":"...","files":["src/feature"]}
            Retry a stopped worker with corrected project-relative write
            scopes. Use this only when the additional files are required.
  cancel    {"taskId":"..."}
            Cancel a task, whether it is running or still queued.
  review    {"taskId":"..."}
            Accept a completed task's result.
  finish    {}
            End the run, once every task is accepted or cancelled.

Usual loop: list -> delegate ... -> wait or get -> steer an agent that drifts,
unblock one with respond or answer -> inspect the changes yourself -> message
for corrections -> review each task -> finish.

When paused, list, get and wait still return the reason and recovery steps.
Do not keep polling or retry mutations. Explain the pause and ask the user to
click Resume in Irgatos. Resume continues interrupted workers in their
retained checkouts. A policy-blocked worker remains stopped until message,
retry or cancel explicitly resolves it.

Output is one JSON line: {"ok":true,"result":...} or {"ok":false,"error":"..."}.
The exit code is 0 only when "ok" is true.

Input must be a JSON object; unknown fields are rejected rather than ignored.
--json takes it inline, --input FILE reads a file, --input - reads stdin.

Every call carries a request ID, and the run applies each ID at most once. A
failed response reports the ID it used whenever the outcome is unknown — a
timeout, say. Retry that exact call with --request-id ID; retrying a delegate
under a fresh ID instead would queue a second worker.

Tasks run inside the Irgatos app, not in this process. Exiting this CLI, or a
failure here, never cancels a task that was already accepted.

Irgatos sets IRGAT_CONTROL_ENDPOINT and IRGAT_CONTROL_TOKEN for the lead
agent's process only. They are already in your environment; never print them.
"#;

pub(super) const ACTIONS: [&str; 12] = [
    "list", "delegate", "get", "steer", "message", "retry", "cancel", "wait", "review", "finish",
    "respond", "answer",
];
pub(super) const APP_ACTIONS: [&str; 120] = [
    "code.search",
    "backups.list",
    "backups.create",
    "secrets.request",
    "secrets.list",
    "secrets.http",
    "secrets.run",
    "secrets.login",
    "tools.list",
    "tools.run",
    "servers.check",
    "servers.health",
    "browser.state",
    "browser.read",
    "browser.find",
    "browser.key",
    "browser.wait",
    "browser.batch",
    "browser.open",
    "browser.back",
    "browser.forward",
    "browser.reload",
    "browser.click",
    "browser.type",
    "browser.scroll",
    "browser.eval",
    "browser.screenshot",
    "browser.tabs",
    "browser.tab",
    "mail.accounts",
    "mail.list",
    "mail.search",
    "mail.read",
    "mail.draft",
    "mail.deleteDraft",
    "feed.interests",
    "feed.add",
    "computer.read",
    "computer.act",
    "projects.list",
    "projects.requestAccess",
    "irgats.list",
    "irgats.send",
    "irgats.abilities",
    "irgats.propose",
    "irgats.suggest",
    "widgets.list",
    "widgets.add",
    "widgets.update",
    "widgets.remove",
    "claude.list",
    "claude.send",
    "models.list",
    "sessions.list",
    "sessions.read",
    "sessions.send",
    "sessions.draft",
    "sessions.start",
    "sessions.stop",
    "sessions.archive",
    "sessions.delete",
    "worktrees.list",
    "worktrees.create",
    "folders.list",
    "folders.move",
    "notes.list",
    "notes.search",
    "notes.read",
    "notes.write",
    "notes.append",
    "notes.delete",
    "kanban.boards",
    "kanban.list",
    "kanban.read",
    "kanban.add",
    "kanban.update",
    "kanban.move",
    "kanban.done",
    "kanban.delete",
    "ideas.boards",
    "ideas.list",
    "ideas.search",
    "ideas.read",
    "ideas.add",
    "ideas.update",
    "ideas.move",
    "ideas.archive",
    "reminders.lists",
    "reminders.list",
    "reminders.add",
    "reminders.update",
    "reminders.complete",
    "reminders.delete",
    "redline.add",
    "artifacts.list",
    "artifacts.read",
    "artifacts.write",
    "soul.read",
    "soul.update",
    "memory.read",
    "memory.search",
    "memory.add",
    "memory.replace",
    "memory.remove",
    "state.read",
    "state.update",
    "state.patch",
    "playbook.read",
    "playbook.update",
    "habits.list",
    "habits.add",
    "habits.update",
    "habits.run",
    "habits.remove",
    "tasks.list",
    "tasks.add",
    "tasks.update",
    "tasks.done",
    "tasks.cancel",
    "chat.card",
];
/// Kept as plain text: one literal too long for a single Rust module.
pub(super) const APP_USAGE: &str = include_str!("app_usage.txt");
