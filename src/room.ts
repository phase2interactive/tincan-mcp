import { DurableObject } from "cloudflare:workers";
import type { Attachment, Env, Envelope, PeerState, Result, Role, SessionState } from "./types";

// A Room is one tincan session: two seats, their inboxes, and the running
// transcript. Cloudflare drops an object's memory after ~30 s of quiet, so
// the room lives in the object's SQLite storage: one `meta` row and one
// `msgs` row per delivery. Everything is deleted when the room closes,
// expires, or idles out; an alarm drives that expiry. Only the long-poll
// waiters live in memory, and a waiting receive keeps the instance alive.

const ALARM_MS = 60_000;
const CLOSED_GRACE_MS = 5 * 60_000;
const GONE_AFTER_MS = 15 * 60_000;
const TEXT_CAP = 64 * 1024;
const ATTACHMENT_CAP = 1024 * 1024;
const SESSION_ATTACHMENT_CAP = 10 * 1024 * 1024;
const BYTES_PER_MIN_CAP = 5 * 1024 * 1024;
const MAX_WAIT_S = 120;

interface Seat {
  role: Role;
  token: string;
  name: string;
  /** Inbox messages with seq <= acked are settled. */
  acked: number;
  /** Highest seq handed to the model. */
  delivered: number;
  sent: number;
  turns: number;
  lastSeen: number;
  closed: boolean;
  bytesWindowStart: number;
  bytesInWindow: number;
}

interface Meta {
  nameplate: string;
  words: string;
  state: SessionState;
  topic?: string;
  brief?: string;
  openedAt: number;
  joinDeadline: number;
  lastActivity: number;
  closedAt: number;
  closeReason: string;
  attachmentBytes: number;
  /** Next inbox seq per recipient; the guest's inbox fills before it joins. */
  nextSeq: Record<Role, number>;
  seats: Partial<Record<Role, Seat>>;
}

interface Limits {
  joinTtlMs: number;
  sessionTtlMs: number;
  idleTtlMs: number;
  messageCap: number;
  turnCap: number;
}

export interface OpenParams {
  words: string;
  topic?: string;
  brief?: string;
  display_name?: string;
  join_ttl_s?: number;
}

function err(code: string, error: string): { ok: false; code: string; error: string } {
  return { ok: false, code, error };
}

function randomToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let b64 = btoa(String.fromCharCode(...bytes));
  b64 = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${prefix}.${b64}`;
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Cleans a display name: drops control, bidi and zero-width characters,
 * collapses whitespace, and caps it at 64 characters. Peers see it in
 * transcripts and status lines, so it must not carry layout tricks.
 */
function cleanDisplayName(name: string | undefined, fallback: string): string {
  const clean = (name ?? "")
    .replace(/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64)
    .trim();
  return clean || fallback;
}

function sanitizeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\x00-\x1f\x7f]/g, "").replace(/^\.+/, "").trim().slice(0, 255);
  return clean || "attachment";
}

function attachmentBytes(a: Attachment): number {
  if (a.data !== undefined) return Math.floor((a.data.replace(/=+$/, "").length * 3) / 4);
  return new TextEncoder().encode(a.text ?? "").length;
}

function otherRole(role: Role): Role {
  return role === "host" ? "guest" : "host";
}

export class Room extends DurableObject<Env> {
  private sql: SqlStorage;
  private m?: Meta;
  private waiters = new Set<() => void>();
  private receiving: Record<Role, number> = { host: 0, guest: 0 };
  private limits: Limits;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS msgs (
         idx INTEGER PRIMARY KEY AUTOINCREMENT,
         recipient TEXT NOT NULL,
         seq INTEGER NOT NULL,
         in_transcript INTEGER NOT NULL,
         env TEXT NOT NULL
       )`,
    );
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = 'room'`).toArray()[0];
    this.m = row ? (JSON.parse(row.v) as Meta) : undefined;
    this.limits = {
      joinTtlMs: Number(env.JOIN_TTL_S ?? 600) * 1000,
      sessionTtlMs: Number(env.SESSION_TTL_S ?? 14400) * 1000,
      idleTtlMs: Number(env.IDLE_TTL_S ?? 1800) * 1000,
      messageCap: Number(env.MESSAGE_CAP ?? 50),
      turnCap: Number(env.TURN_CAP ?? 20),
    };
  }

  // ---- lifecycle -------------------------------------------------------

  /** Claim this nameplate for a new session. Fails if it is in use. */
  async open(nameplate: string, p: OpenParams): Promise<Result<{ token: string; expires_at: string }>> {
    this.expireIfDue();
    if (this.m) return err("busy", "nameplate in use");
    this.sql.exec(`DELETE FROM msgs`);
    const now = Date.now();
    const joinTtl = p.join_ttl_s ? Math.min(Math.max(p.join_ttl_s, 30), 3600) * 1000 : this.limits.joinTtlMs;
    this.m = {
      nameplate,
      words: p.words,
      state: "waiting_for_guest",
      topic: p.topic,
      brief: p.brief,
      openedAt: now,
      joinDeadline: now + joinTtl,
      lastActivity: now,
      closedAt: 0,
      closeReason: "",
      attachmentBytes: 0,
      nextSeq: { host: 1, guest: 1 },
      seats: {},
    };
    const host = this.newSeat("host", p.display_name);
    this.m.seats.host = host;
    this.save();
    await this.ctx.storage.setAlarm(now + ALARM_MS);
    return { ok: true, token: host.token, expires_at: new Date(this.m.joinDeadline).toISOString() };
  }

  async join(
    words: string,
    displayName?: string,
  ): Promise<Result<{ token: string; peer_name: string; topic?: string; brief?: string }>> {
    this.expireIfDue();
    const m = this.m;
    if (!m) return err("not_found", "No open tincan session matches that code.");
    if (m.state !== "waiting_for_guest") {
      return err("unavailable", "That tincan session is not accepting joins (already joined or closed).");
    }
    if (!sameString(words, m.words)) {
      this.close_("burned", "Someone tried to join with a wrong code. The room is burned; open a new session.");
      return err("wrong_code", "Wrong code. The session has been burned; ask for a new code.");
    }
    const guest = this.newSeat("guest", displayName);
    m.seats.guest = guest;
    m.state = "active";
    this.touch(guest);
    const host = m.seats.host!;
    // Anything the host sent before the guest arrived is already in the guest's inbox.
    this.pushControl(["host"], `${guest.name} joined the session.`);
    return { ok: true, token: guest.token, peer_name: host.name, topic: m.topic, brief: m.brief };
  }

  // ---- messaging -------------------------------------------------------

  async send(
    token: string,
    msg: { text: string; attachments?: Attachment[]; in_reply_to?: string; expect_reply?: boolean },
  ): Promise<Result<{ message_id: string; seq: number; limits_remaining: Record<string, number> }>> {
    const seat = this.auth(token);
    if (!seat || !this.m) return this.authError();
    const m = this.m;
    if (m.state === "closed") return err("closed", `Session is closed (${m.closeReason}).`);
    const text = msg.text ?? "";
    const textBytes = new TextEncoder().encode(text).length;
    if (textBytes > TEXT_CAP) return err("too_large", "Text is over the 64 KB limit.");
    const attachments = (msg.attachments ?? []).map((a) => ({ ...a, name: sanitizeName(a.name) }));
    let attBytes = 0;
    for (const a of attachments) {
      if ((a.text === undefined) === (a.data === undefined)) {
        return err("bad_attachment", `Attachment ${a.name} needs exactly one of text or data (base64).`);
      }
      const n = attachmentBytes(a);
      if (n > ATTACHMENT_CAP) return err("too_large", `Attachment ${a.name} is over the 1 MB limit.`);
      attBytes += n;
    }
    if (m.attachmentBytes + attBytes > SESSION_ATTACHMENT_CAP) {
      return err("too_large", "Attachments would exceed the 10 MB per-session limit.");
    }
    const bytes = textBytes + attBytes;
    const now = Date.now();
    if (now - seat.bytesWindowStart > 60_000) {
      seat.bytesWindowStart = now;
      seat.bytesInWindow = 0;
    }
    if (seat.bytesInWindow + bytes > BYTES_PER_MIN_CAP) return err("rate_limited", "Too many bytes this minute; slow down.");
    if (this.totalSent() >= this.limits.messageCap) {
      return err(
        "message_cap",
        `This session reached its ${this.limits.messageCap}-message cap. Stop and tell your user; they can open a new session.`,
      );
    }
    if (seat.turns >= this.limits.turnCap) {
      return err(
        "turn_cap",
        `You have sent ${seat.turns} messages without your user stepping in (turn cap ${this.limits.turnCap}). Stop and ask your user whether to continue. If they agree, call tincan_status with extend: true.`,
      );
    }

    seat.bytesInWindow += bytes;
    m.attachmentBytes += attBytes;
    seat.sent++;
    seat.turns++;
    this.touch(seat);
    const env = this.push([otherRole(seat.role)], {
      id: crypto.randomUUID(),
      seq: 0,
      from: { role: seat.role, name: seat.name },
      kind: attachments.length && !text ? "file" : "text",
      body: text,
      attachments: attachments.length ? attachments : undefined,
      in_reply_to: msg.in_reply_to,
      expect_reply: msg.expect_reply,
      sent_at: new Date(now).toISOString(),
    });
    return {
      ok: true,
      message_id: env.id,
      seq: env.seq,
      limits_remaining: {
        messages: this.limits.messageCap - this.totalSent(),
        turns: this.limits.turnCap - seat.turns,
      },
    };
  }

  async receive(
    token: string,
    waitS = 60,
    sinceSeq?: number,
  ): Promise<Result<{ messages: Envelope[]; session_state: SessionState; peer_state: PeerState; peer_name?: string }>> {
    const seat = this.auth(token);
    if (!seat || !this.m) return this.authError();
    this.touch(seat);
    seat.acked = sinceSeq !== undefined ? Math.max(seat.acked, Math.min(sinceSeq, seat.delivered)) : seat.delivered;
    this.save();

    const wait = Math.min(Math.max(waitS, 0), MAX_WAIT_S) * 1000;
    if (this.countAfter(seat.role, seat.acked) === 0 && this.m.state !== "closed" && wait > 0) {
      this.receiving[seat.role]++;
      try {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.waiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, wait);
          this.waiters.add(done);
        });
      } finally {
        this.receiving[seat.role]--;
      }
    }
    // The room may have expired or been wiped while this call waited.
    const now = this.auth(token);
    if (!now || !this.m) return this.authError();
    this.touch(now);
    const messages = this.inbox(now.role, now.acked);
    if (messages.length) now.delivered = Math.max(now.delivered, messages[messages.length - 1].seq);
    this.save();
    return {
      ok: true,
      messages,
      session_state: this.m.state,
      peer_state: this.peerState(now),
      peer_name: this.m.seats[otherRole(now.role)]?.name,
    };
  }

  /** Unread count for hooks and monitors. Never acks or delivers. */
  async peek(
    token: string,
  ): Promise<Result<{ unread: number; session_state: SessionState; peer_state: PeerState; peer_name?: string }>> {
    const seat = this.auth(token);
    if (!seat || !this.m) return this.authError();
    return {
      ok: true,
      unread: this.countAfter(seat.role, seat.delivered),
      session_state: this.m.state,
      peer_state: this.peerState(seat),
      // Absent until the guest joins; kept after the peer leaves.
      peer_name: this.m.seats[otherRole(seat.role)]?.name,
    };
  }

  async status(token: string, extend = false): Promise<Result<Record<string, unknown>>> {
    const seat = this.auth(token);
    if (!seat || !this.m) return this.authError();
    const m = this.m;
    if (extend) {
      seat.turns = 0;
      this.touch(seat);
      this.save();
    }
    const peer = m.seats[otherRole(seat.role)];
    const now = Date.now();
    return {
      ok: true,
      state: m.state,
      role: seat.role,
      slug_nameplate: m.nameplate,
      topic: m.topic,
      peer: peer ? { name: peer.name, state: this.peerState(seat) } : { state: "not_joined" },
      counts: { sent: seat.sent, received: peer?.sent ?? 0, total: this.totalSent() },
      limits_remaining: {
        messages: Math.max(0, this.limits.messageCap - this.totalSent()),
        turns: Math.max(0, this.limits.turnCap - seat.turns),
        session_s: Math.max(0, Math.round((m.openedAt + this.limits.sessionTtlMs - now) / 1000)),
        idle_s: Math.max(0, Math.round((m.lastActivity + this.limits.idleTtlMs - now) / 1000)),
        ...(m.state === "waiting_for_guest" ? { join_s: Math.max(0, Math.round((m.joinDeadline - now) / 1000)) } : {}),
      },
      extended: extend,
    };
  }

  async history(token: string): Promise<Result<{ transcript: Envelope[]; meta: Record<string, unknown> }>> {
    const seat = this.auth(token);
    if (!seat || !this.m) return this.authError();
    return { ok: true, transcript: this.transcript(), meta: this.metaView() };
  }

  async close(token: string, reason?: string): Promise<Result<{ transcript: Envelope[]; meta: Record<string, unknown> }>> {
    const seat = this.auth(token);
    if (!seat || !this.m) return this.authError();
    if (this.m.state !== "closed") {
      this.close_(
        `closed by ${seat.name}`,
        reason ? `${seat.name} closed the session: ${reason}` : `${seat.name} closed the session.`,
        seat.role,
      );
    }
    seat.closed = true;
    this.save();
    return { ok: true, transcript: this.transcript(), meta: this.metaView() };
  }

  async alarm(): Promise<void> {
    this.expireIfDue();
    if (!this.m) return;
    await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }

  // ---- storage ---------------------------------------------------------

  private save() {
    if (this.m) this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('room', ?)`, JSON.stringify(this.m));
  }

  /** Stores one envelope per recipient; the transcript keeps the first copy. */
  private push(recipients: Role[], env: Envelope): Envelope {
    const m = this.m!;
    let first = env;
    recipients.forEach((r, i) => {
      const e = { ...env, seq: m.nextSeq[r]++ };
      if (i === 0) first = e;
      this.sql.exec(
        `INSERT INTO msgs (recipient, seq, in_transcript, env) VALUES (?, ?, ?, ?)`,
        r,
        e.seq,
        i === 0 ? 1 : 0,
        JSON.stringify(e),
      );
    });
    this.save();
    this.wake();
    return first;
  }

  private pushControl(recipients: Role[], body: string) {
    if (recipients.length === 0) return;
    this.push(recipients, {
      id: crypto.randomUUID(),
      seq: 0,
      from: { role: "system", name: "tincan" },
      kind: "control",
      body,
      sent_at: new Date().toISOString(),
    });
  }

  private inbox(role: Role, after: number): Envelope[] {
    return this.sql
      .exec<{ env: string }>(`SELECT env FROM msgs WHERE recipient = ? AND seq > ? ORDER BY seq`, role, after)
      .toArray()
      .map((r) => JSON.parse(r.env) as Envelope);
  }

  private countAfter(role: Role, after: number): number {
    return this.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM msgs WHERE recipient = ? AND seq > ?`, role, after)
      .one().n;
  }

  private transcript(): Envelope[] {
    return this.sql
      .exec<{ env: string }>(`SELECT env FROM msgs WHERE in_transcript = 1 ORDER BY idx`)
      .toArray()
      .map((r) => JSON.parse(r.env) as Envelope);
  }

  private wipe() {
    this.m = undefined;
    this.sql.exec(`DELETE FROM msgs`);
    this.sql.exec(`DELETE FROM meta`);
    void this.ctx.storage.deleteAlarm();
    this.wake();
  }

  // ---- internals -------------------------------------------------------

  private newSeat(role: Role, name: string | undefined): Seat {
    const now = Date.now();
    return {
      role,
      token: randomToken(this.m!.nameplate),
      name: cleanDisplayName(name, role),
      acked: 0,
      delivered: 0,
      sent: 0,
      turns: 0,
      lastSeen: now,
      closed: false,
      bytesWindowStart: now,
      bytesInWindow: 0,
    };
  }

  private auth(token: string): Seat | undefined {
    if (typeof token !== "string" || !this.m) return undefined;
    for (const s of Object.values(this.m.seats)) if (s && sameString(s.token, token)) return s;
    return undefined;
  }

  private authError() {
    return err("no_session", "Unknown or expired session_id. The session may have ended or timed out.");
  }

  private peerState(seat: Seat): PeerState {
    const m = this.m!;
    const peer = m.seats[otherRole(seat.role)];
    if (!peer) return m.state === "closed" ? "gone" : "not_joined";
    if (peer.closed || m.state === "closed" || Date.now() - peer.lastSeen > GONE_AFTER_MS) return "gone";
    return this.receiving[peer.role] > 0 ? "waiting" : "working";
  }

  private totalSent(): number {
    return (this.m?.seats.host?.sent ?? 0) + (this.m?.seats.guest?.sent ?? 0);
  }

  private touch(seat: Seat) {
    const now = Date.now();
    seat.lastSeen = now;
    this.m!.lastActivity = now;
  }

  private wake() {
    for (const w of [...this.waiters]) w();
  }

  private close_(reason: string, notice: string, by?: Role) {
    const m = this.m;
    if (!m || m.state === "closed") return;
    m.state = "closed";
    m.closeReason = reason;
    m.closedAt = Date.now();
    const recipients = (Object.keys(m.seats) as Role[]).filter((r) => r !== by);
    this.pushControl(recipients, notice);
    this.save();
    this.wake();
  }

  private expireIfDue() {
    const m = this.m;
    if (!m) return;
    const now = Date.now();
    const live = m.state === "active" || m.state === "waiting_for_guest";
    if (m.state === "waiting_for_guest" && now > m.joinDeadline) {
      this.close_("join_expired", "Nobody joined before the join deadline. The session is closed.");
    } else if (live && now - m.lastActivity > this.limits.idleTtlMs) {
      this.close_("idle", "The session was idle too long and has closed.");
    } else if (live && now - m.openedAt > this.limits.sessionTtlMs) {
      this.close_("ttl", "The session reached its maximum lifetime and has closed.");
    }
    if (m.state !== "closed") return;
    const settled = (Object.values(m.seats) as Seat[]).every((s) => s.closed || this.countAfter(s.role, s.delivered) === 0);
    if (now - m.closedAt > CLOSED_GRACE_MS || (settled && this.waiters.size === 0 && now - m.closedAt > 60_000)) {
      this.wipe();
    }
  }

  private metaView() {
    const m = this.m!;
    return {
      nameplate: m.nameplate,
      topic: m.topic,
      state: m.state,
      close_reason: m.closeReason || undefined,
      opened_at: new Date(m.openedAt).toISOString(),
      host: m.seats.host?.name,
      guest: m.seats.guest?.name,
    };
  }
}
