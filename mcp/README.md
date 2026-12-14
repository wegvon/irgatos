# Irgatos MCP server

Lets an outside agent — Google Antigravity, Claude Desktop, Cursor, any MCP
client — hand work to Irgatos and follow it. Every task it delegates is an
ordinary Irgatos chat, so it also shows in the desktop Fleet, on the phone page
and in the island.

It is a zero-dependency stdio server that talks to the app's own browser-access
API (`http://127.0.0.1:47620`), so the app must be running with
**Settings > Browser access** turned on (that also creates the access token the
server reads from the app's data folder).

## Build

```sh
npm run mcp:build      # -> build/mcp/irgatos-mcp.mjs
npm run test:mcp
```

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
| `irgatos_delegate` | Start an agent chat in a project (local or remote host), optionally on a `model` (id, short or display name) and `effort`; with neither `model` nor `harness` it uses the latest Opus (`claude:opus`, currently Opus 5.5) when that machine's catalog lists it, and `effort` defaults to `medium` on that model → `sessionId` |
| `irgatos_wait` | Block up to 50 s until the chat finishes (including active Auto Review rounds by default) or needs input (woken by `/api/events`, polling every 1.5 s without it) |
| `irgatos_status` | State, current step, pending approvals/questions, Auto Review status/findings/`reviewerSessionId`, last reply, transcript |
| `irgatos_overview` | Everything Irgatos runs: needsYou / running / review / interrupted (+ idle count), with Auto Review status per chat; filter by host |
| `irgatos_auto_review` | Inspect Auto Review settings, per-project defaults, active/recent chat reviews (score, findings, `reviewerSessionId`), and Code Pipeline runs |
| `irgatos_set_auto_review` | Toggle Auto Review per chat (`inherit`/`on`/`off`), stop/clear an active review, or toggle a project default |
| `irgatos_send` | Follow-up message to a chat |
| `irgatos_respond` | Allow / deny / allowAll an approval |
| `irgatos_answer` | Answer an agent's question |
| `irgatos_stop` | Stop a running chat |
| `irgatos_set_model` | Change a chat's model and/or effort for its next message |
| `irgatos_delete` | Delete a chat, on its remote host too |
| `irgatos_irgats` | Irgats with their main chat and topic chats (titles and state); filter by id or name |
| `irgatos_irgat_open` | Open an Irgat's main chat or one of its topic chats (by Irgat id or name) → `sessionId` |
| `irgatos_irgat_new_chat` | Start a new titled topic chat under an Irgat, optionally on a `model`/`effort` and with a first `prompt` |
| `irgatos_irgat_manage` | Full Irgat personnel management: read/update profile & settings, create/delete, read/write `SOUL.md`/`STATE.md`/`PLAYBOOK.md`/`MEMORY.md` & topic notes, pause/resume |
| `irgatos_irgat_habits` | List, create, update, run, pause, resume, stop, approve/skip, toggle Free hand, or delete an Irgat's 24/7 habits |
| `irgatos_irgat_tasks` | List, add, mark done, snooze, or cancel an Irgat's persistent wake-up tasks (`tasks.json`) |
| `irgatos_chat_manage` | Browse or search saved chat history across projects, open/restore, rename, or fork chats |
| `irgatos_chat_permissions` | Change a chat's permission mode (`ask`/`auto`/`full`) or resolve secret-access approvals (destructive) |
| `irgatos_board` | Full Kanban board control: list/filter cards, create, update, move columns, add comments, or delete cards |
| `irgatos_notes` | List, read, create, update, or delete shared Notes |
| `irgatos_ideas` | List, read, add, update, promote to Board/Irgat, or delete Ideas |
| `irgatos_feed` | Browse Feed/Trending posts, mark read/saved/hidden, and manage Feed interests |
| `irgatos_artifacts` | List and read artifacts (reports, documents, pages, images) produced in a project |
| `irgatos_mail` | List accounts/messages, read threads, search mail, send/reply, and archive/mark messages |
| `irgatos_inbox` | Read, search, and triage the unified Inbox |
| `irgatos_automations` | List, inspect, create, update, run, pause/resume, or delete Automations |
| `irgatos_goals` | List, create, update, complete, or archive Goals |
| `irgatos_system` | Inspect system health: usage limits, local services (MemoryBear/Browser/etc.), and available models |
| `irgatos_groups` | List, inspect, create, update members/settings, and post messages in Multi-Irgat Group Chats |
| `irgatos_group_delete` | Permanently delete a Multi-Irgat Group Chat (destructive) |
| `irgatos_worktrees` | List a project's git worktrees, local or remote |
| `irgatos_remove_worktree` | Delete a linked worktree (branch kept; `force` discards changes) |

Usual loop: `irgatos_projects` → `irgatos_delegate` → `irgatos_wait` until
`state` is `idle` or `needsInput` → `irgatos_respond` / `irgatos_answer` /
`irgatos_send` → repeat. Without a `model` or `harness`, delegated work runs
on the latest Opus (`claude:opus`, currently Opus 5.5) at `medium` effort when
that machine offers it; otherwise on the app's own default.

To work with a named Irgat (e.g. Infra, LocalAI, Asistan), call
`irgatos_irgats` first to see its main chat and topic chats with their titles;
either open and continue the matching topic chat (`irgatos_irgat_open` →
`irgatos_send`), or start a fresh titled topic chat (`irgatos_irgat_new_chat`).
Never send an unrelated topic into an arbitrary existing chat.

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
