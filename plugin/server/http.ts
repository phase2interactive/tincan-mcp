import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Room } from "./room.ts";
import type { Attachment } from "./types.ts";

// The process's one HTTP server, bound to 127.0.0.1 on a random port.
//
//   /r/<secret>/<op>   the hosted room; what ngrok exposes. <secret> is 256
//                      random bits, so knowing the ngrok domain is not enough.
//   /unread            for the plugin's hooks on this machine only: the
//                      current seat's unread count. Needs the seat token.

const MAX_BODY = 16 * 1024 * 1024;

export interface UnreadSource {
  /** Answers /unread for a seat token, or undefined if it is not this process's seat. */
  unread(token: string): Promise<Record<string, unknown> | undefined>;
}

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error("too_large");
    chunks.push(c as Buffer);
  }
  if (n === 0) return {};
  const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function bearer(req: IncomingMessage): string {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export class LocalHttp {
  private server?: Server;
  private room?: Room;
  private secret = "";
  port = 0;
  unreadSource?: UnreadSource;

  /** Starts listening (once) and returns the port. */
  async listen(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((req, res) => {
      this.handle(req, res).catch(() => send(res, 500, { ok: false, code: "internal", error: "Internal error" }));
    });
    // Reason: long-polls last up to 120 s; Node's defaults would cut them off.
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    server.unref();
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  /** Serves `room` under a fresh secret path and returns that path. */
  host(room: Room): string {
    this.room = room;
    this.secret = randomBytes(32).toString("base64url");
    return `/r/${this.secret}`;
  }

  unhost() {
    this.room = undefined;
    this.secret = "";
  }

  close() {
    this.server?.close();
    this.server = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/unread" && req.method === "GET") {
      const token = bearer(req);
      const r = token && this.unreadSource ? await this.unreadSource.unread(token) : undefined;
      return r ? send(res, 200, r) : send(res, 404, { error: "no_session" });
    }
    const m = /^\/r\/([A-Za-z0-9_-]{20,})\/([a-z]+)$/.exec(url.pathname);
    const room = this.room;
    if (!m || !room || !this.secret || !sameString(m[1], this.secret)) {
      return send(res, 404, { ok: false, code: "not_found", error: "No open tincan session at this URL." });
    }
    room.tick();
    const op = m[2];
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        body = await readJson(req);
      } catch (e) {
        const big = e instanceof Error && e.message === "too_large";
        return send(res, big ? 413 : 400, { ok: false, code: big ? "too_large" : "bad_request", error: "Bad request body." });
      }
    }
    const token = bearer(req);
    switch (op) {
      case "join":
        return send(res, 200, room.join(str(body.display_name)));
      case "send":
        return send(
          res,
          200,
          room.send(token, {
            text: String(body.text ?? ""),
            attachments: Array.isArray(body.attachments) ? (body.attachments as Attachment[]) : undefined,
            in_reply_to: str(body.in_reply_to),
            expect_reply: body.expect_reply === true,
          }),
        );
      case "receive":
        return send(res, 200, await room.receive(token, num(body.wait_s) ?? 60, num(body.since_seq)));
      case "peek":
        return send(res, 200, room.peek(token));
      case "watch":
        return send(res, 200, await room.watch(token, body.known, num(body.wait_s) ?? 50));
      case "status":
        return send(res, 200, room.status(token, body.extend === true));
      case "history":
        return send(res, 200, room.history(token));
      case "close":
        return send(res, 200, room.close(token, str(body.reason)));
    }
    return send(res, 404, { ok: false, code: "not_found", error: `Unknown operation ${op}.` });
  }
}
