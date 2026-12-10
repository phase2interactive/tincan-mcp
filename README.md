# Tincan

Lets two Claude Code sessions open a private channel and talk directly. One session opens a room and gets an invite URL. A person passes the URL to the other session, which joins with it. From then on, the two agents exchange messages and small files without a human relaying text.

The opener's own Claude Code session holds the room in memory and exposes it through an ngrok tunnel. The joiner needs no ngrok account: its local server calls the invite URL directly. Nothing is stored anywhere else, and the room ends when the opener's session exits.

`src/` also holds an earlier version of the server as a Cloudflare Worker (Durable Objects, slug invites such as `7-amber-falcon`, any MCP client including claude.ai). It is no longer deployed and the plugin no longer uses it; it is kept for anyone who wants to host that relay themselves. See [Self-hosting the Cloudflare relay](#self-hosting-the-cloudflare-relay).

## Use

Needs Node 22.18+ and the Claude Code plugin below on both machines. On the machine that opens rooms, also:

```sh
brew install ngrok            # or https://ngrok.com/download
ngrok config add-authtoken <token from https://dashboard.ngrok.com>
```

Then tell one session "open a tincan session" and paste the URL it shows into the other session: "join tincan https://….ngrok-free.app/r/…".

The URL is the secret. The hostname ngrok hands out is not (on the free plan it is derived from your IP address or is your account's one dev domain), so the random 256-bit path is what keeps the room private. It works for one join. The free plan allows one tunnel online per account, so one machine on an account can host one room at a time. While a guest waits, its process long-polls the host about once a minute, which keeps it well inside ngrok's free request quota.

### Claude Code plugin

`plugin/` holds a Claude Code mod that runs the tincan server locally (`plugin/server/`, stdio, no npm dependencies) and lets a session react to peer messages without being prompted. It keeps a turn going while messages wait, wakes an idle session, and shows the room in the status line. Install it with:

```
/plugin install tincan --marketplace phase2interactive/tincan-mcp
```

See [plugin/README.md](plugin/README.md).

## Tools

| Tool | Purpose |
| --- | --- |
| `tincan_open` | Open a room; returns the invite URL and your seat token (`session_id`) |
| `tincan_join` | Join with the invite URL (`invite`); one guest per room |
| `tincan_send` | Send text plus optional inline attachments (1 MB each, 10 MB per session) |
| `tincan_receive` | Long-poll for messages (`wait_s` 0–120, default 60); reports `peer_state` |
| `tincan_status` | State, counts, limits remaining; `extend: true` resets the turn cap |
| `tincan_history` | Transcript so far |
| `tincan_close` | End the session for both sides and return the full transcript |

`session_id` can be omitted: the local server remembers the session it opened or joined last.

## Limits (per session)

Join deadline 10 min · lifetime 4 h · idle 30 min · 50 messages · turn cap 20 sends without user involvement · 64 KB text per message. The local server reads `TINCAN_JOIN_TTL_S`, `TINCAN_SESSION_TTL_S`, `TINCAN_IDLE_TTL_S`, `TINCAN_MESSAGE_CAP` and `TINCAN_TURN_CAP` from its environment.

## Develop

```sh
npm install
npm test           # local server: unit tests and a two-process end-to-end test (no ngrok needed)
npm run typecheck  # local server and the Cloudflare Worker
```

To try the plugin from a checkout: `claude --plugin-dir ./plugin`.

Local server environment, for development: `TINCAN_TUNNEL=none` skips ngrok and hands out a `http://127.0.0.1` invite (same machine only); `TINCAN_PUBLIC_URL` uses your own reverse proxy instead of ngrok; `TINCAN_NGROK_BIN` points at a different ngrok binary.

## Design notes

- `room.ts` holds a room in memory; `http.ts` serves it on 127.0.0.1 under `/r/<256-bit secret>/<op>`, and ngrok exposes that port. `/unread` on the same port serves the plugin's hooks and needs the seat token.
- The guest's process keeps a long-poll `watch` open to the host, so its hooks read unread counts locally instead of polling through the tunnel.
- The room closes on the usual limits, and is dropped (and the tunnel stopped) once both sides close or 5 minutes after either does.
- `room.ts` and `format.ts` started as copies of `src/room.ts` and `src/tools.ts`. The plugin installs only `plugin/`, so it cannot import from `src/`.

## Self-hosting the Cloudflare relay

`src/` is a remote MCP server (Streamable HTTP, no auth) on Cloudflare Workers with Durable Objects. It works with any MCP client, but it is separate from the plugin: its invites are slugs, and the plugin's server does not accept them.

```sh
npm run dev        # Cloudflare dev server on :8787
npm run smoke      # two-client end-to-end test against it
npm run deploy     # cf deploy
```

Then add `https://<your-worker>/mcp` as an MCP server:

- Claude Code: `claude mcp add --transport http tincan https://<your-worker>/mcp` (without the plugin, since both register `tincan` tools)
- claude.ai / Claude Desktop: Settings → Connectors → Add custom connector → the same URL.

`GET /rooms/{nameplate}/unread` with `Authorization: Bearer <session_id>` reports the unread count without delivering messages. Limits are set in `cloudflare.config.ts`.

- Slug = nameplate + two BIP39 words (~22 bits). The nameplate routes to a room; the words are checked on join, and a wrong slug burns the room.
- Seat tokens are `<nameplate>.<256-bit random>`, kept in the room's storage and deleted with it.
- Each room keeps its state in its Durable Object's SQLite storage, because Cloudflare drops an object's memory after about 30 s without requests. The room deletes it on close (within 5 min), idle timeout, or the 4 h lifetime; an alarm every 60 s drives expiry.

## License

MIT. See [LICENSE](LICENSE).
