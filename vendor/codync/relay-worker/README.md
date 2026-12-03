# Irgatos relay (Cloudflare Worker)

Lets the Irgatos iPhone app reach your Mac away from Wi-Fi and Tailscale. It is Codync's
private relay (`private-relay/` upstream, Apache 2.0) rebuilt as a Worker with one Durable
Object per computer, and speaks Codync's relay protocol (`docs/reference/remote-relay.md` §7),
so the phone app and the Mac's phone link use it unchanged. It only passes encrypted frames;
it can't read chats.

No accounts: your Mac enrolls with the relay token, and the Mac's own signed list says which
phones may connect. Push notifications, screen sharing (TURN) and public webhooks are not
served here.

## Deploy (once)

```sh
cd vendor/codync/relay-worker
npm install
npx wrangler login
npx wrangler deploy
openssl rand -base64 32 | tr -d '\n' | npx wrangler secret put RELAY_TOKEN
```

`wrangler deploy` prints the address (`https://irgatos-relay.<you>.workers.dev`). In Irgatos:
Settings › Connections › iPhone app, paste the address and the same token, then Save. Pair the
phone again (a new QR carries the relay address).

A custom domain: add it under `routes` in `wrangler.toml` and set `PUBLIC_URL` to it, since
requests are signed for the address the Mac and phone use.

## Test

`npm test` runs the Worker locally (`wrangler dev`) and checks enrollment, the signed ACL,
pairing sockets, forwarding, revocation, the mailbox and host replacement. The Mac side has
an end-to-end test against it:

```sh
npx wrangler dev --port 8787 --var RELAY_TOKEN:test   # in one terminal
PHONE_LINK_RELAY=http://127.0.0.1:8787 PHONE_LINK_RELAY_TOKEN=test cargo test -p irgatos-phone-link through_a_relay
```
