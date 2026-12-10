import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LIMITS, Room } from "../../plugin/server/room.ts";
import { parseRoomUrl } from "../../plugin/server/remote.ts";
import { configFromEnv } from "../../plugin/server/sessions.ts";
import { explainNgrokError } from "../../plugin/server/ngrok.ts";

function pair(limits = DEFAULT_LIMITS, now: () => number = Date.now) {
  const room = new Room({ topic: "t", brief: "b", display_name: "Host" }, limits, now);
  const j = room.join("Guest");
  assert.ok(j.ok);
  return { room, host: room.hostToken, guest: j.token };
}

test("messages flow both ways and are acked on the next receive", async () => {
  const { room, host, guest } = pair();
  const s = room.send(guest, { text: "hi host" });
  assert.ok(s.ok);
  // Host first sees the join notice and the message.
  const r = await room.receive(host, 0);
  assert.ok(r.ok);
  assert.deepEqual(r.messages.map((m) => m.body), ["Guest joined the session.", "hi host"]);
  assert.equal(room.peek(host).ok && room.peek(host).unread, 0);
  const again = await room.receive(host, 0);
  assert.ok(again.ok && again.messages.length === 0);
});

test("a waiting receive wakes when the peer sends", async () => {
  const { room, host, guest } = pair();
  await room.receive(host, 0); // drain the join notice
  const pending = room.receive(host, 10);
  setTimeout(() => room.send(guest, { text: "late" }), 50);
  const t0 = Date.now();
  const r = await pending;
  assert.ok(r.ok);
  assert.equal(r.messages[0].body, "late");
  assert.ok(Date.now() - t0 < 2000, "receive should return as soon as the message lands");
});

test("watch returns early when the peer sends", async () => {
  const { room, host, guest } = pair();
  await room.receive(host, 0);
  const known = room.peek(guest);
  assert.ok(known.ok);
  const watching = room.watch(guest, known, 10);
  setTimeout(() => room.send(host, { text: "ping" }), 50);
  const w = await watching;
  assert.ok(w.ok);
  assert.equal(w.unread, 1);
});

test("watch with an up-to-date `known` times out without a change", async () => {
  const { room, guest } = pair();
  const known = room.peek(guest);
  const t0 = Date.now();
  const w = await room.watch(guest, known, 0.2);
  assert.ok(w.ok);
  assert.ok(Date.now() - t0 >= 150);
});

test("a second join is refused (one guest per room)", () => {
  const { room } = pair();
  const r = room.join("Intruder");
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "unavailable");
});

test("unknown tokens are rejected", async () => {
  const { room, host } = pair();
  const r = room.send(host + "x", { text: "nope" });
  assert.equal(!r.ok && r.code, "no_session");
});

test("turn cap stops a runaway sender until extended", () => {
  const { room, guest } = pair({ ...DEFAULT_LIMITS, turnCap: 2 });
  assert.ok(room.send(guest, { text: "1" }).ok);
  assert.ok(room.send(guest, { text: "2" }).ok);
  const third = room.send(guest, { text: "3" });
  assert.equal(!third.ok && third.code, "turn_cap");
  room.status(guest, true);
  assert.ok(room.send(guest, { text: "3" }).ok);
});

test("attachments must carry exactly one of text or data", () => {
  const { room, guest } = pair();
  const r = room.send(guest, { text: "", attachments: [{ name: "a.txt", mime_type: "text/plain" }] });
  assert.equal(!r.ok && r.code, "bad_attachment");
});

test("close notifies the peer and the room is wiped once both sides close", async () => {
  const { room, host, guest } = pair();
  let wiped = false;
  room.onWipe = () => (wiped = true);
  assert.ok(room.close(host, "done").ok);
  const r = await room.receive(guest, 0);
  assert.ok(r.ok);
  assert.equal(r.session_state, "closed");
  assert.match(r.messages.at(-1)!.body, /closed the session: done/);
  room.tick();
  assert.equal(wiped, false, "kept for the guest's grace period");
  assert.ok(room.close(guest).ok);
  room.tick();
  assert.equal(wiped, true);
});

test("an unjoined room closes at its join deadline", () => {
  let t = 1_000_000;
  const room = new Room({ join_ttl_s: 30 }, DEFAULT_LIMITS, () => t);
  t += 31_000;
  room.tick();
  assert.equal(room.state, "closed");
  assert.equal(room.join("late").ok, false);
});

test("parseRoomUrl accepts https and loopback http with a secret path", () => {
  const secret = "A".repeat(43);
  assert.ok(parseRoomUrl(`https://abc.ngrok-free.app/r/${secret}`));
  assert.ok(parseRoomUrl(`http://127.0.0.1:5000/r/${secret}/`));
  assert.equal(parseRoomUrl(`http://evil.example/r/${secret}`), undefined, "plain http off-machine");
  assert.equal(parseRoomUrl(`https://abc.ngrok-free.app/`), undefined, "no secret");
  assert.equal(parseRoomUrl("7-amber-falcon"), undefined, "relay slugs are not accepted");
});

test("configFromEnv defaults to ngrok and ignores unsubstituted placeholders", () => {
  assert.equal(configFromEnv({}).tunnel, "ngrok");
  assert.equal(configFromEnv({ TINCAN_TUNNEL: "${user_config.tunnel}" }).tunnel, "ngrok");
  assert.equal(configFromEnv({ TINCAN_TUNNEL: "None" }).tunnel, "none");
  assert.equal(configFromEnv({ TINCAN_TURN_CAP: "-3" }).limits.turnCap, DEFAULT_LIMITS.turnCap);
  assert.equal(configFromEnv({ TINCAN_TURN_CAP: "5" }).limits.turnCap, 5);
});

test("explainNgrokError maps known failures to advice", () => {
  assert.match(explainNgrokError("ERR_NGROK_4018 authentication failed"), /add-authtoken/);
  assert.match(explainNgrokError("ERR_NGROK_108 limited to 1 simultaneous"), /already has a tunnel/);
  assert.match(explainNgrokError("something odd"), /^ngrok failed: something odd/);
});
