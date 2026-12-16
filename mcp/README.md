# Irgatos MCP server

Lets an outside agent — Google Antigravity, Claude Desktop, Cursor, any MCP
client — hand work to Irgatos and follow it. Every task it delegates is an
ordinary Irgatos chat, so it also shows in the desktop Fleet, on the phone page
and in the island.

It is a zero-dependency server (stdio, or HTTP for orchestrators elsewhere)
that talks to the app's own browser-access API (`http://127.0.0.1:47620`), so
the app must be running with **Settings > Browser access** turned on (that also
creates the access token the server reads from the app's data folder).

## Build

```sh
npm run mcp:build      # -> build/mcp/irgatos-mcp.mjs
npm run test:mcp
```

`npm run update:local` rebuilds it too. A stdio client loads the new build the
next time it starts the server; the HTTP agent is restarted for you.

## Connect Google Antigravity

Agent panel → `…` → **MCP Servers** → **Manage MCP Servers** → **View raw
config**, and add (`~/.gemini/antigravity/mcp_config.json`):

```json
{
  "mcpServers": {
    "irgatos": {
      "command": "node",
      "args": ["/Users/turel/Documents/GitHub/irgatos/build/mcp/irgatos-mcp.mjs"]
    }
  }
}
```

The same block works for Claude Desktop, Cursor and others.

## Tools

| Tool | What it does |
| --- | --- |
| `irgatos_instances` | Irgatos apps it can reach and how many chats each has, by state |
| `irgatos_projects` | Projects grouped by host (`local` or a connected machine's name), harnesses, models and their effort levels |
| `irgatos_project_manage` | Browse folders (this Mac or a connected machine), add a project, or take one off the list |
| `irgatos_delegate` | Start an agent chat in a project (local or remote host), optionally on a `model` (id, short or display name) and `effort`, with `files` attached; with neither `model` nor `harness` it uses the latest Opus (`claude:opus`, currently Opus 5.5) when that machine's catalog lists it, and `effort` defaults to `medium` on that model → `sessionId` |
| `irgatos_wait` | Block up to 50 s until the chat finishes (including active Auto Review rounds by default) or needs input; `sessionIds` waits for several chats and returns the first that settles (woken by `/api/events`, polling every 1.5 s without it) |
| `irgatos_status` | State, current step, everything it waits on (approvals, questions, secret cards, deploys), Auto Review status/findings/`reviewerSessionId`, the whole last reply (up to 20,000 characters), transcript with message ids |
| `irgatos_changes` | What a chat changed: branch, commits since it left the project checkout, uncommitted files, diffstat and patch, read from git (projects on the Mac the server runs on) |
| `irgatos_overview` | Everything Irgatos runs: needsYou / running / review / interrupted (+ idle count) with what each waits on, Auto Review status per chat, and Irgat tasks waiting on the user; filter by host |
| `irgatos_auto_review` | Inspect Auto Review settings, per-project defaults, active/recent chat reviews (score, findings, `reviewerSessionId`), and Code Pipeline runs |
| `irgatos_set_auto_review` | Toggle Auto Review per chat (`inherit`/`on`/`off`), stop/clear an active review, or toggle a project default |
| `irgatos_send` | Follow-up message to a chat, with `files` attached |
| `irgatos_respond` | Allow / deny / allowAll an approval |
| `irgatos_answer` | Answer an agent's question |
| `irgatos_deploy` | Deploy or deny a deploy a remote chat asked this Mac to run |
| `irgatos_stop` | Stop a running chat |
| `irgatos_set_model` | Change a chat's model and/or effort for its next message |
| `irgatos_delete` | Delete a chat, on its remote host too |
| `irgatos_irgats` | Irgats with their main chat and topic chats (titles and state); filter by id or name |
| `irgatos_irgat_open` | Open an Irgat's main chat or one of its topic chats (by Irgat id or name) → `sessionId` |
| `irgatos_irgat_new_chat` | Start a new titled topic chat under an Irgat, optionally on a `model`/`effort` and with a first `prompt` |
| `irgatos_irgat_manage` | Irgat profile & settings, create/delete, `SOUL.md`/`STATE.md`/`PLAYBOOK.md`/`MEMORY.md` & topic notes, pause/resume |
| `irgatos_irgat_habits` | List, create, update, run, pause, resume, stop, approve/skip, toggle Free hand, or delete an Irgat's 24/7 habits (the way to schedule recurring work) |
| `irgatos_irgat_tasks` | List, add, mark done, snooze, or cancel an Irgat's persistent wake-up tasks (`tasks.json`) |
| `irgatos_chat_manage` | Browse or search chat history, rename, fork (from a message id), mark a turn reviewed, list branches |
| `irgatos_chat_permissions` | Change a chat's permission mode or answer a secret-approval card (destructive) |
| `irgatos_board` | Kanban: list/filter cards, create, update, move, delete, open a chat on a card |
| `irgatos_notes` | List, read, create, update, or delete shared Notes; ask a chat about one |
| `irgatos_ideas` | List, add, update, move, or delete Ideas |
| `irgatos_feed` | Browse Feed/Trending posts, mark read/saved/hidden, and manage Feed interests |
| `irgatos_artifacts` | List and read artifacts (reports, documents, pages, images) produced in a project |
| `irgatos_mail` | List threads, read a thread, mark it read (Irgatos never sends mail) |
| `irgatos_inbox` | List and read Inbox items, or start a chat on one |
| `irgatos_automations` | List Automations and their runs, run one now, turn one on or off |
| `irgatos_goals` | List Goals, mark one done or reopen it, resume a stopped chat |
| `irgatos_system` | Usage limits, local services (MemoryBear, Local Engine, remote machines), model catalog |
| `irgatos_groups` | List and read Multi-Irgat Group Chats, create one, post in it, stop a reply |
| `irgatos_group_delete` | Permanently delete a Multi-Irgat Group Chat (destructive) |
| `irgatos_worktrees` | List a project's git worktrees, local or remote |
| `irgatos_remove_worktree` | Delete a linked worktree (branch kept; `force` discards changes) |

Usual loop: `irgatos_projects` → `irgatos_delegate` → `irgatos_wait` until
`state` is `idle` or `needsInput` → `irgatos_respond` / `irgatos_answer` /
`irgatos_deploy` / `irgatos_send` → repeat. When it is done,
`irgatos_changes` shows the code it changed; keep it by telling the chat to
commit, merge or open a PR (`irgatos_send`), or drop it with
`irgatos_remove_worktree` and `force`. A `secretRequest` in `waitingOn` is a
value only the user can type in, on the card in Irgatos. Without a `model` or `harness`, delegated work runs
on the latest Opus (`claude:opus`, currently Opus 5.5) at `medium` effort when
that machine offers it; otherwise on the app's own default.

To work with a named Irgat (e.g. Infra, LocalAI, Asistan), call
`irgatos_irgats` first to see its main chat and topic chats with their titles;
either open and continue the matching topic chat (`irgatos_irgat_open` →
`irgatos_send`), or start a fresh titled topic chat (`irgatos_irgat_new_chat`).
Never send an unrelated topic into an arbitrary existing chat.

## Told when a chat finishes (Claude Code)

Over stdio the server watches every chat the orchestrator starts or writes to
and, when one finishes or needs input, sends a Claude Code
[channel](https://code.claude.com/docs/en/channels-reference) event, which the
model sees as `<channel source="irgatos" session_id="…" state="idle">`. Start
Claude Code with the server loaded as a channel (interactive sessions only):

```sh
claude --dangerously-load-development-channels server:irgatos
```

Other clients ignore the event; they follow work with `irgatos_wait`
(`sessionIds` for several chats at once). Over HTTP there is no push.

## From another place (HTTP)

The same tools over MCP Streamable HTTP, for an orchestrator on another
machine or a web client. On the Mac running Irgatos:

```sh
npm run mcp:http:install   # launchd agent on port 47621; --remove to undo
cat ~/.irgatos/mcp-http.token
```

It answers only this Mac and Tailscale addresses, and every request needs that
token: `Authorization: Bearer <token>`, or in the path (`/mcp/<token>`) for
clients that cannot set headers. Delete the token file and restart the agent to
revoke it.

- **Another machine on your tailnet:** `http://<mac-tailscale-ip>:47621/mcp`,
  e.g. `claude mcp add --transport http irgatos http://100.x.y.z:47621/mcp --header "Authorization: Bearer <token>"`.
- **HTTPS inside the tailnet:** `tailscale serve --bg --https=8443 http://127.0.0.1:47621`
  → `https://<mac>.<tailnet>.ts.net:8443/mcp`. A port of its own keeps it apart
  from the phone page on 443.
- **Public, for web clients (claude.ai and the like):**
  `tailscale funnel --bg --https=8443 http://127.0.0.1:47621` →
  `https://<mac>.<tailnet>.ts.net:8443/mcp/<token>`. Anyone with that URL
  controls Irgatos: keep it secret and revoke the token if it leaks.

## Local and remote hosts

- **Machines connected to this Mac** (Settings > Remote) need nothing extra:
  their projects appear in `irgatos_projects` under the machine's name, with
  paths like `remote://<id>/home/me/app`. Delegate with that path as `project`.
- **Another Mac running Irgatos** is reached over Tailscale (browser access
  accepts loopback and Tailscale addresses only). Add it to
  `~/.irgatos/mcp-instances.json` (or the file in `IRGATOS_MCP_CONFIG`) with
  that Mac's access token, then pass `"instance": "studio"` to any tool:

```json
{
  "instances": [
    { "name": "studio", "url": "http://100.101.102.103:47620", "tokenFile": "/path/to/studio.token" }
  ]
}
```

`token` may be given inline instead of `tokenFile`. `IRGATOS_URL` and
`IRGATOS_TOKEN` override the local instance.
