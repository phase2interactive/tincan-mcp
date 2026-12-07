// End-to-end smoke test: two MCP clients pair, talk, and close.
// Usage: node test/smoke.mjs [base_url]   (default http://127.0.0.1:8787)
import assert from "node:assert/strict";

const BASE = process.argv[2] ?? "http://127.0.0.1:8787";

class Client {
  constructor(name) {
    this.name = name;
    this.id = 0;
  }
  async rpc(method, params) {
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    if (this.sid) headers["Mcp-Session-Id"] = this.sid;
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
    });
    const sid = res.headers.get("Mcp-Session-Id");
    if (sid) this.sid = sid;
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }
  async init() {
    const r = await this.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: this.name, version: "0" },
    });
    await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": this.sid },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    return r;
  }
  call(name, args = {}) {
    return this.rpc("tools/call", { name, arguments: args });
  }
}

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

const a = new Client("A");
const b = new Client("B");
const init = await a.init();
await b.init();
assert.equal(init.serverInfo.name, "tincan");
const tools = await a.rpc("tools/list", {});
assert.equal(tools.tools.length, 7);
log("initialized; tools:", tools.tools.map((t) => t.name).join(", "));

// Open
const opened = await a.call("tincan_open", { topic: "contract change", brief: "We need to rename userId to accountId.", display_name: "API repo" });
const { slug, session_id: hostTok } = opened.structuredContent;
log("opened", slug);
assert.match(slug, /^\d+-[a-z]+-[a-z]+$/);

// Host sends before guest joins; it should be queued.
await a.call("tincan_send", { text: "hello before you joined" });

// Host waits in receive; guest joins meanwhile.
const hostWait = a.call("tincan_receive", { wait_s: 10 });
await new Promise((r) => setTimeout(r, 300));
const joined = await b.call("tincan_join", { slug, display_name: "Mobile repo" });
assert.ok(!joined.isError, joined.content[0].text);
assert.equal(joined.structuredContent.peer_name, "API repo");
assert.equal(joined.structuredContent.brief, "We need to rename userId to accountId.");
log("joined");
const notice = await hostWait;
assert.match(notice.content[0].text, /Mobile repo joined/);
log("host saw join notice");

// Guest receives the queued message without passing session_id (Mcp-Session-Id binding).
const r1 = await b.call("tincan_receive", { wait_s: 0 });
assert.equal(r1.structuredContent.messages.length, 1);
assert.equal(r1.structuredContent.messages[0].body, "hello before you joined");
assert.match(r1.content[0].text, /ANOTHER AI AGENT/);
log("guest got queued message");

// Peek endpoint
const peek0 = await (await fetch(`${BASE}/rooms/${slug.split("-")[0]}/unread`, { headers: { Authorization: `Bearer ${hostTok}` } })).json();
assert.equal(peek0.unread, 0);
assert.equal(peek0.peer_name, "Mobile repo");

// Ask and long-poll for the answer
const guestWait = b.call("tincan_receive", { wait_s: 10 });
await new Promise((r) => setTimeout(r, 200));
const st = await a.call("tincan_status", {});
assert.equal(st.structuredContent.peer.state, "waiting");
log("host sees guest waiting");
const sent = await a.call("tincan_send", {
  session_id: hostTok,
  text: "Does mobile read userId anywhere?",
  expect_reply: true,
  attachments: [{ name: "../../etc/schema.json", mime_type: "application/json", text: '{"accountId":"string"}' }],
});
const got = await guestWait;
const m = got.structuredContent.messages[0];
assert.equal(m.body, "Does mobile read userId anywhere?");
assert.equal(m.expect_reply, true);
assert.equal(m.attachments[0].name, "schema.json");
assert.equal(got.content[1].type, "resource");
log("guest got question with attachment", m.attachments[0].name);

const peek1 = await (await fetch(`${BASE}/rooms/${slug.split("-")[0]}/unread`, { headers: { Authorization: `Bearer ${hostTok}` } })).json();
assert.equal(peek1.unread, 0);
await b.call("tincan_send", { text: "Yes, in 3 places.", in_reply_to: sent.structuredContent.message_id });
const peek2 = await (await fetch(`${BASE}/rooms/${slug.split("-")[0]}/unread`, { headers: { Authorization: `Bearer ${hostTok}` } })).json();
assert.equal(peek2.unread, 1);
log("peek reports 1 unread");
const ans = await a.call("tincan_receive", { wait_s: 5 });
assert.equal(ans.structuredContent.messages[0].body, "Yes, in 3 places.");
// Redelivery via since_seq
const again = await a.call("tincan_receive", { wait_s: 0, since_seq: 0 });
assert.ok(again.structuredContent.messages.length >= 1, "since_seq redelivers unacked");
log("answer received; since_seq redelivery works");

// Wrong-code burn on a fresh room
const o2 = await a.call("tincan_open", {});
const [np] = o2.structuredContent.slug.split("-");
const c = new Client("C");
await c.init();
const burned = await c.call("tincan_join", { slug: `${np}-wrong-words` });
assert.ok(burned.isError);
assert.match(burned.content[0].text, /wrong_code/);
const retry = await c.call("tincan_join", { slug: o2.structuredContent.slug });
assert.ok(retry.isError);
log("wrong code burns the room");

// Host has sent 2 messages, so 18 turns remain.
const st2 = await a.call("tincan_status", { session_id: hostTok });
assert.equal(st2.structuredContent.limits_remaining.turns, 18);

// History + close
const hist = await b.call("tincan_history", {});
assert.match(hist.content[0].text, /Does mobile read userId/);
const closed = await a.call("tincan_close", { session_id: hostTok, reason: "done" });
assert.match(closed.content[0].text, /Session closed/);
const after = await b.call("tincan_receive", { wait_s: 5 });
assert.equal(after.structuredContent.session_state, "closed");
assert.match(after.content[0].text, /closed the session: done/);
const sendAfter = await b.call("tincan_send", { text: "still there?" });
assert.ok(sendAfter.isError);
log("close notifies peer and blocks sends");

// Resource read
const res = await b.rpc("resources/read", { uri: `tincan://session/${joined.structuredContent.session_id}/transcript` });
assert.match(res.contents[0].text, /tincan transcript: contract change/);

log("ALL PASSED");
