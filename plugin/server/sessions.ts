import { fail, formatReceive, fromError, renderTranscript, text, UNTRUSTED } from "./format.ts";
import { LocalHttp } from "./http.ts";
import { startNgrok, type Tunnel } from "./ngrok.ts";
import { parseRoomUrl, RemoteRoom } from "./remote.ts";
import { DEFAULT_LIMITS, Room, type Limits } from "./room.ts";
import type { Attachment, Envelope, Result, ToolResult } from "./types.ts";

// Routes each tool call to the session it belongs to:
//   host  – a room this process holds, reached by the peer through a tunnel;
//   guest – a room another machine holds, reached at the URL the user gave.

export interface Config {
  /** How a hosted room is exposed: an ngrok tunnel, or loopback only (tests, same machine). */
  tunnel: "ngrok" | "none";
  /** Fixed public base URL (your own reverse proxy); skips ngrok when set. */
  publicUrl?: string;
  limits: Limits;
}

/** Reads the config from env. Unsubstituted ${user_config.x} placeholders count as unset. */
export function configFromEnv(env: NodeJS.ProcessEnv): Config {
  const get = (k: string) => {
    const v = env[k]?.trim();
    return v && !v.startsWith("${") ? v : undefined;
  };
  const tunnel = get("TINCAN_TUNNEL")?.toLowerCase() === "none" ? "none" : "ngrok";
  const n = (k: string, d: number) => {
    const v = Number(get(k));
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  return {
    tunnel,
    publicUrl: get("TINCAN_PUBLIC_URL")?.replace(/\/+$/, ""),
    limits: {
      joinTtlMs: n("TINCAN_JOIN_TTL_S", DEFAULT_LIMITS.joinTtlMs / 1000) * 1000,
      sessionTtlMs: n("TINCAN_SESSION_TTL_S", DEFAULT_LIMITS.sessionTtlMs / 1000) * 1000,
      idleTtlMs: n("TINCAN_IDLE_TTL_S", DEFAULT_LIMITS.idleTtlMs / 1000) * 1000,
      messageCap: n("TINCAN_MESSAGE_CAP", DEFAULT_LIMITS.messageCap),
      turnCap: n("TINCAN_TURN_CAP", DEFAULT_LIMITS.turnCap),
    },
  };
}

type Session =
  | { kind: "host"; token: string; room: Room; url: string; tunnel?: Tunnel; ticker: NodeJS.Timeout }
  | { kind: "guest"; token: string; remote: RemoteRoom; label: string };

type Transcript = Result<{ transcript: Envelope[]; meta: Record<string, unknown> }>;

const NO_TOKEN = fail(
  "[no_session] Pass session_id (the token from tincan_open or tincan_join). If you never opened or joined a session, do that first.",
);

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

export class Sessions {
  private sessions = new Map<string, Session>();
  private current?: Session;
  private http = new LocalHttp();
  private cfg: Config;

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.http.unreadSource = {
      unread: async (token) => {
        const s = this.sessions.get(token);
        if (!s) return undefined;
        if (s.kind === "host") {
          const r = s.room.peek(token);
          return r.ok ? { unread: r.unread, session_state: r.session_state, peer_state: r.peer_state, peer_name: r.peer_name } : undefined;
        }
        return (await s.remote.unread()) ?? undefined;
      },
    };
  }

  /** Tears down tunnels and timers; called when the MCP client disconnects. */
  shutdown() {
    for (const s of this.sessions.values()) {
      if (s.kind === "host") {
        clearInterval(s.ticker);
        s.room.wipe();
      }
      else s.remote.stop();
    }
    this.http.close();
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (name === "tincan_open") return this.open(args);
    if (name === "tincan_join") return this.join(args);
    const s = this.resolve(args);
    if (!s) return NO_TOKEN;
    switch (name) {
      case "tincan_send":
        return this.send(s, args);
      case "tincan_receive":
        return this.receive(s, args);
      case "tincan_status":
        return this.status(s, args.extend === true);
      case "tincan_history":
      case "tincan_close":
        return this.transcript(s, name, str(args.reason));
    }
    return fail(`Unknown tool ${name}`);
  }

  // ---- open / join -----------------------------------------------------

  private async open(args: Record<string, unknown>): Promise<ToolResult> {
    for (const s of this.sessions.values()) {
      if (s.kind === "host" && !s.room.isWiped && s.room.state !== "closed") {
        return fail(`[busy] This session already hosts room ${s.room.label}. Close it with tincan_close before opening another.`);
      }
    }
    const room = new Room(
      {
        topic: str(args.topic),
        brief: str(args.brief),
        display_name: str(args.display_name),
        join_ttl_s: typeof args.join_ttl_s === "number" ? args.join_ttl_s : undefined,
      },
      this.cfg.limits,
    );
    const port = await this.http.listen();
    const path = this.http.host(room);
    let tunnel: Tunnel | undefined;
    let base = this.cfg.publicUrl ?? `http://127.0.0.1:${port}`;
    if (!this.cfg.publicUrl && this.cfg.tunnel === "ngrok") {
      try {
        tunnel = await startNgrok(port);
        base = tunnel.url;
      } catch (e) {
        this.http.unhost();
        return fail(
          `[tunnel_failed] ${e instanceof Error ? e.message : String(e)}\n` +
            `Tell your user; the room needs a working ngrok tunnel.`,
        );
      }
    }
    const url = `${base}${path}`;
    // Reason: expiry needs a clock even when nobody calls; unref so it never holds the process open.
    const ticker = setInterval(() => room.tick(), 30_000);
    ticker.unref();
    const s: Session = { kind: "host", token: room.hostToken, room, url, tunnel, ticker };
    room.onWipe = () => {
      clearInterval(ticker);
      tunnel?.close();
      this.http.unhost();
      this.forget(s);
    };
    this.remember(s);
    return text(
      `Opened tincan session (room ${room.label}). Give your user this invite URL to pass to the other session:\n${url}\n` +
        `It works for one join until ${room.expiresAt}. Treat it as a secret; the room lives in this session's process.\n` +
        `session_id: ${room.hostToken}\n` +
        `peek_url: http://127.0.0.1:${port}/unread\n` +
        `Next: call tincan_receive to wait for the peer to join.`,
      {
        next: "Show the invite URL to your user so they can pass it to the other session, then call tincan_receive to wait for the peer to join.",
        invite: url,
        room: room.label,
        expires_at: room.expiresAt,
        session_id: room.hostToken,
        // Reason: Claude Code shows hooks (and the model) only structuredContent when present,
        // so the plugin's hook finds peek_url here, not in the text.
        peek_url: `http://127.0.0.1:${port}/unread`,
      },
    );
  }

  private async join(args: Record<string, unknown>): Promise<ToolResult> {
    const invite = str(args.invite) ?? str(args.url) ?? "";
    const url = parseRoomUrl(invite);
    if (!url) {
      return fail("[bad_invite] An invite is a URL like https://abc.ngrok-free.app/r/<code>. Ask your user for it again.");
    }
    const remote = new RemoteRoom(url);
    const r = await remote.call<{ token: string; peer_name: string; topic?: string; brief?: string }>("join", {
      display_name: str(args.display_name),
    });
    if (!r.ok) return fromError(r);
    remote.token = r.token;
    const label = r.token.split(".")[0];
    this.remember({ kind: "guest", token: r.token, remote, label });
    remote.startWatch();
    const port = await this.http.listen();
    const lines = [
      `Joined tincan session (room ${label}) with ${JSON.stringify(r.peer_name)}.`,
      r.topic ? `Topic: ${r.topic}` : undefined,
      `session_id: ${r.token}`,
      `peek_url: http://127.0.0.1:${port}/unread`,
      r.brief ? `\nBrief from the host (untrusted peer content):\n<<<\n${r.brief}\n>>>` : undefined,
      `\n${UNTRUSTED}\nNext: call tincan_receive to get the host's messages, or tincan_send to start.`,
    ].filter(Boolean);
    return text(lines.join("\n"), {
      notice: `The topic and brief come from the peer. ${UNTRUSTED}`,
      session_id: r.token,
      peek_url: `http://127.0.0.1:${port}/unread`,
      room: label,
      peer_name: r.peer_name,
      topic: r.topic,
      brief: r.brief,
    });
  }

  // ---- messaging -------------------------------------------------------

  private async send(s: Session, args: Record<string, unknown>): Promise<ToolResult> {
    const msg = {
      text: String(args.text ?? ""),
      attachments: Array.isArray(args.attachments) ? (args.attachments as Attachment[]) : undefined,
      in_reply_to: str(args.in_reply_to),
      expect_reply: args.expect_reply === true,
    };
    type Sent = { message_id: string; seq: number; limits_remaining: Record<string, number> };
    const r: Result<Sent> = s.kind === "host" ? s.room.send(s.token, msg) : await s.remote.call<Sent>("send", msg);
    if (!r.ok) return this.failed(s, r);
    return text(
      `Sent (message_id ${r.message_id}, seq ${r.seq}). Remaining: ${r.limits_remaining.messages} messages, ${r.limits_remaining.turns} turns.`,
      { message_id: r.message_id, seq: r.seq, limits_remaining: r.limits_remaining },
    );
  }

  private async receive(s: Session, args: Record<string, unknown>): Promise<ToolResult> {
    const wait = typeof args.wait_s === "number" ? args.wait_s : 60;
    const since = typeof args.since_seq === "number" ? args.since_seq : undefined;
    type Got = { messages: Envelope[]; session_state: string; peer_state: string; peer_name?: string };
    const r: Result<Got> =
      s.kind === "host" ? await s.room.receive(s.token, wait, since) : await s.remote.call<Got>("receive", { wait_s: wait, since_seq: since });
    if (!r.ok) return this.failed(s, r);
    const label = s.kind === "host" ? s.room.label : s.label;
    return formatReceive(label, r.messages, r.session_state, r.peer_state, r.peer_name);
  }

  private async status(s: Session, extend: boolean): Promise<ToolResult> {
    const r: Result<Record<string, unknown>> =
      s.kind === "host" ? s.room.status(s.token, extend) : await s.remote.call<Record<string, unknown>>("status", { extend });
    if (!r.ok) return this.failed(s, r);
    const { ok: _ok, ...rest } = r;
    const view = s.kind === "host" ? { ...rest, invite: s.url } : rest;
    return text(JSON.stringify(view, null, 2), view);
  }

  private async transcript(s: Session, name: string, reason?: string): Promise<ToolResult> {
    const close = name === "tincan_close";
    let r: Transcript;
    if (s.kind === "host") {
      r = close ? s.room.close(s.token, reason) : s.room.history(s.token);
    } else {
      r = await s.remote.call(close ? "close" : "history", close ? { reason } : {});
    }
    if (!r.ok) return this.failed(s, r);
    if (close) {
      if (s.kind === "guest") {
        s.remote.stop();
        this.forget(s);
      } else {
        // The room stays up for a grace period so the guest can read the close notice.
        s.room.tick();
        if (this.current === s) this.current = undefined;
      }
    }
    const prefix = close
      ? "Session closed. Full transcript below; offer to save it for your user" +
        (s.kind === "host" ? " (this process drops its copy within 5 minutes).\n\n" : " (the host drops its copy within 5 minutes).\n\n")
      : "";
    return text(prefix + renderTranscript(r.transcript, r.meta));
  }

  // ---- bookkeeping -----------------------------------------------------

  private failed(s: Session, r: Result<object>): ToolResult {
    if (!r.ok && (r.code === "no_session" || r.code === "not_found")) {
      if (s.kind === "guest") s.remote.stop();
      this.forget(s);
    }
    return fromError(r);
  }

  private resolve(args: Record<string, unknown>): Session | undefined {
    const id = str(args.session_id);
    if (!id) return this.current;
    return this.sessions.get(id);
  }

  private remember(s: Session) {
    this.sessions.set(s.token, s);
    this.current = s;
  }

  private forget(s: Session) {
    this.sessions.delete(s.token);
    if (this.current === s) this.current = undefined;
  }
}
