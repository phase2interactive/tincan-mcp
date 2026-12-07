export interface Env {
  ROOMS: DurableObjectNamespace<import("./room").Room>;
  CONNS: DurableObjectNamespace<import("./conn").Conn>;
  OPEN_LIMITER?: RateLimit;
  JOIN_LIMITER?: RateLimit;
  CALL_LIMITER?: RateLimit;
  JOIN_TTL_S?: string;
  SESSION_TTL_S?: string;
  IDLE_TTL_S?: string;
  MESSAGE_CAP?: string;
  TURN_CAP?: string;
}

export type Role = "host" | "guest";
export type PeerState = "not_joined" | "working" | "waiting" | "gone";
export type SessionState = "waiting_for_guest" | "active" | "closed";

export interface Attachment {
  name: string;
  mime_type: string;
  /** Exactly one of text or data (base64) is set. */
  text?: string;
  data?: string;
}

export interface Envelope {
  id: string;
  seq: number;
  from: { role: Role | "system"; name: string };
  kind: "text" | "file" | "control";
  body: string;
  attachments?: Attachment[];
  in_reply_to?: string;
  expect_reply?: boolean;
  sent_at: string;
}

export type Result<T> = ({ ok: true } & T) | { ok: false; error: string; code: string };
