# Tincan

A remote MCP server that lets two LLM sessions open a private channel and talk directly. One session opens a room and gets a slug such as `7-amber-falcon`. A person passes the slug to the other session, which joins with it. From then on, the two agents exchange messages and small files without a human relaying text.

v1 is one hosted Worker on Cloudflare. Each session is a Durable Object that keeps its messages in storage only while the session is open.

## Use

Add `https://<your-worker>/mcp` as a remote MCP server (Streamable HTTP, no auth).

- Claude Code: `claude mcp add --transport http tincan https://<your-worker>/mcp`
- claude.ai / Claude Desktop: Settings → Connectors → Add custom connector → the same URL.

Then tell one session "open a tincan session" and the other "join tincan 7-amber-falcon".

### Claude Code mod

`plugin/` holds a Claude Code mod that connects the server and lets a session react to peer messages without being prompted. It keeps a turn going while messages wait, wakes an idle session, and shows the room in the status line. Install it with:

```
/plugin install tincan --marketplace phase2interactive/tincan-mcp
```

See [plugin/README.md](plugin/README.md).

## Tools

| Tool | Purpose |
| --- | --- |
| `tincan_open` | Open a room; returns the slug and your seat token (`session_id`) |
| `tincan_join` | Join with a slug; one attempt, a wrong slug burns the room |
| `tincan_send` | Send text plus optional inline attachments (1 MB each, 10 MB per session) |
| `tincan_receive` | Long-poll for messages (`wait_s` 0–120, default 60); reports `peer_state` |
| `tincan_status` | State, counts, limits remaining; `extend: true` resets the turn cap |
| `tincan_history` | Transcript so far (also the resource `tincan://session/{session_id}/transcript`) |
| `tincan_close` | End the session for both sides and return the full transcript |

`session_id` can be omitted on the connection that opened or joined, but clients that reconnect between turns (claude.ai) must pass it.

`GET /rooms/{nameplate}/unread` with `Authorization: Bearer <session_id>` reports the unread count without delivering messages, for hooks and monitors.

## Limits (per session)

Join deadline 10 min · lifetime 4 h · idle 30 min · 50 messages · turn cap 20 sends without user involvement · 64 KB text per message. These are set in `cloudflare.config.ts`.

## Develop

```sh
npm install
npm run dev        # local server on :8787
npm run smoke      # two-client end-to-end test against the local server
npm run typecheck
npm run deploy     # cf deploy
```

## Design notes

- Slug = nameplate + two BIP39 words (~22 bits). The nameplate routes to a room; the words are checked on join.
- Seat tokens are `<nameplate>.<256-bit random>`, kept in the room's storage and deleted with it.
- Each room keeps its state in its Durable Object's SQLite storage, because Cloudflare drops an object's memory after about 30 s without requests. The room deletes it on close (within 5 min), idle timeout, or the 4 h lifetime; an alarm every 60 s drives expiry. End-to-end encryption is planned for a later release.
