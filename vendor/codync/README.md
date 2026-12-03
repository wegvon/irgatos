# vendor/codync

Irgatos' phone link is built on [Codync](https://github.com/leepokai/Codync)'s phone-host protocol, so the iPhone app from our Codync fork can talk to Irgatos.

- Files listed in `FILES` are upstream copies, unchanged. `UPSTREAM` is the Codync commit they came from. Refresh with `./sync.sh /path/to/Codync`, then run `cargo test` in `phone-link/`.
- Irgatos' own code goes in `phone-link/src/`, never in the copied files, so upstream updates stay a plain copy.
- Licence: Apache 2.0 (`LICENSE`, `NOTICE`). The Codync name, logo and Codync Cloud are not ours to use (upstream `TRADEMARK.md`).

Status (17 Nov 2026):

- `crypto.rs` passes upstream's test vectors.
- `phone-link/src/`: host identity (`identity.json`), paired phones (`devices.json`), one-time pairing codes and the QR link (`<scheme>://pair?v=3…`), the end-to-end channel (handshake, sealed frames, inner RPC, subscriptions, pairing with the user's yes/no, revocation) and the direct route `GET /channel?v=1`.
- `cargo test` in `phone-link/`: 21 tests, including a phone written from the spec that pairs, reconnects, calls and subscribes over a real WebSocket.
- Irgatos side: `src-tauri/src/phone_link.rs` (port 47621, Settings → Connections → iPhone app: QR, the Mac's yes/no with six digits, paired phones) relays calls to the main window; `src/features/phone-link/` answers them through browser access (`handleWebAccess`) in Codync's model: Irgats and Fleet chats as bots, chat blocks as entries, approvals and single-choice questions as cards. Rooms show as groups (each reply under its Irgat; sending goes through the app's group runner). A chat made on the phone (`createBot`) starts on the Mac with its first message; the new-chat screen lists the Mac's projects (`listDirs`) and agents (`hello.backends`, `agentModels`). Turning the link off closes open channels.
- Not yet: routines (habits), usage, uploads, editing bots, push, the relay and the mailbox. The answer to `hello` claims Codync's version (`VERSION` in `phoneLink.ts`): keep it at the `UPSTREAM` release.

`phone-link/rustfmt.toml` matches upstream's; `crypto` is `#[rustfmt::skip]` so formatting never touches an upstream file.
