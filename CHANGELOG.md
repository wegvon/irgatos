# Changelog

All notable changes to Irgatos are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.38.1] - 2026-12-19

### Fixed

- **Numbered questions at the end of a reply now wait for you everywhere.** Fleet, the phone/web view and MCP (`irgatos_overview`, `irgatos_status`, `irgatos_wait`) list them as needing you, and answering from Fleet, the phone or `irgatos_answer` (a choice, your own text, or skip) sends the answer to the agent. Auto Review waits until the question is answered instead of starting a review over it.

## [2.38.0] - 2026-12-19

### Added

- **Notification mode and one-click Focus.** A bell in the title bar (and Settings › General) picks what may notify you — **Needs you** (approvals, questions, reminders), **Irgats**, or **All** — and starts Focus for 1h, 2h or until off, which mutes banners, phone pushes and sounds. Optionally lets Asistan approvals through, and shows a catch-up line ("3 finished · 1 waiting on you") with the held chats, each one click away. The update-available sound also stays quiet during Focus.

### Changed

- **Quieter by default on fresh installs.** New installs start in **Needs you**, so finished turns do not pop a banner; existing installs keep **All**.
- **Code Pipeline banners follow project notification settings, the mode and Focus.** "Needs attention" counts as needing you; "PR ready" and review results count as finished work.
- **Team Portal staff chats no longer notify when a turn finishes;** they still notify when your approval or answer is needed.

## [2.37.1] - 2026-12-19

### Fixed

- **Habit reports and approvals now post back to the chat where the habit was created.** Habits created via `habits.add` or a habit suggestion card now record `sourceSessionId`; when they run, `useIrgatHabits` delivers reports and relayed approvals to that topic chat (falling back to the Irgat's main chat if the topic chat was archived or deleted).

## [2.37.0] - 2026-12-18

### Added

- **Shared Irgat rules & defaults (`Settings → Irgats`).** Manage company-wide standing rules (`<team_rules>`), shared pre-approved commands (such as `irgat-share`), and defaults for newly created Irgats (auto-approve steps, server tools, Feed, and Apple Reminders) in one place — automatically applied to every existing and future Irgat.

## [2.36.0] - 2026-12-18

### Added

- **Team Portal (Ekip Erişimi) for isolated staff access to selected Irgats.** Staff members can connect from the internet via a supervised permanent Cloudflare Tunnel (`cloudflared`, token stored in `0600` file and passed via `TUNNEL_TOKEN` env var) to a dedicated loopback-only portal (`127.0.0.1:47624`, bundled as `team.html`) using per-member salted PBKDF2 access codes, optional expiry dates, daily UTC message quotas, one-click code rotation/revocation, and live SSE streaming with file/image uploads.
- **Hard staff isolation and per-Irgat `PERSONNEL.md` rules.** Staff chats run in isolated child sessions tagged with a `Personel · <name>` badge and enforced by a sticky Rust scope (`irgat_scope`) that blocks Vault/1Password, Mail, Browser, Computer Use, account tools, other chats, and private SOUL/STATE/MEMORY/tasks/habits mutations, while injecting Boss-editable `PERSONNEL.md` rules on every turn and stripping secrets/internal tool steps from staff transcripts. Per-member approval policies route risky actions either to Boss's Mac/iPhone Fleet (`ask_boss`, labeled `Personel: <name> · <irgat>`) or deny them silently (`auto_deny`).
- **Settings › Connections › Team Access.** Manage the Cloudflare Tunnel, public domain, and staff members (allowed Irgats, `read_only` vs `standard` access, `ask_boss` vs `auto_deny` approvals, daily limits, expiry, copyable invite link + one-time code, rotate, revoke, delete) from one card.

## [2.35.2] - 2026-12-18

### Fixed

- **Inter-Irgat replies are no longer blocked by paused user queues.** `dispatchableQueuedMessage` now delivers incoming `irgatSessionCompletion` notifications (such as replies from `irgats.send` or finished background sessions) even when an older user message sits paused in the queue, and `sessionStore` strips any stale `<follow_through>` entries left over from earlier versions when loading saved sessions.

## [2.35.1] - 2026-12-17

### Fixed

- **Hidden `<follow_through>` nudges no longer leak into chat or freeze Irgats in Thinking.** Deferred `settleSessionTurn`'s follow-through dispatch until after React commits the settled non-busy session state, guarded busy-session queueing against internal prompts so `<follow_through>` never renders as a visible "Not sent · Resume" bubble or restores `busy: true`, and updated `followThroughNudge` to recognise scheduled `tasks.add`/`tasks.snooze`/`tasks.update` calls and future-timed Turkish/English replies.

## [2.35.0] - 2026-12-17

### Added

- **Abotix Settings rail.** Opening Settings in the Abotix look now keeps the Abotix sidebar aesthetic via `AbotixSettingsRail` (`< Back`, live setting search filter, grouped 32px rows with blue active highlight, and theme toggle) instead of falling back to the classic Settings rail.

### Changed

- **High-contrast Abotix canvas and elevated cards across Settings and workspace screens.** Settings, Search (`⌘K`), Artifacts, Irgats, Mail, Inbox, Reminders, Feed, Board, Notes, Ideas, Automations, Goals, and Fleet now render on a distinct light (`#f5f6f8`) / dark (`#0f1014`) canvas with elevated `#ffffff` / `#18191f` cards, 10px corners, soft shadows, recessed segmented controls, blue switches, and blue-gradient primary buttons — verified visually in light and dark without affecting Classic, v2 or Studio.

## [2.34.0] - 2026-12-17

### Added

- **Abotix look for Mail, Inbox, Reminders and Feed.** In the Abotix look these screens get white and #fafafa cards, 1px hairlines, a blue bar on unread mail, inbox items and feed posts, blue triage and filter pills, Geist Mono due times with red overdue chips, and the blue primary button. Light and dark both follow the Abotix colours. Classic, v2 and Studio are unchanged.
- **Abotix look for Board, Notes, Ideas, Automations, Goals and Fleet.** In the Abotix look these screens get white cards with 1px hairlines and 8px corners on airy column floors, soft priority and status badges, a blue drop placeholder, a calm Notes list with tag pills, clear Ideas "Send to" buttons, modern Automations on/off switches with Geist Mono run times, and a segmented Fleet tab bar with matching search and session cards, in light and dark. Classic, v2 and Studio are unchanged.
- **Abotix look for Settings, Search, Artifacts, Irgats and overlays.** Settings and all subpages (Connections, Providers, Quotas, Service Status, Secrets, Web Access), the `⌘K` command palette, Artifacts, Irgat profiles/habits/group cards, and dialogs/popovers/toasts follow the Abotix design language in light and dark, while preserving the settings search-reveal flash, visible keyboard focus rings, and native macOS glass.
- **Live pin refresh in the Abotix sidebar.** Pinning, unpinning or reordering projects in the Abotix sidebar updates immediately.

## [2.33.0] - 2026-12-17

### Added

- **Abotix sidebar.** In the Abotix look, the icon strip, Irgats and Projects columns become one roomy sidebar: search, a blue **New chat** button, a Workspace menu (Home / Fleet, Inbox, Mail, Notes, Board, Ideas, Feed, Automations, Reminders, Artifacts) with live badges, foldable Irgats with their mascot, state and chats, **Projects & Machines** listing this Mac and every connected machine with an online dot and its projects, Chats, and Settings with a light/dark/system switch. The open project's Sessions, Explorer and Changes open beside it on demand. Settings still use the usual rail. Classic, v2 and Studio are unchanged.
- **Home / Fleet in one click.** The Abotix sidebar and the project rail of the other looks open Fleet straight on its Home tab.
- **Mail, Notes and recent sessions on the Abotix Home.** Unread mail per account and the drafts Irgats wrote (open a draft in one click), pinned and latest notes, and the latest sessions with their Auto Review state, all read live from the app.

### Fixed

- **Abotix Home names remote machines.** Usage limits of a connected machine read `Claude · claude-ekin` instead of `Claude:remote:<id>`, and each machine's second line shows its project count and connection state instead of repeating its name.
- **Update Host for the GitHub Inbox.** Irgatos Host now advertises `github.inbox`; a connected machine whose host predates the remote GitHub Inbox shows "host update needed for GitHub Inbox" and an **Update Host** button in Connections instead of failing with "Unsupported workspace command".
- **Abotix chat polish.** Pane tabs, composer chips, the send button, the Auto Review bar and the side panel follow the Abotix look in light and dark.

## [2.32.0] - 2026-12-17

### Added

- **Bloop.email Mail backend, live watcher & Fleet follow-ups.** Mail now detects the local `bloop` CLI (`Bloop.email → Settings → Command Line`) and uses it as the primary backend across Gmail, Outlook, iCloud and IMAP mailboxes. Existing Irgat mail-access policies, prompt-injection fencing and Fleet/iPhone one-click draft approvals work seamlessly on top of Bloop via an atomic local draft store, a fault-isolated `bloop watch inbox --json` listener pushes instant `mail:incoming` updates to the unread badge and Fleet, Mail › Connections shows live Bloop status, and Fleet surfaces Bloop's **Waiting for reply** list with one-click Open and Done actions.

## [2.31.0] - 2026-12-17

### Added

- **Abotix interface look.** Settings › Appearance › Interface now offers a fourth look, **Abotix**: white and `#fafafa` surfaces, thin hairlines, 8px corners, Geist type and a blue accent with a blue-gradient primary button, in light and dark. Its Home has a layout of its own: a "today for you" strip with a quick task box that opens an Irgat's chat with the task typed in, four live KPI cards, what waits on you (Allow, Deny, Later, Open), your Irgats with their last topics, what finished while you were away, and on the right the 24/7 duty, machine and provider health, model usage, board and goals, and upcoming habits. Classic, v2 and Studio are unchanged.

## [2.30.0] - 2026-12-17

### Added

- **Zonos3-Mini speech with your cloned voice.** Settings › Voice › Speech model now offers **Zonos3-Mini** (`zonos.turel.se`). Choose a `.npy`/`.npz` speaker embedding (up to 2 MB; Irgatos keeps its own copy, so the original can be deleted), set an optional seed and the language (Turkish by default), and press **Test voice**. Replies read aloud on the Mac and on the iPhone use it, in longer pieces split at sentence ends, and the status bar shows **Voice · Zonos** health.

## [2.29.1] - 2026-12-17

### Fixed

- **Settings › Connections now offers Update Host for the Mac Browser bridge.** Connected SSH hosts running an older host package without `browser.bridge` show **Update Host** and the "host update needed for Mac Browser" status until updated.

## [2.29.0] - 2026-12-17

### Added

- **Remote agents can use the Mac's Browser.** An agent on a connected host (via Irgatos Host) can now read and drive the Mac's Irgatos Browser or Irgatos Chrome (`browser.state`, `read`, `open`, `click`, `type`, `screenshot` and the other `browser.*` actions) while its chat is open on the Mac. It calls a local endpoint on the host with a per-chat token; only `browser.*` actions cross, with the same guards as local agents, and screenshots arrive as files on the host. If the Mac is not connected, the agent is told so instead of waiting. Remote hosts need **Update Host** in Connections to get it.

### Fixed

- **Go to File says when a remote project's file list is out of date.** If the machine can't be reached while Go to File refreshes, it keeps the last list and shows the connection error above it instead of passing the old list off as current.
- **Idle tab auto-close keeps more tabs that still need you.** A chat waiting on a deploy approval, showing a linked work item update or waiting on background tasks now keeps its tab, as do the worker chats of a running orchestration, not only its lead. Closing even one idle tab now shows a notice; before, only five or more did.

## [2.28.4] - 2026-12-16

### Changed

- **Projects on the web page show the mascot and color they have on the Mac's sidebar, so you can tell them apart at a glance.** A project that never got one shows the mascot and color its name picks, as on the Mac. Folder paths are no longer listed under each project.

## [2.28.3] - 2026-12-16

### Fixed

- **The message box in the Vigil look no longer draws a second box around its text field when you type.** The same goes for search fields.

## [2.28.2] - 2026-12-16

### Fixed

- **ADHD and Ponytail modes no longer fade in long chats.** When Claude Code compacts a conversation, the next turn hands the ADHD, Ponytail and standing-prompt rules over again instead of trusting they survived the summary.
- **ADHD mode now reaches remote and iPhone sessions.** Remote hosts got Ponytail and the standing prompt but never the ADHD rules. They now hand the rules over again when they change, after a compaction, after a failed or stopped turn, to queued follow-ups and with an edited message, not only on a chat's first turn. `/i-have-adhd` and `/ponytail` typed in a remote chat now switch that chat's mode instead of reaching the remote agent, and the per-chat choice is honoured there. Turning a mode off in a remote chat now tells the remote agent once, as local chats do.
- **Goal criteria and an Irgat's soul and memory are handed again after a compaction**, like the ADHD and Ponytail rules.

## [2.28.1] - 2026-12-16

### Changed

- **A goal's checklists stand out in chats on the web page.** The raw `<criteria_check>`, `<known_limitations>` and `<completion_criteria>` tags become colored cards. Each point in the check gets a green, red or amber mark, with a "2/3 met" summary. Known limitations sit in an amber card with their count.

### Fixed

- **A code block's copy button on the web page no longer has a heavy frame in the dark look.**

## [2.28.0] - 2026-12-16

### Added

- **An orchestrator can reach Irgatos over HTTP from another place.** `npm run mcp:http:install` keeps the MCP server running on port 47621 for other machines on your Tailscale network, or for web clients through Tailscale Funnel. It needs its own token and refuses addresses outside this Mac and Tailscale.
- **Claude Code is told when a delegated chat finishes.** Loaded as a channel, the MCP server sends an event when a chat the orchestrator started or wrote to finishes or needs input, so it no longer has to keep polling.
- **The MCP server can wait for several chats at once and read what a chat changed.** `irgatos_wait` takes `sessionIds` and returns the first chat that settles. `irgatos_changes` shows a chat's branch, commits, uncommitted files and diff.
- **The MCP server can add projects, answer deploys and attach files.** New tools: `irgatos_project_manage` and `irgatos_deploy`. `irgatos_delegate` and `irgatos_send` now take `files`.

### Fixed

- **The MCP server no longer reports a chat as finished while it waits on a secret card or a deploy.** These waits now show in `waitingOn`, with the ids needed to answer them.
- **Forking a chat from a message and marking a turn reviewed work from the MCP server.** Message ids and review times are no longer dropped.
- **A long final reply reaches the orchestrator whole, up to 20,000 characters.** It used to be cut at 4,000.
- **The MCP server is rebuilt on every local update and reports the app's version.** Before, orchestrators kept running an old build.
- **GitHub Inbox works for projects on connected machines.** Issues, pull requests, threads, comments, diffs and checks load through that machine's own `gh` sign-in instead of failing with "GitHub CLI is not installed".
- **Group chat seats can read their Irgat's soul and playbook but no longer change them.** Only the Irgat's own chat can.
- **A group room whose transcript gets too large to save keeps its newest messages** instead of losing the save.
- **Ideas: adding an idea leaves the Archived view, and Cmd+Z only undoes the action whose notice is showing.** Search results mark archived ideas, and the project filter and list counts follow the Archived view.
- **Turning on Semantic search indexes existing ideas right away.**
- **A note image that is still loading keeps its description for screen readers.**

## [2.27.0] - 2026-12-16

### Added

- **Projects is a page of its own on the web page.** In the Vigil look, projects are grouped by machine and each shows how many of its chats are waiting or running. Tap one to see its open chats and worktrees, start a new chat there, delete a worktree or archive the project.
- **New chat on the web page has an effort picker and a Review switch.** Pick the model's thinking level before the chat starts, and turn Auto Review on or off for it.
- **Irgats can be given habits and tasks from the phone.** An Irgat's Habits tab has a New habit form (every day, weekdays, weekly, hourly or once) and a Delete button on each habit. Its Tasks tab has New task. Its Memory tab can edit STATE.md and PLAYBOOK.md.

### Changed

- **Irgats in the Vigil look has its own page.** It shows how many are working, need you or are paused, and each card has New chat and Manage.
- **The model, effort and access pills in a chat and in New chat sit on one row you can swipe, instead of wrapping onto two lines.**

### Fixed

- **A code block's copy button in the Vigil look no longer has a heavy dark frame.**

## [2.26.2] - 2026-12-16

### Fixed

- **An open chat on the web page now stays at the end when the agent finishes.** Content that grows after a reply lands (images, the read-aloud row, a step folding away) keeps the view at the bottom, and only scrolling up yourself lets go of it.

## [2.26.1] - 2026-12-16

### Changed

- **Vigil's phone tab bar has Irgats in place of Inbox.** Inbox, with its count, is under More, which now lists only the pages the tab bar does not show.

### Fixed

- **Vigil on the iPhone Home Screen no longer shows a grey strip under the tab bar or a grey status bar.** The strip iOS 26 leaves under a Home Screen web app now takes the tab bar's white, and the status bar matches the white top bar. An icon added to the Home Screen before October 2026 still uses the old translucent status bar; remove it and add the page again.

## [2.26.0] - 2026-12-16

### Added

- **Vigil interface for the phone page.** Your Mac › Vigil interface switches this device to a light dashboard design built on Ingot UI's Vigil system. On iPad it has a grouped sidebar and a top bar with breadcrumb, search and New chat. On the phone it has a top bar and tabs for Overview, Chats, Projects, Inbox and More. Overview shows four status numbers, the approvals and questions waiting on you (answerable in place), active chats and each provider's usage limits as pill meters. Chats has status tabs with counts and a filter. Other pages open inside the same shell in Vigil's colours and Geist type and will move to Vigil's own layouts in later updates.

## [2.25.1] - 2026-12-16

### Changed

- **The phone page shows where each project lives.** Projects lists "This Mac" or the connected machine's name under each project, and a tap on a project starts a new chat in it. New chat's "Where" picker groups projects by machine and shows the machine next to the picked one.

## [2.25.0] - 2026-12-16

### Added

- **Manage projects from the phone page.** The menu has a Projects page (a Projects row in the iPad sidebar): browse folders on the Mac or on a connected machine and add one, or archive a project. Archived projects can be brought back on the Mac as before.

### Fixed

- **The phone page no longer drops while the Mac idles.** While Browser access is on, Irgatos keeps the Mac from idle sleep, so other devices can still reach it. The display may still turn off; closing the lid still sleeps the Mac.

## [2.24.0] - 2026-12-16

### Removed

- **The Codync-based iPhone app link.** Settings › Connections › iPhone app (QR pairing, paired phones, relay), its Diagnostics card and the vendored Codync code and Cloudflare relay are gone. Use the phone page from Browser access instead: add it to the Home Screen for push notifications, chats, approvals and live voice. Old pairing keys left in the data folder stay out of backups.

## [2.23.0] - 2026-12-16

### Added

- **Choose which Irgats use MemoryBear.** Settings › Connections › MemoryBear now lists every Irgat with a switch for whether it keeps its own long-term memory there. Until you choose, the main assistant and Irgats with no project are on and project specialists are off, so an Irgat that only uses a folder as a knowledge base can be switched back on. The shared team memory works for every Irgat either way.

### Changed

- **A bare "tamam", "devam" or "ok" turn is no longer written to MemoryBear.** Such a message already skipped the recall; now its reply is not stored either, since each write costs the server far more than a recall. A go-ahead with anything else in it, habit reports and task wake-ups are still written.
- **Project specialists no longer write coding work into MemoryBear by default.** Their turns, habit reports and task wake-ups used to be recalled for and written, which filled the memory with repo work and spent tokens on the server. Turning an Irgat off does not delete what was already written; that stays on the MemoryBear server until you delete it there.

## [2.22.0] - 2026-12-16

### Added

- **Idle tabs close on their own.** A tab left untouched longer than the chosen time (24 hours by default) closes, and once more than 30 tabs are open the oldest idle ones close until 30 remain. The active tab never closes, and neither does a tab with open files or terminals, a chat that is working, waiting on an approval or question, holding queued messages, a draft or attachments, a reply you have not read yet, or a running orchestration. Closed chats stay in the sidebar and reopen with one click. Choose 8 hours, 24 hours, 3 days, 7 days or Off in Settings → General → Workspace → **Auto-close idle tabs**. Tabs already open are tidied on the first launch after updating.

### Fixed

- **Typing and scrolling no longer stall while an agent replies with many tabs open.** Hidden tabs stopped rebuilding their `@` chat suggestions on every streamed update, and looking up which Irgat owns a chat is now instant, so the window keeps up with the reply instead of refreshing a few times a second.

## [2.21.2] - 2026-12-15

### Fixed

- **New remote chats no longer appear empty when app storage is full.** Goals now live in `goals.json` in the app's data folder instead of the web view's 5 MB local storage, which hundreds of goals had filled. Existing goals move over on first launch; the old copy is removed only after the disk save succeeds. A remote tab keeps its host session in memory even if a save fails, cached remote chat lists are cleared to make room, and remote tab lists keep only the newest 250 entries.

## [2.21.1] - 2026-12-14

### Fixed

- **Remote delegations no longer leave empty chats.** A new chat on another machine (`irgatos_delegate`, the phone page, Web Access) now returns only after its worktree, host session and first message reached that machine; if any step fails, the real error comes back and no empty tab is left behind. Renaming it right away works.
- **Follow-up messages to remote chats.** `send` now waits for the answer instead of reporting a refused message as sent. When a remote chat's pane is missing, still loading or stuck, the message goes straight to its machine (queued behind a running turn), or the machine's own error is shown instead of "Irgatos could not send this message right now." A first message whose start the machine never confirmed no longer blocks the next one.
- **Accurate remote chat errors.** Renaming or changing settings of a remote chat that has not started yet now says so, instead of "Connect this chat's machine first." while the machine is online.
- **Update Host for Remote Code Graph.** Settings → Connections now offers **Update Host** when a connected SSH machine's Irgatos Host predates remote Code Graph support.

### Added

- **Remote machines in `irgatos_system(services)`.** Each configured machine is listed with its name, address, online/offline state, response time and the error when it does not answer (4 s limit per machine, checked in parallel).

## [2.21.0] - 2026-12-14

### Added

- **Code graphs for projects on connected machines.** Projects on a machine running an updated Irgatos Host now appear under Settings → Semantic Search → Code graph, labeled with the machine's name. Each machine shows its Graphify status and a one-click **Kur** (it installs uv first when needed). Graphify builds offline on that machine's own disk, outside the repo; only the graph's HTML (to view it) and its report excerpt reach the desktop, never the repository. Remote Claude Code, Antigravity and Mistral Vibe sessions get that machine's `graphify` MCP server and the one-time summary. The title bar graph button opens a remote project's graph too. **Uzak projeleri dahil et** (on by default) keeps built remote graphs fresh. Older hosts show "Update Host gerekli" and change nothing else.

## [2.20.0] - 2026-12-14

### Added

- **Mac ↔ remote sync badge on sidebar projects.** Projects that exist both on this Mac and on a connected remote machine show a small badge: a green check when both sides are on the same clean commit and branch, an amber sync icon when they differ (the tooltip says how: new commits, another branch, uncommitted changes), and a spinner while syncing. Clicking it syncs without switching projects; when a sync cannot help (unpushed Mac commits, uncommitted changes, another branch) the tooltip says what to do instead. Checks are local-only on the Mac (no fetch), refresh on focus, after syncs and copies, and every minute while the window is visible. Local-only projects and offline machines show nothing.

## [2.19.0] - 2026-12-14

### Added

- **Code graph (Graphify) for local projects.** Settings → Semantic Search can install Graphify in one click (`uv tool install "graphifyy[mcp]"`) and build an offline map of each local project's symbols, calls and imports (tree-sitter only: no LLM, no API key). Graphs are stored in Irgatos's app data, never inside the project, and refresh every 30 minutes by default. Claude Code, Antigravity and Mistral Vibe sessions in a project with a graph get it as the `graphify` MCP server plus a one-time summary, and a title bar button opens the interactive graph.

### Changed

- MCP `irgatos_delegate` now starts on the latest Opus (`claude:opus`, currently Opus 5.5) when the caller names no model or harness, with effort defaulting to `medium` on that model; a machine whose catalog lacks it keeps the app's own default.

## [2.18.1] - 2026-12-14

### Fixed

- Settings → Connections now offers **Update Host** for SSH machines whose Irgatos Host predates project copy, Git sync and the Mac deploy bridge.

## [2.18.0] - 2026-12-14

### Added

- **Copy a local project to a remote machine.** Right-click a project → "Copy to remote machine" copies it in one click to a connected machine's projects folder, or opens a dialog to copy to several machines at once with per-machine folders, live status and optional `.env` files (saved there as owner-only). Machines clone from the project's Git remote, or fast-forward an existing clone and never overwrite local changes there; projects without a remote, or whose clone fails, are sent from the Mac without `node_modules`, build output or logs. Uploaded files only go into a missing or empty folder, the dialog warns when uncommitted or unpushed changes would not reach a machine that clones from Git, and tokens in the project's `.git/config` are stripped before sending. The copy appears in the sidebar right away, and machines with an older Irgatos Host are reached over SSH.
- **Mac ↔ remote Git sync (opt-in per project in Deploy & Sync…).** A remote project is linked to its Mac repo by the same `origin` (HTTPS or SSH, with or without `.git`), or by the link saved when it was copied there. When a remote turn ends, its new commits are pushed (never forced) and the Mac repo is fast-forwarded if it is clean and on that branch; uncommitted, diverged or other-branch Mac work is left untouched with a calm notice. Before a remote turn the remote copy is fast-forwarded too: the message waits at most 2.5 seconds (the pull may finish in the background) and nothing waits when auto-sync is off. Right-click a remote project → "Sync with Mac / remote" runs it on demand: remote commits go to origin, then reach the Mac and the remote copy by fast-forward. Mac commits are never pushed for you; the result says when the Mac has commits origin does not, so you can push them yourself.
- **One-click Mac deploys for remote agents.** Right-click a project → "Deploy & Sync…" saves its production, staging and status commands (and the auto-sync switch) on this Mac. A remote agent can only ask for a target by name; the request shows as a card in the chat, in Fleet's "Needs you" and on the phone page with the branch, commit, note and the exact Mac command. "Deploy on Mac" pushes the remote branch, runs the saved command with your login shell (`$SHELL -lc`) on that exact commit (in a temporary worktree when the Mac repo has its own changes or another branch checked out), and sends the result, deploy URLs and the last 8 KB of output, scrubbed of Vault values, back to the agent so it can fix and retry. A running deploy can be stopped with "Cancel on Mac", and Git steps give up after 90 seconds instead of hanging on an unreachable remote. A remote project's menu also has "Deploy on Mac" when a command is set.

### Fixed

- **Copy to remote machine:** unpushed commits on a branch with no upstream, or a branch `origin` does not have, now trigger the unsynced-work warning; tokens in `[url "…"]` / `[pushurl "…"]` sections of `.git/config` are stripped; and `.envrc` files are never uploaded.

## [2.17.0] - 2026-12-14

### Changed

- **Antigravity quota now comes from the official CLI.** The usage panel runs `agy -p "/usage" --output-format json` instead of reading Antigravity's sign-in token from the Keychain and calling Google's undocumented quota endpoint, keeping Irgatos within Antigravity's terms. A missing `agy` now shows "not installed", and an unused 5-hour bucket no longer shows a 1970 reset time.
- **Antigravity runs on the `agy` CLI.** Irgatos now starts Antigravity with `agy acp` when the installed `agy` has it, so the separate ACP server download is no longer needed. Machines that only have `agy_acp_server.par` (or an older `agy`) keep working as before, and either binary can be set as the Antigravity path in Settings. Leftover `agy acp` processes are cleaned up; your own `agy` runs in Terminal are never touched.

## [2.16.0] - 2026-12-14

### Added

- **Per-Irgat Vault & 1Password access.** A new "Vault & 1Password" section in each Irgat's Settings chooses which saved secrets it may use (same as server tools, the whole Vault, selected secrets, or none) and whether it may fill your 1Password logins. Irgatos enforces it on `secrets.list`, `secrets.http`, `secrets.run`, `secrets.login` and on `op://` Vault references; a garbled setting blocks access instead of opening it.
- **1Password CLI in the Vault.** A Vault entry can hold an `op://vault/item/field` reference that is read from 1Password only when used. Multiple accounts and vaults work, and the CLI's `OP_*` sign-in variables (`OP_SERVICE_ACCOUNT_TOKEN`, `OP_ACCOUNT`, `OP_VAULT`, `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN`, `OP_CONFIG_DIR`) set in `~/.zshrc` now reach `op` when Irgatos is opened from Finder.
- **"Allow all in this chat"** on Desktop, iPhone and the web page switches the chat to full access mid-turn and answers what is waiting.

### Changed

- **Vault data safety.** A Keychain miss no longer looks like an empty Vault: rows the key cannot open are kept and marked, never deleted automatically, and Irgatos backs off from the Keychain after a refusal or a locked Keychain instead of prompting again for every chat.
- **"For this chat" Vault approvals** are saved across restarts and lapse after 24 hours; their HTTP scope (host plus reads or writes) and run scope (program and where it points) are narrower.
- **1Password readiness** is checked honestly (the CLI is installed and has a signed-in account, a service account or a Connect token), item lists are cached briefly, slow reads time out after 90 seconds, and every 1Password use is written to the Vault audit log.
- **Access-mode switches apply live mid-turn** for Claude Code, Antigravity and Mistral Vibe; Antigravity and Vibe now have the same `auto` mode as Claude Code, and iPhone chats start in the default mode or the one you pick.
- **Plain http for secrets** goes only to a private host bound with its port (`10.0.0.5:80`); a binding without a port means https, and a "for this chat" yes over https no longer covers the same host over http.
- **Look-only habit runs** (and the local side of a read-only SSH check) may pipe output only into filters that read what is piped in: `| head ~/.ssh/id_rsa`, `| grep -f file`, `| rg --files` and similar are refused.

### Fixed

- **Vault cards from hidden habit and task runs** show up in Fleet, on the iPhone and in the Irgat's chat; a value you save there now stays with that chat when the run ends, and a stopped or timed-out run's unanswered Vault cards are withdrawn.
- **An expired Vault approval card** now closes as denied instead of staying open with an error.
- **Per-Irgat "Selected secrets"** keeps its ticks when you switch to another mode and back.
- **Claude Code remembers "always allow" rules** (`updatedPermissions`) for the rest of the session instead of asking again.
- **Antigravity in the Local Engine** (`#0`) can run `irgat app` calls again.
- **Irgat rules keep auto-approving** after the harness respawns or the chat rotates, and project scope now includes the `<repo>-worktrees` folder and resolves `~/` paths correctly.
- **Shell, SSH and pipe guards** read commands the same way everywhere (normalized quoting and `Bash:` labels), so an approved step is not asked again and a disguised one is not let through.

## [2.15.0] - 2026-12-14

### Added

- **Full-control MCP orchestrator plane (36 tools total).** External MCP clients such as Google Antigravity can now manage every area of Irgatos from one screen:
  - **Irgat personnel & chat management:** `irgatos_irgat_manage` (profiles, settings, `SOUL.md`/`STATE.md`/`PLAYBOOK.md`/`MEMORY.md` & topic notes, pause/resume, create/delete), `irgatos_irgat_habits` (24/7 habit lifecycle & Free hand), `irgatos_irgat_tasks` (persistent task ledger), `irgatos_chat_manage` (saved chat history, search, rename, fork), and `irgatos_chat_permissions` (permission modes & secret approvals).
  - **Workspace surfaces:** `irgatos_board` (Kanban), `irgatos_notes`, `irgatos_ideas`, `irgatos_feed`, and `irgatos_artifacts`.
  - **Operations, system health & multi-Irgat group chats:** `irgatos_mail`, `irgatos_inbox`, `irgatos_automations`, `irgatos_goals`, `irgatos_system` (usage, services, models), plus `irgatos_groups` and `irgatos_group_delete` backed by new browser-access group-chat endpoints.

## [2.14.0] - 2026-12-13

### Added

- **Irgats in the MCP server.** Outside agents (e.g. Antigravity) can now list Irgats with their main chat and topic chats by title (`irgatos_irgats`), open one of those chats (`irgatos_irgat_open`), or start a new titled topic chat with an optional first message (`irgatos_irgat_new_chat`), instead of posting into an unrelated chat. The browser-access API now also sends each Irgat's main chat and paused state, and takes a title for a new Irgat chat.

## [2.13.0] - 2026-12-13

### Added

- **Apple Reminders in Irgatos (macOS).** A new Reminders panel (bell icon in the rail) shows your Apple Reminders, synced with your iPhone and Apple Watch through iCloud. It has Today, Overdue, Upcoming, From Irgatos and Completed tabs, list filters, a quick-add bar with Today / Tonight / Tomorrow / Next week times, one-click tick-off, edit in place, and "Send to Board" / "Hand to Asistan" on any reminder. Connect it once from the panel; macOS asks for permission.
- **Siri and iPhone capture.** What you add to the "Irgatos" list with Siri or on your iPhone becomes a Board card, a task for Asistan, or both (you choose). Each reminder is filed once, and finishing either side ticks off the other.
- **Chat reminders and items waiting for you show up in Apple Reminders.** A "Remind me" on a chat appears in your Irgatos list, and ticking it off on your iPhone clears it in Irgatos. When an Irgat marks a task as waiting for you, it shows up there too and ticks itself off once settled. These mirrors don't ring on the Mac, where Irgatos already notifies you.
- **`reminders.*` for agents.** Asistan can list, add, update, complete and delete your reminders, even in a 24/7 habit with no window open. Other Irgats can only after you turn on Apple Reminders under App access in their Settings.

## [2.12.0] - 2026-12-12

### Added

- **"Always allow" on a habit's approval, "Allow this run" on a task check's.** Approval prompts that a background habit or task wake-up sends to an Irgat chat, toast or Fleet now have a third button. It allows every open request of that run and lets the rest of the run go on without asking. For a habit it also turns on Free hand, so the next runs don't ask either. On the web page and phone the same button carries the same name and does the same, instead of switching the Irgat chat to full access.

### Fixed

- **Habit and task checks stop asking on safe steps.** App CLI notes whose JSON mentions system paths (such as `/proc/meminfo`), chained app CLI calls (`A=…/irgat; $A app memory.add …; $A app tasks.done …`), and read-only SSH checks with `for … do … done` loops, `J=(…); ssh "${J[@]}"` option arrays or a `-i ~/.ssh/<key>` key no longer count as stepping outside the Irgat's projects or as risky. SSH that changes something, SSH options that run local commands, mixed shell commands and `mail.send` still ask.
- **Free hand says what it covers.** The habit setting now explains that it skips every approval pause, and the habit page shows whether it is on.

## [2.11.0] - 2026-12-10

### Fixed

- **Archived Irgat child chats return to the rail when they need you.** Task wake-up reports and escalations, relayed tool approvals, spawned-session completion batches, and project-access or new-Irgat proposal cards that land in an archived child chat now bring it back onto the rail so no reply or approval sits unseen.
- **Spawned worker chats follow live mailbox and project limits at any depth.** Nested `app-app-…` worker chains resolve to their nearest matching parent chat (longest ID wins at each hop) in both the window and Rust, tightening an Irgat's mailbox access immediately restricts every chat it started, and each turn refreshes the spawning Irgat's current scope and mail policy.
- **Project specialists can use their own workspace folder.** An Irgat assigned to specific projects is no longer flagged as out of scope when reading or writing inside its own `<app data>/irgats/<id>/workspace` folder during chats, auto-approve checks, or habit and task runs.
- **Unloaded Irgat child chats keep their real titles everywhere.** Chats not opened yet on the Mac now show their saved titles on the phone, skip taken names when numbering a new "Chat N" (across forks, provider-account switches, and phone launches), refresh when renamed, and remain visible to sibling threads and `irgats.list` after a restart.
- **Topic notes refresh across sibling chats, and busy-fallback `From …` threads tidy themselves up.** Creating, renaming, or removing a `memory/<topic>.md` note now refreshes the memory block in sibling child chats on their next turn even when `MEMORY.md` itself did not change, and one-off `From <Irgat>` child threads created automatically while an Irgat's main chat was busy archive themselves once their turn finishes quietly without user interaction.
- **Group-room delegations report to the Irgat's main chat, and reset or deleted chats clean up their grants.** Work delegated from a group room (`sessions.start`, `sessions.send`, `irgats.send`) now targets only the Irgat's persistent main chat rather than a child chat or the temporary group seat, resetting or deleting an Irgat chat releases its stored scope, mail-access, and title entries, and deleting an Irgat fails its remaining session grants closed.

## [2.10.0] - 2026-12-10

### Changed

- Split the Settings screen code into smaller section files (shared controls, color pickers, voice, keybindings and integrations); no visible change.
- **Internal: AgentTranscript.tsx slice 1.** About 1,900 lines of the transcript's activity phases, subagent rows, activity rows, tool-call cards, approval controls, fork/handoff/interjection dividers and scroll helpers moved out of `AgentTranscript.tsx` (5,515 → 3,616 lines) into files under `src/features/sessions/ui/transcript/`. No change in behavior.
- Internal: Composer slice 1. About 1,000 lines moved out of `Composer.tsx` (3,254 → 2,249 lines) into `src/features/sessions/ui/composer/`: the `+` menu and mode pills, the project/branch top bar, the highlight overlay, the send button, the paste handler, the `/` command list, and hooks for MCP tags, mention sources, the runner, inserted session text, the new-chat worktree and autofocus. No change in behavior.
- **Internal: App.tsx slice 8.** About 1,000 more lines moved out of `App.tsx` (5,545 → 4,537 lines) into hooks under `src/app/hooks/` (where the sidebar points, session status signals, loading closed chats, tab-deck navigation, chat card dismissals, reminders, chats opened beside another, stopping turns, approval and question answers, group rooms, sidebar session lists) and the project sidebar into `src/app/ui/WorkspaceSidebar.tsx`. Every hook still runs in its original order. Tab-deck navigation and card dismissals have unit tests. No change in behavior.

## [2.9.0] - 2026-12-10

### Changed

- Internal: split the 1,658-line `local_engine.rs` into `process`, `engine`, `surface`, `setup`, `commands`, `surface_test_support` and `tests` submodules under `local_engine/`; no behavior change.
- Split the computer-use (Cua Driver) backend into focused modules (driver, window grants, actions, updates); no behavior change.
- Split the `irgat control` / `irgat app` command-line client (`control_cli.rs`) into focused submodules for help text, argument parsing and the app connection; no behavior change.
- **Internal: App.tsx slice 7.** About 1,000 lines of the workspace's JSX moved out of `App.tsx` (6,530 → 5,545 lines) into components under `src/app/ui/`: the main area, the title bar, the Chat page, the usage footer, the dialogs and corner notices, and one shared renderer for the workspace pages (Search, Inbox, Notes, Automations, Kanban, Fleet, Feed, Mail, Ideas) that both the full-size page and the docked panel now use. The docked panel's chat picking and the notice stacking are pure helpers with unit tests. No change in behavior.

## [2.8.0] - 2026-12-10

### Changed

- Internal: split the 1,771-line `automations.rs` into `store`, `commands`, `runs` and `tests` submodules under `automations/`; no behavior change.
- Internal: split the 1,769-line `memory_bear.rs` into `endpoint`, `cache`, `client`, `recall`, `scrub`, `validate` and `tests` submodules under `memory_bear/`; no behavior change.
- **Internal: App.tsx slice 6.** About 1,000 lines of the Irgat view state and overview panels, side panes, the artifacts panel, Irgat background runs (habits, tasks, code pipeline, live host), terminal dock sizing, Settings and Back/Forward navigation, window chrome commands and docked-view routing moved out of `App.tsx` (7,504 → 6,530 lines) into hooks under `src/app/hooks/`; the sidebar's session-row builders are now pure helpers with unit tests. No change in behavior.
- Internal: session controller slice 4. `submitSessionTurn`'s remote-host turns, busy-session follow-ups, turn commit and title generation, the per-turn app context (Irgat soul and memory, MemoryBear recall, mode prompts and tool hints) and the turn settle step (Completion Gate, Auto Review, usage) moved out of `sessionController.ts` (2,559 → 1,584 lines) into seven modules under `src/app/controllers/session/`, with unit tests for the turn commit. No behavior change.

## [2.7.0] - 2026-12-10

### Changed

- Split the worktree lifecycle backend (`worktree_lifecycle.rs`) into focused submodules (config, trust, ports, setup, worker, tests) with no behavior change.
- Internal: split the 1,780-line `mac_tools.rs` into `catalog`, `access`, `approvals`, `run`, `process`, `servers` and `tests` submodules under `mac_tools/`; no behavior change.
- **Internal: App.tsx slice 5.** About 1,000 lines of project actions, workspace tab closing, terminal panes, queued messages, composer session actions, plan actions, Changes views, tab layout actions and session workspace settings moved out of `App.tsx` into hooks under `src/app/hooks/`; the lazily loaded surfaces, the chat placement notices and the `pinnedTabWorkspace` helper now live in their own modules, with unit tests for the helper. No change in behavior.
- Internal: session controller slice 3. `compactSessionContext`, `saveSessionDraft`, `changeSessionModel`, `forkSessionAt`, `launchQuickComposerSession`, `selectProviderAccount`, `resetIrgatChat` and the Inbox link actions moved out of `sessionController.ts` (3,572 → 2,559 lines) into six modules under `src/app/controllers/session/`. No behavior change.

## [2.6.0] - 2026-12-10

### Changed

- Split the Azure DevOps backend (`azure_devops.rs`) into focused submodules under `azure_devops/` (HTTP, parsing, diffs, remotes, config); no behavior change.
- Internal: split the 2,359-line `checkpoint.rs` into `store`, `diff`, `snapshot` and `tests` submodules with no behavior change.
- **Internal: App.tsx slice 4.** About 1,000 lines of file, plan and artifact opening, history session actions (rename, pin, archive, delete, worktree removal), history loading and saving, Kanban card sessions, the sidebar's Irgat rail and Fleet row actions, Irgat Codex context migration and harness probing, Inbox/note/remote session starters and the add-to-chat listener moved out of `App.tsx` into hooks under `src/app/hooks/`, with unit tests for the extracted helpers. No change in behavior.
- Split `src/app/shell/Sidebar.tsx` (2,507 → 1,595 lines) into `sidebar/` modules: remote-session source, drawer, folder-prune and card-action hooks, the session context-menu builder (with tests), the session list, header pieces and the props type. No behavior change.

## [2.5.0] - 2026-12-10

### Added

- Settings › Diagnostics has a Token usage card: total tokens across your 40 newest chats (sent, reused from memory, saved to memory, written), the 5 biggest chats and a per-project ranking. Chats without token data say so instead of showing zero, and chats that could not be read are counted apart. Token usage only: plan-window quota shares are not part of this card yet.
- Auto Review "Patch-round effort" setting (Low / Medium / Same as chat, default Medium): review-fix turns step a high, xhigh, max, ultracode or ultrathink chat down to the chosen effort to save quota, and never raise a chat already on low.
- A calm notice above the composer when an idle chat passes ~100K tokens (or 60% of the model's context window), with "Start fresh with summary" (copies a short recap to paste into a new chat) and a per-chat Dismiss that lasts until the app restarts.

## [2.4.0] - 2026-12-10

### Changed

- Split the in-app browser backend (`browser.rs`) into focused submodules for certificate trust, cookies, Chrome profile import, favicons and page watching. No behavior change.
- Split the iPhone link backend (`phone_link.rs`, 2,137 lines) into `projection`, `actions`, `backend`, `config` and `tests` submodules under `src-tauri/src/phone_link/`; no behavior change.
- Split the self-update backend (`src-tauri/src/self_update.rs`, 2,114 lines) into submodules under `src-tauri/src/self_update/` (versions, GitHub releases, processes, source checkout, macOS install, tests); no behavior change.
- Split the 4,380-line `src/styles/index.css` into layer and feature stylesheets (`tokens`, `base`, `shell`, `transcript`, `controls`, `markdown`, `panels`, `agent-chat`, `terminal`, `zen`, `overlays`) imported in the original order; the built CSS is byte-identical.

## [2.3.0] - 2026-12-10

### Changed

- Split the browser-access backend (`web_access.rs`) into focused submodules (HTTP serving, engine views, actions, Tailscale probing, tests) with no behavior change.
- Split the secrets vault backend (`secrets.rs`) into `agent`, `commands` and `tests` submodules so every file stays under ~1,200 lines; no behavior change.
- Split the Rust ideas backend (`src-tauri/src/ideas.rs`, 2,848 lines) into submodules under `src-tauri/src/ideas/` (search, normalize, store, agent actions, tests); behavior and saved data are unchanged.
- Session controller slice 2: history-session removal/selection, automation launch, worktree removal and check repair, turn stop/takeover, and queued-message dispatch moved out of `sessionController.ts` (4,930 → 3,568 lines) into `src/app/controllers/session/`. No behavior change.

## [2.2.0] - 2026-12-10

### Changed

- Split the Kanban backend (`src-tauri/src/kanban.rs`, 4,700 lines) into focused submodules under `src-tauri/src/kanban/` (boards, cards, columns, sessions, agent CLI, validation, tests). No behavior change.
- Split the Rust mail module (`mail.rs`, `gmail.rs`, `imap_smtp.rs`) into smaller submodules under `src-tauri/src/mail/`; no behavior change.
- Split the Rust notes backend (`notes.rs`) into smaller submodules under `notes/` (assets, store, markdown, agent actions, tests); behavior and saved data are unchanged.
- **Internal: App.tsx slice 3.** About 1,000 lines of harness event queues, session status sets, the provider sign-in prompt, automation scheduling, kept-turn takeover, Mail chats, Irgat child chats (board cards, ideas, feed), Irgat completion and long-turn loops, and orchestration card actions moved out of `App.tsx` into hooks under `src/app/hooks/`, with unit tests for the extracted helpers. No change in behavior.

## [2.1.0] - 2026-12-10

### Added

- **System health at a glance.** **Settings › Diagnostics** now opens with a System health card: running agents and the app's memory use, MemoryBear (on/off and how the last recall went), the last data backup, and the 24/7 engine and heartbeat, each with a green, amber or red dot and one Refresh button.

### Changed

- **Internal: App.tsx slice 2.** About 1,000 lines of side-question threads, the terminal dock, page navigation, keyboard shortcuts, the Chat page list, Irgat chat badges and docked panels moved out of `App.tsx` into hooks under `src/app/hooks/`. No change in behavior.
- **Internal: sessionController.ts slice 1.** Pure session helpers, session persistence, side-question (btw) actions and approval answering moved into `src/app/controllers/session/`, cutting `sessionController.ts` by about 1,200 lines with no behavior change.

### Fixed

- **Auto Review no longer makes the app stutter.** A Claude reviewer now sends its output to the window about five times a second, as intended, instead of once per word, and its diff prompt is no longer scanned for `@file`, `/skill` and note mentions (which indexed the whole project on every review round).

## [2.0.0] - 2026-12-10

### Added

- **Daily data backups.** Irgatos now copies its own data (chats, Irgats with their tasks and memory, notes, kanban, ideas, settings) into `backups/` inside its data folder once a day, in the background, and keeps the newest 10. Live databases are copied consistently while the app keeps running. Caches, logs, downloaded binaries, the rebuildable search index, provider API keys and tokens, the secrets vault and phone pairing keys are left out by design (re-enter keys and re-pair phones after a restore), as are symlinks, executables and files over 512 MB (counted as "skipped"). A copy that failed to save a file it tried to copy, or that would leave less than 1 GB free, is never counted as a finished backup and never pushes out a good one. **Settings › Diagnostics › Data backups** shows the last backup, why the last attempt failed if it did, and has **Back Up Now** (within an hour of the last backup it returns that one, so repeated requests cannot push out the daily history); agents can run `app backups.list` and `app backups.create`.

- **MemoryBear long-term memory and team memory.** Point **Settings › Connections › MemoryBear** at your own MemoryBear server and save its key. Each Irgat then remembers past conversations in its own memory and recalls what matters before it answers; a plain "ok", "tamam" or "devam" does not trigger a recall, and one Irgat never sees another's memory. Tell any Irgat that something holds for all of them ("herkes hatırlasın") and it goes into the team memory every Irgat reads from its next turn, for your general preferences only, never a single project's details; rules with an end date stop loading after it. Habit reports and task wake-ups are remembered on their own, apart from the chat, and passwords and keys are removed before anything is saved or recalled.

- **Each Irgat keeps to its own projects.** An Irgat given projects now reaches only those: code search, boards, notes, ideas, artifacts and outside Claude Code sessions from other projects are left out or refused, and its auto-approve rules and habit runs ask you before a step touches files outside them. Chats it starts get the same limits and mailboxes. Asistan still reaches everything, and a chat that is not an Irgat's works as before. Server and account tools (and the whole Vault list) stay on for Asistan and Irgats with no projects; turn them on for any other Irgat under **App access** in its Settings, where **Feed** can be allowed too (the Feed's collector always has it). An Irgat without a mail policy is no longer given every mailbox.

- **Self-signed certificates in the Browser panel.** Admin panels on your own servers (Proxmox, iDRAC, local dashboards) no longer open as a blank page. The panel says the server's certificate is self-signed or can't be verified, and **Trust & Continue** trusts only that `host:port`, kept across restarts. The amber shield in the address bar removes the trust. Nothing is trusted without your click.

- **Ponytail mode.** Turn on [Ponytail](https://github.com/DietrichGebert/ponytail) (`lite`, `full`, or `ultra`) in **Settings › ADHD mode**, from the status bar switch beside **ADHD**, or per chat with `/ponytail [lite|full|ultra|off]` and `"stop ponytail"`. Project sessions and sessions started by an Irgat get the ruleset once per conversation and end each reply with what was skipped and any risk.

- **Semantic code search for agents.** Point **Settings › Providers › Semantic search** at an EmbeddingGemma server, save its key and index a project. Indexing runs in the background and only re-embeds changed files. Agents then run `app code.search` to find code by meaning and by name: results from the index are merged with `git grep` on the query's identifiers. It is read-only, works in any agent turn without `/operator`, and falls back to grep alone while a project is unindexed or still indexing.

- **Search by meaning.** With Semantic search set up, the Search page also finds chat messages and the open project's code by what they mean, not only by the words you type. Those results carry a **meaning** tag and come after the word matches. Chat history is indexed in the background, newest first (up to the latest 6,000 messages), and only changed chats are read again; while it runs the page says how far it has got. Word search works as before when Semantic search is off.

- **Mail.** A new Mail page in the sidebar shows Gmail through your [Executor](https://executor.sh): paste its URL and an API key on the page, and Irgatos never holds a Google credential. Every Gmail account connected in Executor shows up: one newest-first list across all of them, or one account at a time. Read threads, archive them, and write or edit replies. **Start chat** opens an agent chat about a thread in the project you pick; that chat's agent can run `app mail.read` and `app mail.draft` to read the thread and save a reply as its Gmail draft, but it cannot send. A reply goes out only when you press **Send** and confirm.

### Changed

- **Auto Review runs in the background without slowing the app.** Reviewer chats no longer appear in the sidebar or redraw the window while they work; the review pill on your chat shows progress, and says "Review sırada…" when a review waits its turn. At most two reviews run at once. When a review ends, its reviewer stops and the chat moves to **Archived**, where you can still open it. Reviewer chats left in the sidebar by earlier versions move to Archived once, the first time each project loads; nothing is deleted.

- **Adding a Linux container over SSH.** Setup no longer fails on hosts without systemd, such as Coder workspaces: the host then runs as a background process that survives SSH disconnects, and the next connection starts it again after a restart. Unpacking the Node.js runtime as root inside a container no longer fails with "Cannot change ownership".

- **Adding a machine over SSH works without a GitHub release.** For macOS and Linux hosts, **Settings › Connections › Add machine** and **Update Host** now send the host code built into the installed app over SSH, and the host fetches its pinned Node.js runtime from nodejs.org. Before, setup downloaded the host package from a GitHub release for the app's version, and failed because no such release existed. The machine needs HTTPS access to nodejs.org the first time. Windows hosts still use the release package.

- **Voice mode reads a short summary.** Instead of the whole reply, voice mode now says in a sentence or three what the agent did, what it changed and any question it asks you, in the selected speech model's voice. With a Live voice (Gemini) key the summary comes from Gemini Flash-Lite in the reply's own language. Without one, or when that call fails, it reads the reply's opening paragraph, its questions, its `Next:` lines and a closing offer, and leaves code, tables and file lists on screen. Turn off **Settings › Voice › Read a short summary** to hear the whole reply again.

### Fixed

- The status bar is the same in projects, Irgats and chats: the **ADHD** switch moves from the Irgat's composer to its status bar, and Irgats and chats get a **Terminal** button (and `⌘\``) that opens a terminal in their own folder, home included, without leaving the view.
- Chats get the **Browser** too. It opens beside the chat and is the same browser as in projects, so its pages stay open when you move between a chat and a project.
- Voice mode in an Irgat chat no longer turns itself off while a message is sending, so the Irgat's reply is read aloud again.
- Chats in the sidebar show whether each one is working (spinner), waiting on you (amber dot) or has a new reply, and can be renamed, pinned, added to the board or deleted from right-click or the row's **…** menu.
- Deleting a session always asks first, from the Delete key, the context menu, a one-session tab or **Settings › Archive**, like chats and Irgats do. Removing an Irgat habit and deleting a note ask first too.
- Irgat chats in the sidebar show the same working, waiting and new-reply states and can be renamed from their menu.
- Session cards on an Irgat's overview rename, archive and delete like the sidebar's, and show **Done** and **Interrupted**.
- **Fleet** lists sessions that stopped mid-turn under their own **Interrupted** group instead of hiding them in Idle, and its rows offer open, stop, add to board, archive and delete.
- Right-clicking an Irgat on the compact rail opens its menu, as on the full rail.
- The project picker shows when an Irgat is working or waiting, its unread replies, and which projects have an agent at work.
- The floating Irgat chat reads the reply aloud even when a message is queued, and offers **Retry** for a message that was not delivered.
- A failed reading no longer stays on screen after voice mode is turned off or the next reply is read.
- Group chats handle `/i-have-adhd` and "stop adhd mode" themselves and give each turn the ADHD rules while the mode is on. A restored draft that @mentions a member sends on Enter, and voice mode stops while a terminal has focus.
- The Irgat composer keeps the caret while a message sends.
- The composer's ADHD chip matches the size of the quota and model name beside it, and the Pi refresh button matches the other refresh buttons.
- **Settings › Voice** shows a speech preview error and a transcription key error each in its own row, and Settings search finds **Menu bar icon**.

### Removed

- MemoryProxy (TencentDB Agent Memory) support. Irgatos no longer answers questions it took for that relay's session-init prompt, so a question whose choice the agent marked "(Recommended)" waits for you instead of being answered with its last choice or turned down.
- **All chats** from the sidebar's Chats section; the chats are listed right there.
- The next step beside the ADHD switch. The status bar shows only the switch, and **Settings › ADHD mode › Next step in status bar** is gone.

## [0.5.3] - 2026-10-15

### Added

- Choose Drama, EMA Lightning or Kahya TTS in Voice settings. The saved choice applies to previews and spoken replies.
- Collapse each Irgat's child chats and delete an individual child chat with confirmation while keeping the Irgat's identity, memory and other chats.

### Changed

- Chats appear directly below Projects in the sidebar.

### Fixed

- Irgats can list and read their own primary and child chats without requesting project access. Other projects still require approval.
- Project access requests remain visible in chat until the user allows or denies them, including after an assistant reply, a failed turn or an app restart.

## [0.5.2] - 2026-10-14

### Changed

- **chore(rebrand): drop remaining /mono alias and mc/ worktree prefixes.** New worktree branches are created as `irgat/<id>` (orchestration workers as `irgat/orch-<id>`), and the remote host accepts only `irgat/` names for automatically created branches. Existing `mc/` branches stay as they are, but are now treated like any other branch: rename them with git, and delete old `mc/orch-` branches by hand.
- **HTML artifacts are served from `irgatartifact://`.** Nothing to do: artifact links are built when they are shown.

### Removed

- **The `/mono` command alias.** Use `/operator` (or `/irgat`).

### Fixed

- **The remote host no longer rewrites the git index while reading.** Status and diff reads ran with optional locks, so they could refresh `.git/index` behind your back and collide with your own git commands.

## [0.5.1] - 2026-10-14

### Changed

- **chore(rebrand): scrub remaining references to the former name.** Irgatos is the only name left in the app, its settings keys, its folders, its docs and its tests.
- **Updates come only from `wegvon/irgatos`** (or a configured repository, or the checkout's `origin`). The fallback to the former repository is gone.

### Removed

- **One-time import of pre-Irgatos app data.** The app no longer looks for data folders, the database file, browser settings or host data left by the app it grew out of. Nothing on disk is deleted; data already carried over by an earlier version stays where it is.
- **Old command and tag aliases** that existed only under the former name. `/irgat` and `/operator` still work.

## [0.5.0] - 2026-10-14

### Added

- **Chat.** Ask about anything, with no project and no Irgat. A new **Chat** entry under Inbox in the menu (and on the compact rail) opens a list of your chats beside the open conversation. It works even when no project is open.
  - Chats run in a private scratch folder (`~/.irgatos/scratch`, or the system temp folder when the home folder can't be used). There is no git, no worktree, and the folder never shows up in recent projects.
  - A chat is a full session: streaming, approvals, questions, stop and resume, usage limits, the model and harness picker, attachments, the microphone and the ADHD switch all work as in a project chat. The branch and worktree controls are hidden.
  - **New chat** (`⌘⇧H` / `Ctrl+Shift+H`) starts one and reuses an empty chat rather than piling them up. `⌘⇧N` stays **New Window**.
  - Chats are titled automatically and can be renamed, pinned and deleted (with a confirmation). They persist across restarts, and the chat that was open comes back where you left it.
  - The list shows which chats are running, which need you, and which have a reply you haven't read. The menu badge counts chats that need you first, then unread replies.
- **Chats on the Board.** Chats get cards on their own **Chats** board, which a new **Chats** button on the Board header switches to. Cards move between In progress, Review and Done as the chat works, waits on you or finishes, and show a **Chat** badge.
  - **Add to Board** in the chat header and the row menu files a chat, or shows its card once it has one. Starting a card from the Chats board opens a new chat with the card's text ready to send.
  - Clicking a card's chat opens it in the Chat view. When a chat or session is waiting on a tool permission, **Allow** and **Deny** sit right on its card and in the card's dialog.
  - The "Other projects" strip names the Chats board when chats are working or waiting on you.
- **Fleet lists chats** under a **Chat** label, with their approvals and questions answered from Fleet as for any session.

### Changed

- **Artifacts moved into the menu.** It is no longer a tab in the project sidebar header (now Sessions, Explorer and Changes). It sits in the menu right under Board and Fleet, with the same live count, and opens the same Artifacts panel for the current project. Links that open an artifact still land on the panel, and the Irgat Overview keeps its own Artifacts tab.

## [0.4.0] - 2026-10-14

### Added

- **ADHD mode.** Built in from [i-have-adhd](https://github.com/ayghri/i-have-adhd) by Ayoub Ghriss (MIT). When it is on, every session and Irgat chat gets the upstream ruleset with its next message: lead with the next action, number multi-step work, end with one concrete next step, suppress tangents, restate state every turn, give estimates in minutes, make wins visible, state errors plainly, cap lists at five and drop the preamble, recaps and closers.
  - Turn it on from the **ADHD** switch in the status bar or under a Irgat's composer, or in **Settings › ADHD mode**. The choice survives restarts. Each conversation receives the rules once, again when its provider conversation is replaced, and a one-line notice when the mode is turned off.
  - `/i-have-adhd` (or `/adhd`) toggles the mode for one chat, `/i-have-adhd on` and `off` set it, and sending just "stop adhd mode" or "normal mode" turns it off there. Irgatos handles these itself, so they never reach the agent.
  - Beside the switch, the status bar keeps the step a working agent is on ("Step 2 of 5: …") or the `Next:` line its last reply ended with, and shows a finished task list as "5 of 5 done".
- **Live voice (Gemini).** Talk with an Irgat or a session's agent in real time, both ways at once, through the Gemini Multimodal Live API. Press the **Live** button in the composer; a floating pill shows Listening, Thinking, Speaking or Delegating task…, with **Mute** and **End live**.
  - The call opens with the Irgat's SOUL.md, MEMORY.md and the recent conversation, plus the ADHD rules when ADHD mode is on. Talking over the agent stops it at once, from the microphone or from Gemini's own voice detection.
  - Gemini can hand real work to the chat's agent (`delegate_to_irgat_session`) and tells you the result when it finishes. It can also save a note (`save_irgat_note`) and, for Irgats, remember a fact (`update_irgat_memory`).
  - What both sides said is added to the chat, and the next typed message carries it to the agent.
  - **Settings › Voice › Live voice (Gemini)** stores the API key, or picks up `GEMINI_API_KEY` / `GOOGLE_API_KEY` from your shell. It also sets the voice (Puck, Charon, Kore, Fenrir, Aoede), the model, interrupt-on-speech and whether calls are saved to the chat.
- **Redline batch review.** Collect review notes while you read and send them to the agent as one turn, following the guided review flow of [hermes-redline](https://github.com/silentpr0/hermes-redline) (MIT).
  - **Add to Review** sits beside **Add to chat** on editor selections, diff line comments, transcript replies and plans, Artifacts and Irgat documents, Markdown previews and plan tabs. Each note is a change, a question or a comment and keeps the quoted lines it is about.
  - The review tray above the composer lists the open notes to inspect, edit, delete, resolve or reopen. **Submit Review** sends them as one numbered turn, or inserts them into the draft.
  - The title bar badge shows how many notes are open for the project or Irgat in front and opens the tray. Notes are kept per project or Irgat in the app, never as files in the working tree.
- **Coding agents in plain terminals.** A terminal tab or dock running Claude Code, Codex, Cursor Agent, Gemini CLI, OpenCode, GitHub Copilot CLI, Amp, Qwen Code or any other of the 24 agents in the catalog now shows which agent it is and whether it is working, waiting for you, idle or done, read from the screen the agent draws. The patterns are adapted from [herdr](https://github.com/herdrdev/herdr) (Apache-2.0).
  - A badge on the terminal's tab names the agent and its state, pulsing while it works and amber while it waits for you.
  - The Kanban board lists running terminal agents above the columns, and a click opens their terminal.
  - Notifications say when a terminal agent needs you or has finished in the background, and open the terminal when clicked.
- **Messages wait for a busy session.** A session message sent to a session that is waiting on a tool approval or a question is held as **Blocked** instead of being typed into the prompt. It goes out on its own once the session is free; the pill can open that session to approve or answer, or send the message anyway.
  - A message the target has not picked up, or stopped making progress on, is marked **Stalled** and can be sent again.
- **Group chats show who is stuck.** The room's status bar says when the member replying waits on an approval or a question (answer it right in the room) or has stalled, with **Answer** or **Review** to jump there, and **Retry** or **Skip** for a stalled turn.
- **Inbox snooze and triage.** Snooze any Inbox item for an hour, until later today, tomorrow morning, next week or a custom time. Snoozes survive restarts and the item comes back with a **Back in your Inbox** toast and a badge when the time is up.
  - Triage pills **All**, **Needs action**, **Agent activity**, **Drafts** and **Snoozed**, each with a live count, and the last pill is remembered.
  - Replies you start on an Inbox item are kept as drafts per item until sent.
- **Completion Gate.** A validator that runs after each agent turn: `npx tsc --noEmit`, `npm test`, `cargo check` or your own command, switched on per project (**Settings > Worktrees**) or per session (the bar above the composer).
  - Exit 0, or a run that times out, marks the turn **Verified ✓**. A failing check sends its output back to the agent as a follow-up so it fixes its own errors, up to 3 times per message you send, with **Stop retries**.
  - The command runs in its own process group with `CI=1` and `IRGATOS_CHECK=1` and is stopped on timeout or cancel.
- **Habit guards and triggers.** On a habit's page:
  - **Ask before each run** puts the run in Fleet's **Needs you** and on the habit's card with **Approve** and **Skip**. An approval nobody answers lapses after 12 hours.
  - **Only run if** a command passes (exit 0, 60 second limit) or an expression is true, such as `now.weekday != 0 && trigger.json.branch == "main"`. A false condition skips the run without starting an agent and records why.
  - **Wait before running** delays a due or triggered run by up to a day.
  - **Trigger** gives the habit a secret local URL (`curl -X POST http://127.0.0.1:47615/habits/<token>`) that only this computer can reach, so scripts and CI can start it. The request body reaches the run as quoted data and as `trigger.payload` / `trigger.json`.
  - Irgats can set the same guards through `app habits.add` / `habits.update`, but only you can turn approval off.

### Fixed

- A running turn is saved every few seconds, so a crash or power loss mid-reply keeps what had already streamed in. Streams of changes no longer hold saves back.
- State files (Irgat index, checkpoints, turn reviews, remote machines) are written to a temporary file and renamed into place. A file that no longer parses is kept as `<name>.corrupt-<time>.bak` and its last good copy restored instead of starting empty.
- The session database keeps three rolling copies, taken at most every ten minutes while sessions are saved. A database that no longer opens is set aside and the newest good copy takes its place.
- A malformed Irgat roster, group room list or room transcript in local storage is kept aside instead of being overwritten by the next save, and the roster and rooms fall back to their last good copy.

## [0.3.0] - 2026-10-14

### Added

- **Quota auto-hold.** When a provider reports a usage limit, Irgatos reads its reset time (epoch, JSON, ISO, relative or wall-clock with zone) and puts that harness and account on hold, with a fallback window under **Plan limits** when no time is given.
  - Queued prompts, habit runs and scheduled automations wait with a **Paused until quota reset** label instead of failing or being skipped as missed, and pick up on their own when the hold ends. **Run anyway** overrides a hold.
  - Session and Irgat composers show a countdown banner with **Resume now**.
- **Session resume.** Sessions cut off by an agent exit, crash, dropped connection or app restart show an **Interrupted** banner with **Resume session** and a sidebar badge. Resume continues the provider thread where it can, or re-sends the unanswered prompt with a transcript recap when the thread is gone.
- **Worktree ports and setup.** Each linked worktree gets its own port from the project's range (default 4100–4199), avoiding sibling worktrees and busy ports. Agents, terminals and setup see it as `PORT` and `IRGATOS_PORT`, with `IRGATOS_WORKTREE` and `IRGATOS_MAIN_WORKTREE`.
  - A setup command from `.irgatos/worktree.json`, or this clone's override in **Settings > Worktrees**, runs in the background after a worktree is created. The composer shows its progress and output with a rerun action, plus a port badge that opens the dev server in the browser panel.
- **Fleet.** One view of every open session and Irgat chat across projects, sorted into **Needs you** (approvals with the exact command and agent questions, answerable inline), **Ready to review**, **Running** and **Idle**. The sidebar and both rails get a Fleet button with a live count of sessions waiting on you.
- **Lightpanda headless browser.** A **Lightpanda Headless Browser** card in MCP settings (and on the Irgats page) for a fast, low-memory headless browser agents can drive.
  - It finds `lightpanda` on `PATH`, Homebrew, `/usr/local/bin` or `~/.irgatos/bin`, or installs the official release binary into `~/.irgatos/bin` in one click. Lightpanda is AGPL-3.0, so Irgatos never bundles it and only runs it as a separate process, always with `LIGHTPANDA_DISABLE_TELEMETRY=true`.
  - One click adds `lightpanda mcp` to Claude Code, Codex, Cursor or OpenCode for all projects.
  - An optional background `lightpanda serve` on `127.0.0.1` gives agent sessions started while it runs, Irgats and Habits included, its CDP address in `IRGATOS_LIGHTPANDA_CDP_URL` and `LIGHTPANDA_CDP_URL`. It can start with Irgatos.

## [0.2.0] - 2026-10-14

### Added

- **Artifacts.** A new Artifacts tab sits beside Sessions, Explorer and Changes, with a count badge, and in every Irgat's overview. It gathers what the agents made: files written or edited by tool calls, HTML pages, SVG graphics, Mermaid diagrams, Markdown documents and plans, long or named code, JSON and SQL blocks, images and attachments (page-annotation screenshots included), plus anything you pin or create yourself.
  - The list narrows by session (this session or all of the project's sessions), by kind (Files, Previews, Docs, Code, Media) and by search, and is fully keyboard driven.
  - The viewer opens as a workspace tab with Preview and Source. HTML and SVG render in a sandboxed frame, Markdown is rendered, images zoom and fit, and written files are read live from disk with Open and Explorer buttons.
  - Copy, Add to Chat (the active chat or any open one), Save as Note (once, however fast the clicks), Save to File… and Pin work from every artifact.
  - Code blocks, diagrams and file-writing tool calls in a conversation have an Open in Artifacts button.
- **Irgat group chats.** Bring Irgats with different specialities into one room from the group button beside `+` in the Irgat rail. Pick two or more Irgats, set an optional name, and they reply in turn, each with its own soul, memory, harness and model, seeing the room's roster and what the others already said.
  - `@Name` sends a message only to the members it mentions. Otherwise the members toggled on in the reply bar answer in order, either everyone ("All in order") or only those you pick.
  - A reply that mentions another member hands it one follow-up turn when Follow-ups is on, or offers a "Let @Name reply" chip when it is off.
  - The room streams the live reply with Stop, approvals and an "Up next" line, shows failed turns with Retry, and keeps the Irgat composer's dictation, voice mode, attachments and an `@` member picker.
- **Add a saved note to an open chat.** Add to chat on a note lists the open chats (the Irgat in full view or the focused pane first, then the other panes and tabs) with a New chat entry last, and adds the note without touching what is typed.
- **Direct messages between sessions.** **Send to session…** on any message, or on selected reply text, lists the sessions open in tabs and panes, siblings in the same project first, with their agent, model and status. Pick **Queue in composer** to drop the text into that session's draft, or **Send & run** to start a turn there headed `[Message from session "<sender>"]`. A broadcast row reaches every sibling at once, and **Bring the reply back here** returns the answer as a new turn.
  - Each message is tracked from Queued to Delivered to Replied, with timestamps. Pills under the sending reply and under the receiving turn show the state, and clicking one opens the other session at the linked message. Messages still on their way show above the receiver's composer.
  - **Cooperative mode** (a switch in the same dialog) tells agents which sibling sessions exist. An agent can then hand off work with `@send:"<session>" <message>` or ask a question with `@ask:"<session>" <question>` on its own line, and the answer to an `@ask` comes back to it. Chains stop after four hops, and failed directives show why on the sender's pill.

### Fixed

- Saving a note, or opening a new page in an Irgat's overview, files it once however fast the clicks come.

## [0.1.0] - 2026-10-14

### Added

- **Irgatos identity.** The app is named Irgatos, ships as `com.irgatos.desktop` with its own icon.
- **One-click commit and push** from the source control panel, with progress that survives React StrictMode.
- **Dictation and voice mode in the Irgat chat box**, sharing one implementation with the session composer.
- **Attach folders** from the Irgat chat box and the session composer's plus menu, or by dropping them on the floating chat. The agent gets the folder's path and a summary of its top level, leaving out version control, dependency, build and gitignored entries.
- **The in-app browser beside an Irgat.** The browser panel stays open next to a full-view Irgat, and page annotations, screenshots, notes and Add to Chat go to the Irgat's chat instead of a hidden session.
- **Kanban boards that fill themselves.** Every project session gets a card in the column for its state and moves when that state changes. Sessions waiting on an approval or an AskUserQuestion answer move to Review with a badge, the board opens on the sidebar's project, and a strip lists other projects with active sessions. Cards you delete or unlink stay off until the session needs you again.
- **Version at a glance.** The running version appears beside Settings in the sidebar, in the Settings header, and under Settings › General › About together with the commit it was built from. `npm run version:bump -- <x.y.z|patch|minor|major>` updates every version file at once, and `npm run version:check` verifies they agree.
- **Check for Updates that works.** The macOS app menu, Settings and the sidebar share one Software Update window that shows the installed and available versions and walks through Checking, Up to date or Update available, Downloading, Installing and Relaunching.
  - **GitHub Releases:** Irgatos checks the latest release on `wegvon/irgatos` (or a configured repository, or the checkout's `origin`), compares versions and commits, downloads the macOS `.app.tar.gz` or `.dmg` for your architecture, removes the quarantine flag, replaces `/Applications/Irgatos.app` (asking for an administrator password only when needed) and relaunches.
  - **Source checkout:** when Irgatos runs from a git checkout, newer commits on its branch are offered as **Rebuild & Relaunch**, which fast-forwards the checkout, rebuilds the app and installs it.
- The Release workflow runs for `v*` tags or by hand and publishes the macOS archives and disk images the updater consumes. Apple signing, notarization and Tauri updater signatures are used when their secrets exist; without them the workflow publishes ad-hoc signed builds.

### Fixed

- The macOS bundle uses the Irgatos `.icns` icon.
- Handing a session off to Claude Code, Codex or OpenCode through a MemoryProxy relay no longer stops on its Chinese "关联资产" (link team assets) question. Irgatos answers it with "don't link" automatically and shows any remaining prompt in English.

[Unreleased]: https://github.com/wegvon/irgatos/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/wegvon/irgatos/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/wegvon/irgatos/releases/tag/v0.1.0
