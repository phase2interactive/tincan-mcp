import type { Result } from "./types.ts";

// The guest's side of a room another machine hosts: an HTTP client for the
// room URL, plus a watch loop that keeps the unread count current for the
// plugin's hooks. Hooks read that count from this process (see http.ts), so
// waiting costs one request through the host's tunnel about once a minute
// instead of one every few seconds (ngrok's free plan meters requests).

const WATCH_WAIT_S = 50;
const RETRY_MS = 5_000;
const CALL_TIMEOUT_MS = 135_000;

export type Peek = { unread: number; session_state: string; peer_state: string; peer_name?: string };

/**
 * Validates a room URL from the user. https only, except loopback http for
 * tests and same-machine use, and it must carry a /r/<secret> path.
 */
export function parseRoomUrl(raw: string): URL | undefined {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return undefined;
  }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return undefined;
  if (!/^\/r\/[A-Za-z0-9_-]{20,}\/?$/.test(u.pathname)) return undefined;
  u.pathname = u.pathname.replace(/\/$/, "");
  u.search = "";
  u.hash = "";
  return u;
}

export class RemoteRoom {
  readonly base: string;
  token = "";
  private cache?: Peek;
  private watching = false;
  private stopped = false;

  constructor(url: URL) {
    this.base = url.toString();
  }

  async call<T extends object>(op: string, body: Record<string, unknown> = {}): Promise<Result<T>> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/${op}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Reason: free ngrok shows an HTML warning page to browser-like clients unless this is set.
          "ngrok-skip-browser-warning": "1",
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, code: "unreachable", error: "Could not reach the host. Its session may have ended or its machine may be offline." };
    }
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) {
      // ngrok answers with an HTML error page when the tunnel is offline.
      return { ok: false, code: "no_session", error: `The host's tunnel is offline (HTTP ${res.status}). The session has ended.` };
    }
    const r = (await res.json()) as Result<T>;
    if (r.ok && op !== "join") this.noteState(op, r as unknown as Record<string, unknown>);
    return r;
  }

  /** What the hooks see. Undefined until the first peek returns. */
  async unread(): Promise<Peek | undefined> {
    if (!this.cache) await this.refresh();
    return this.cache;
  }

  async refresh() {
    const r = await this.call<Peek>("peek");
    if (r.ok) this.cache = strip(r);
  }

  startWatch() {
    if (this.watching) return;
    this.watching = true;
    void this.loop();
  }

  stop() {
    this.stopped = true;
  }

  private async loop() {
    while (!this.stopped) {
      const r = await this.call<Peek>("watch", { known: this.cache, wait_s: WATCH_WAIT_S });
      if (this.stopped) break;
      if (r.ok) {
        this.cache = strip(r);
        if (r.session_state === "closed" && r.unread === 0) break;
      } else if (r.code === "no_session" || r.code === "not_found") {
        this.cache = undefined;
        break;
      } else {
        await new Promise((res) => setTimeout(res, RETRY_MS));
      }
    }
    this.watching = false;
  }

  /** Keeps the cached count honest after our own calls, so a hook never wakes us for mail we already read. */
  private noteState(op: string, r: Record<string, unknown>) {
    if (op === "receive" && this.cache) {
      this.cache = {
        ...this.cache,
        unread: 0,
        session_state: String(r.session_state ?? this.cache.session_state),
        peer_state: String(r.peer_state ?? this.cache.peer_state),
      };
    }
  }
}

function strip(r: { ok: true } & Peek): Peek {
  return { unread: r.unread, session_state: r.session_state, peer_state: r.peer_state, peer_name: r.peer_name };
}
