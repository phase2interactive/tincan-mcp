import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Attachment, Envelope, PeerState, Result, Role, SessionState } from "./types.ts";

// An in-memory tincan room, hosted by the opener's own process. It ports the
// Cloudflare Room (src/room.ts) without storage or alarms: the process stays
// up for the whole session, so plain fields and one interval timer suffice.

const CLOSED_GRACE_MS = 5 * 60_000;
const GONE_AFTER_MS = 15 * 60_000;
const TEXT_CAP = 64 * 1024;
const ATTACHMENT_CAP = 1024 * 1024;
const SESSION_ATTACHMENT_CAP = 10 * 1024 * 1024;
const BYTES_PER_MIN_CAP = 5 * 1024 * 1024;
const MAX_WAIT_S = 120;

export interface Limits {
  joinTtlMs: number;
  sessionTtlMs: number;
  idleTtlMs: number;
  messageCap: number;
  turnCap: number;
}

export const DEFAULT_LIMITS: Limits = {
  joinTtlMs: 600_000,
  sessionTtlMs: 4 * 3_600_000,
  idleTtlMs: 1_800_000,
  messageCap: 50,
  turnCap: 20,
};

export interface OpenParams {
  topic?: string;
  brief?: string;
  display_name?: string;
  join_ttl_s?: number;
}

interface Seat {
  role: Role;
  token: string;
  name: string;
  acked: number;
  delivered: number;
  sent: number;
  turns: number;
  lastSeen: number;
  closed: boolean;
  bytesWindowStart: number;
  bytesInWindow: number;
}

type PeekResult = Result<{ unread: number; session_state: SessionState; peer_state: PeerState; peer_name?: string }>;

function err(code: string, error: string): { ok: false; code: string; error: string } {
  return { ok: false, code, error };
}

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Drops control, bidi and zero-width characters and caps the name at 64 characters. */
export function cleanDisplayName(name: string | undefined, fallback: string): string {
  const clean = (name ?? "")
    .replace(/[\p{Cc}​-‏‪-‮⁠-⁩﻿]/gu, " ")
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
  return Buffer.byteLength(a.text ?? "");
}

/** The fields of a peek result that a watcher compares. */
export function peekKey(r: Record<string, unknown>): string {
  return JSON.stringify([r.unread, r.session_state, r.peer_state, r.peer_name ?? null]);
}

function otherRole(role: Role): Role {
  return role === "host" ? "guest" : "host";
}

export class Room {
  /** Short number shown in status lines; also the seat tokens' prefix. */
  readonly label: string;
  state: SessionState = "waiting_for_guest";
  private topic?: string;
  private brief?: string;
  private openedAt: number;
  private joinDeadline: number;
  private lastActivity: number;
  private closedAt = 0;
  private closeReason = "";
  private attachmentTotal = 0;
  private nextSeq: Record<Role, number> = { host: 1, guest: 1 };
  private seats: Partial<Record<Role, Seat>> = {};
  private inboxes: Record<Role, Envelope[]> = { host: [], guest: [] };
  private log: Envelope[] = [];
  /** Pending receive calls; woken only when an inbox or the state changes. */
  private waiters = new Set<() => void>();
  /** Pending watch calls; also woken when a seat starts waiting or reads its inbox. */
  private watchers = new Set<() => void>();
  private receiving: Record<Role, number> = { host: 0, guest: 0 };
  private wiped = false;
  private limits: Limits;
  private now: () => number;

  /** Called once when the room is wiped, so the host can drop its tunnel. */
  onWipe?: () => void;

  constructor(p: OpenParams, limits: Limits = DEFAULT_LIMITS, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
    const t = now();
    this.label = String(1000 + (randomBytes(2).readUInt16BE() % 9000));
    this.topic = p.topic;
    this.brief = p.brief;
    this.openedAt = t;
    this.lastActivity = t;
    const joinTtl = p.join_ttl_s ? Math.min(Math.max(p.join_ttl_s, 30), 3600) * 1000 : limits.joinTtlMs;
    this.joinDeadline = t + joinTtl;
    this.seats.host = this.newSeat("host", p.display_name);
  }

  get hostToken(): string {
    return this.seats.host!.token;
  }

  get expiresAt(): string {
    return new Date(this.joinDeadline).toISOString();
  }

  get isWiped(): boolean {
    return this.wiped;
  }

  // ---- lifecycle -------------------------------------------------------

  join(displayName?: string): Result<{ token: string; peer_name: string; topic?: string; brief?: string }> {
    this.tick();
    if (this.wiped) return err("not_found", "That tincan session no longer exists.");
    if (this.state !== "waiting_for_guest") {
      return err("unavailable", "That tincan session is not accepting joins (already joined or closed).");
    }
    const guest = this.newSeat("guest", displayName);
    this.seats.guest = guest;
    this.state = "active";
    this.touch(guest);
    this.pushControl(["host"], `${guest.name} joined the session.`);
    return { ok: true, token: guest.token, peer_name: this.seats.host!.name, topic: this.topic, brief: this.brief };
  }

  // ---- messaging -------------------------------------------------------

  send(
    token: string,
    msg: { text: string; attachments?: Attachment[]; in_reply_to?: string; expect_reply?: boolean },
  ): Result<{ message_id: string; seq: number; limits_remaining: Record<string, number> }> {
    const seat = this.auth(token);
    if (!seat) return this.authError();
    if (this.state === "closed") return err("closed", `Session is closed (${this.closeReason}).`);
    const text = msg.text ?? "";
    const textBytes = Buffer.byteLength(text);
    if (textBytes > TEXT_CAP) return err("too_large", "Text is over the 64 KB limit.");
    const attachments = (msg.attachments ?? []).map((a) => ({ ...a, name: sanitizeName(String(a.name ?? "")) }));
    let attBytes = 0;
    for (const a of attachments) {
      if ((a.text === undefined) === (a.data === undefined)) {
        return err("bad_attachment", `Attachment ${a.name} needs exactly one of text or data (base64).`);
      }
      const n = attachmentBytes(a);
      if (n > ATTACHMENT_CAP) return err("too_large", `Attachment ${a.name} is over the 1 MB limit.`);
      attBytes += n;
    }
    if (this.attachmentTotal + attBytes > SESSION_ATTACHMENT_CAP) {
      return err("too_large", "Attachments would exceed the 10 MB per-session limit.");
    }
    const bytes = textBytes + attBytes;
    const now = this.now();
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
    this.attachmentTotal += attBytes;
    seat.sent++;
    seat.turns++;
    this.touch(seat);
    const env = this.push([otherRole(seat.role)], {
      id: randomUUID(),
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
      limits_remaining: { messages: this.limits.messageCap - this.totalSent(), turns: this.limits.turnCap - seat.turns },
    };
  }

  async receive(
    token: string,
    waitS = 60,
    sinceSeq?: number,
  ): Promise<Result<{ messages: Envelope[]; session_state: SessionState; peer_state: PeerState; peer_name?: string }>> {
    const seat = this.auth(token);
    if (!seat) return this.authError();
    this.touch(seat);
    seat.acked = sinceSeq !== undefined ? Math.max(seat.acked, Math.min(sinceSeq, seat.delivered)) : seat.delivered;
    const wait = Math.min(Math.max(waitS, 0), MAX_WAIT_S) * 1000;
    if (this.countAfter(seat.role, seat.acked) === 0 && this.state !== "closed" && wait > 0) {
      this.receiving[seat.role]++;
      // Reason: the peer's watch reports peer_state, which just changed to "waiting".
      this.wakeWatchers();
      try {
        await this.waitForChange(this.waiters, wait);
      } finally {
        this.receiving[seat.role]--;
      }
    }
    // The room may have been wiped while this call waited.
    const again = this.auth(token);
    if (!again) return this.authError();
    this.touch(again);
    const messages = this.inboxes[again.role].filter((e) => e.seq > again.acked);
    if (messages.length) again.delivered = Math.max(again.delivered, messages[messages.length - 1].seq);
    // Reason: a watcher may be holding a stale unread count for this seat.
    this.wakeWatchers();
    return {
      ok: true,
      messages,
      session_state: this.state,
      peer_state: this.peerState(again),
      peer_name: this.seats[otherRole(again.role)]?.name,
    };
  }

  /** Unread count for hooks and monitors. Never acks or delivers. */
  peek(token: string): PeekResult {
    const seat = this.auth(token);
    if (!seat) return this.authError();
    return {
      ok: true,
      unread: this.countAfter(seat.role, seat.delivered),
      session_state: this.state,
      peer_state: this.peerState(seat),
      peer_name: this.seats[otherRole(seat.role)]?.name,
    };
  }

  /**
   * Long-poll form of peek: returns once the result differs from `known`
   * (the caller's last peek) or after waitS seconds. It lets a remote guest
   * keep its status current with about one request a minute.
   */
  async watch(token: string, known: unknown, waitS: number): Promise<PeekResult> {
    const first = this.peek(token);
    const was = known && typeof known === "object" ? peekKey(known as Record<string, unknown>) : undefined;
    if (!first.ok || was === undefined || peekKey(first) !== was) return first;
    const deadline = this.now() + Math.min(Math.max(waitS, 0), MAX_WAIT_S) * 1000;
    while (this.now() < deadline) {
      await this.waitForChange(this.watchers, deadline - this.now());
      const r = this.peek(token);
      if (!r.ok || peekKey(r) !== was) return r;
    }
    return this.peek(token);
  }

  status(token: string, extend = false): Result<Record<string, unknown>> {
    const seat = this.auth(token);
    if (!seat) return this.authError();
    if (extend) {
      seat.turns = 0;
      this.touch(seat);
    }
    const peer = this.seats[otherRole(seat.role)];
    const now = this.now();
    return {
      ok: true,
      state: this.state,
      role: seat.role,
      room: this.label,
      topic: this.topic,
      peer: peer ? { name: peer.name, state: this.peerState(seat) } : { state: "not_joined" },
      counts: { sent: seat.sent, received: peer?.sent ?? 0, total: this.totalSent() },
      limits_remaining: {
        messages: Math.max(0, this.limits.messageCap - this.totalSent()),
        turns: Math.max(0, this.limits.turnCap - seat.turns),
        session_s: Math.max(0, Math.round((this.openedAt + this.limits.sessionTtlMs - now) / 1000)),
        idle_s: Math.max(0, Math.round((this.lastActivity + this.limits.idleTtlMs - now) / 1000)),
        ...(this.state === "waiting_for_guest" ? { join_s: Math.max(0, Math.round((this.joinDeadline - now) / 1000)) } : {}),
      },
      extended: extend,
    };
  }

  history(token: string): Result<{ transcript: Envelope[]; meta: Record<string, unknown> }> {
    const seat = this.auth(token);
    if (!seat) return this.authError();
    return { ok: true, transcript: [...this.log], meta: this.metaView() };
  }

  close(token: string, reason?: string): Result<{ transcript: Envelope[]; meta: Record<string, unknown> }> {
    const seat = this.auth(token);
    if (!seat) return this.authError();
    if (this.state !== "closed") {
      this.closeRoom(
        `closed by ${seat.name}`,
        reason ? `${seat.name} closed the session: ${reason}` : `${seat.name} closed the session.`,
        seat.role,
      );
    }
    seat.closed = true;
    this.wakeWatchers();
    return { ok: true, transcript: [...this.log], meta: this.metaView() };
  }

  /** Applies the join deadline, idle and lifetime limits, then wipes a settled closed room. */
  tick(): void {
    if (this.wiped) return;
    const now = this.now();
    const live = this.state !== "closed";
    if (this.state === "waiting_for_guest" && now > this.joinDeadline) {
      this.closeRoom("join_expired", "Nobody joined before the join deadline. The session is closed.");
    } else if (live && now - this.lastActivity > this.limits.idleTtlMs) {
      this.closeRoom("idle", "The session was idle too long and has closed.");
    } else if (live && now - this.openedAt > this.limits.sessionTtlMs) {
      this.closeRoom("ttl", "The session reached its maximum lifetime and has closed.");
    }
    if (this.state !== "closed") return;
    const seats = Object.values(this.seats) as Seat[];
    const allClosed = seats.every((s) => s.closed);
    const settled = seats.every((s) => s.closed || this.countAfter(s.role, s.delivered) === 0);
    // Reason: keep the room (and tunnel) long enough for the other side to
    // read the close notice and fetch its transcript, but no longer.
    if (allClosed || now - this.closedAt > CLOSED_GRACE_MS || (settled && this.waiters.size === 0 && now - this.closedAt > 60_000)) {
      this.wipe();
    }
  }

  wipe(): void {
    if (this.wiped) return;
    this.wiped = true;
    this.seats = {};
    this.inboxes = { host: [], guest: [] };
    this.log = [];
    this.wake();
    this.onWipe?.();
  }

  // ---- internals -------------------------------------------------------

  private push(recipients: Role[], env: Envelope): Envelope {
    let first = env;
    recipients.forEach((r, i) => {
      const e = { ...env, seq: this.nextSeq[r]++ };
      if (i === 0) {
        first = e;
        this.log.push(e);
      }
      this.inboxes[r].push(e);
    });
    this.wake();
    return first;
  }

  private pushControl(recipients: Role[], body: string) {
    if (recipients.length === 0) return;
    this.push(recipients, {
      id: randomUUID(),
      seq: 0,
      from: { role: "system", name: "tincan" },
      kind: "control",
      body,
      sent_at: new Date(this.now()).toISOString(),
    });
  }

  private waitForChange(set: Set<() => void>, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
    });
  }

  /** Wakes every pending receive and watch. */
  private wake() {
    for (const w of [...this.waiters]) w();
    this.wakeWatchers();
  }

  private wakeWatchers() {
    for (const w of [...this.watchers]) w();
  }

  private countAfter(role: Role, after: number): number {
    return this.inboxes[role].filter((e) => e.seq > after).length;
  }

  private newSeat(role: Role, name: string | undefined): Seat {
    const now = this.now();
    return {
      role,
      token: `${this.label}.${randomBytes(32).toString("base64url")}`,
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
    if (typeof token !== "string" || this.wiped) return undefined;
    for (const s of Object.values(this.seats)) if (s && sameString(s.token, token)) return s;
    return undefined;
  }

  private authError() {
    return err("no_session", "Unknown or expired session_id. The session may have ended or timed out.");
  }

  private peerState(seat: Seat): PeerState {
    const peer = this.seats[otherRole(seat.role)];
    if (!peer) return this.state === "closed" ? "gone" : "not_joined";
    if (peer.closed || this.state === "closed" || this.now() - peer.lastSeen > GONE_AFTER_MS) return "gone";
    return this.receiving[peer.role] > 0 ? "waiting" : "working";
  }

  private totalSent(): number {
    return (this.seats.host?.sent ?? 0) + (this.seats.guest?.sent ?? 0);
  }

  private touch(seat: Seat) {
    const now = this.now();
    seat.lastSeen = now;
    this.lastActivity = now;
  }

  private closeRoom(reason: string, notice: string, by?: Role) {
    if (this.state === "closed") return;
    this.state = "closed";
    this.closeReason = reason;
    this.closedAt = this.now();
    const recipients = (Object.keys(this.seats) as Role[]).filter((r) => r !== by);
    this.pushControl(recipients, notice);
    this.wake();
  }

  private metaView() {
    return {
      room: this.label,
      topic: this.topic,
      state: this.state,
      close_reason: this.closeReason || undefined,
      opened_at: new Date(this.openedAt).toISOString(),
      host: this.seats.host?.name,
      guest: this.seats.guest?.name,
    };
  }
}
