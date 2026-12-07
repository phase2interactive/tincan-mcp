import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

// Binds one Streamable HTTP Mcp-Session-Id to the seat token it opened or
// joined with, so later calls on that connection can omit session_id.
// Kept in storage (an object's memory does not outlive ~30 s of quiet) and
// deleted after the session lifetime by an alarm.
export class Conn extends DurableObject<Env> {
  async bind(token: string): Promise<void> {
    await this.ctx.storage.put("token", token);
    const ttlMs = Number(this.env.SESSION_TTL_S ?? 14400) * 1000;
    await this.ctx.storage.setAlarm(Date.now() + ttlMs);
  }

  async get(): Promise<string | undefined> {
    return this.ctx.storage.get<string>("token");
  }

  async clear(): Promise<void> {
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    await this.clear();
  }
}
