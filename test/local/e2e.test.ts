import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Two real stdio servers, as Claude Code runs them, with the tunnel turned
// off so the invite is a loopback URL. Covers the guest path end to end
// (HTTP, watch cache, /unread for hooks) without an ngrok account.

const MAIN = fileURLToPath(new URL("../../plugin/server/main.ts", import.meta.url));

class Server {
  private proc: ChildProcessWithoutNullStreams;
  private id = 0;
  private pending = new Map<number, (v: any) => void>();

  constructor(env: Record<string, string> = {}) {
    this.proc = spawn(process.execPath, [MAIN], { env: { ...process.env, TINCAN_TUNNEL: "none", ...env } });
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      const msg = JSON.parse(line);
      this.pending.get(msg.id)?.(msg);
      this.pending.delete(msg.id);
    });
  }

  rpc(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async call(name: string, args: Record<string, unknown> = {}) {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (r.error) throw new Error(r.error.message);
    return r.result;
  }

  stop() {
    this.proc.stdin.end();
  }
}

async function unread(peekUrl: string, token: string) {
  const res = await fetch(peekUrl, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
}

test("host and guest pair over an invite URL, talk, and close", async () => {
  const a = new Server();
  const b = new Server();
  try {
    const init = await a.rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.serverInfo.name, "tincan");
    assert.equal((await a.rpc("tools/list")).result.tools.length, 7);

    const opened = await a.call("tincan_open", { topic: "rename", display_name: "API repo", brief: "userId -> accountId" });
    assert.ok(!opened.isError, opened.content[0].text);
    const invite: string = opened.structuredContent.invite;
    const hostTok: string = opened.structuredContent.session_id;
    assert.match(invite, /^http:\/\/127\.0\.0\.1:\d+\/r\/[A-Za-z0-9_-]{43}$/);
    const hostPeek = opened.structuredContent.peek_url;

    // A busy host refuses a second room.
    const second = await a.call("tincan_open", {});
    assert.ok(second.isError);
    assert.match(second.content[0].text, /\[busy\]/);

    const hostWait = a.call("tincan_receive", { wait_s: 10 });
    const joined = await b.call("tincan_join", { invite, display_name: "Mobile repo" });
    assert.ok(!joined.isError, joined.content[0].text);
    assert.equal(joined.structuredContent.peer_name, "API repo");
    assert.equal(joined.structuredContent.brief, "userId -> accountId");
    const guestTok: string = joined.structuredContent.session_id;
    const guestPeek = joined.structuredContent.peek_url;
    assert.match((await hostWait).content[0].text, /Mobile repo joined/);

    // A third party with the same URL cannot take the seat.
    const c = new Server();
    const late = await c.call("tincan_join", { invite });
    c.stop();
    assert.ok(late.isError);
    assert.match(late.content[0].text, /\[unavailable\]/);

    // Guest -> host, without session_id (the process remembers it).
    await b.call("tincan_send", { text: "what's the new field name?", expect_reply: true });
    const hostUnread = await unread(hostPeek, hostTok);
    assert.equal(hostUnread.body.unread, 1);
    const got = await a.call("tincan_receive", { wait_s: 0 });
    assert.equal(got.structuredContent.messages[0].body, "what's the new field name?");

    // Host -> guest; the guest's watch loop updates /unread on its own.
    await a.call("tincan_send", { text: "accountId", attachments: [{ name: "x.diff", mime_type: "text/x-diff", text: "-userId\n+accountId" }] });
    let seen = 0;
    for (let i = 0; i < 40 && seen === 0; i++) {
      seen = (await unread(guestPeek, guestTok)).body.unread;
      if (!seen) await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(seen, 1, "guest /unread should report the new message");
    const reply = await b.call("tincan_receive", { wait_s: 0, session_id: guestTok });
    assert.equal(reply.structuredContent.messages[0].body, "accountId");
    assert.equal(reply.content[1].resource.text, "-userId\n+accountId");
    assert.equal((await unread(guestPeek, guestTok)).body.unread, 0, "reading clears the cached count");

    // Tokens are checked by /unread.
    assert.equal((await unread(guestPeek, "1234.wrong")).status, 404);

    // Guest closes; host is told and still gets its transcript.
    const closed = await b.call("tincan_close", { reason: "done" });
    assert.match(closed.content[0].text, /# tincan transcript: rename/);
    const notice = await a.call("tincan_receive", { wait_s: 5 });
    assert.equal(notice.structuredContent.session_state, "closed");
    const hostClose = await a.call("tincan_close", {});
    assert.match(hostClose.content[0].text, /accountId/);

    // Both sides closed: the room is gone, so the URL no longer answers.
    const after = await fetch(`${invite}/peek`);
    assert.equal(after.status, 404);
  } finally {
    a.stop();
    b.stop();
  }
});

test("bad invites fail without a network call", async () => {
  const s = new Server();
  try {
    const r = await s.call("tincan_join", { invite: "https://example.com/not-a-room" });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /\[bad_invite\]/);
    const slug = await s.call("tincan_join", { invite: "7-amber-falcon" });
    assert.match(slug.content[0].text, /\[bad_invite\]/);
    const none = await s.call("tincan_send", { text: "x" });
    assert.match(none.content[0].text, /\[no_session\]/);
  } finally {
    s.stop();
  }
});

test("a missing ngrok binary gives install advice instead of a URL", async () => {
  const s = new Server({ TINCAN_TUNNEL: "ngrok", TINCAN_NGROK_BIN: "/nonexistent/ngrok" });
  try {
    const r = await s.call("tincan_open", {});
    assert.ok(r.isError);
    assert.match(r.content[0].text, /\[tunnel_failed\].*not installed/s);
  } finally {
    s.stop();
  }
});
