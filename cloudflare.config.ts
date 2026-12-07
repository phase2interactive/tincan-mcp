// Read by `cf dev` / `cf deploy`.
export default {
  worker: {
    name: "tincan-mcp",
    entrypoint: "src/index.ts",
    compatibilityDate: "2025-11-01",
    compatibilityFlags: ["nodejs_compat"],
    // Request logs carry no bodies; the code never logs message content.
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      ROOMS: { type: "durable-object", worker: "tincan-mcp", exportName: "Room" },
      CONNS: { type: "durable-object", worker: "tincan-mcp", exportName: "Conn" },
      // Per-IP limits. Period must be 10 or 60 seconds.
      OPEN_LIMITER: { type: "rate-limit", namespace: "7301", simple: { limit: 10, period: 60 } },
      JOIN_LIMITER: { type: "rate-limit", namespace: "7302", simple: { limit: 20, period: 60 } },
      CALL_LIMITER: { type: "rate-limit", namespace: "7303", simple: { limit: 300, period: 60 } },
      JOIN_TTL_S: { type: "text", value: "600" },
      SESSION_TTL_S: { type: "text", value: "14400" },
      IDLE_TTL_S: { type: "text", value: "1800" },
      MESSAGE_CAP: { type: "text", value: "50" },
      TURN_CAP: { type: "text", value: "20" },
    },
    exports: {
      Room: { type: "durable-object", storage: "sqlite" },
      Conn: { type: "durable-object", storage: "sqlite" },
    },
  },
};
