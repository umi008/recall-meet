import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { Logger } from "pino";
import { type WebSocket, WebSocketServer } from "ws";
import { parseEnvelope } from "./events.ts";
import { createLogger } from "./log.ts";
import { verifyRecallSignature } from "./signature.ts";
import { appendRecord, readJson, writeJson } from "./store.ts";
import { newTrace } from "./trace.ts";

export interface ReceiverOptions {
  port: number;
  host: string;
  token: string;
  webhookSecret?: string;
  meetingsDir: string;
  logger?: Logger;
  pingIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_PING_MS = 30_000;

function tokenMatches(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  return Array.isArray(value) ? value.join(" ") : value;
};

function rejection(headers: IncomingHttpHeaders, url: URL, opts: ReceiverOptions, nowMs: number): string | undefined {
  if (!url.pathname.startsWith("/ws")) return "bad_path";
  if (opts.webhookSecret) {
    const result = verifyRecallSignature(
      opts.webhookSecret,
      {
        id: header(headers, "webhook-id"),
        timestamp: header(headers, "webhook-timestamp"),
        signature: header(headers, "webhook-signature"),
      },
      nowMs,
    );
    return result.ok ? undefined : result.reason;
  }
  return tokenMatches(url.searchParams.get("token"), opts.token) ? undefined : "bad_token";
}

export async function startReceiver(opts: ReceiverOptions): Promise<{ server: Server; close: () => Promise<void> }> {
  const log = opts.logger ?? createLogger({ level: "silent" });
  const now = opts.now ?? Date.now;
  const wss = new WebSocketServer({ noServer: true });

  const server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  const setStatus = (botId: string, patch: Record<string, unknown>) => {
    const prev = readJson<Record<string, unknown>>(opts.meetingsDir, botId, "status.json") ?? {};
    writeJson(opts.meetingsDir, botId, "status.json", { ...prev, ...patch });
  };

  const onConnection = (ws: WebSocket, conn: Logger) => {
    const bots = new Set<string>();
    let alive = true;
    ws.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, opts.pingIntervalMs ?? DEFAULT_PING_MS);

    ws.on("message", (data) => {
      const parsed = parseEnvelope(data.toString());
      if (!parsed) return;
      try {
        appendRecord(opts.meetingsDir, parsed.botId, parsed.kind, parsed.record);
        const at = new Date(now()).toISOString();
        if (!bots.has(parsed.botId)) {
          bots.add(parsed.botId);
          setStatus(parsed.botId, { connected: true, connected_at: at, last_event_at: at });
        } else {
          setStatus(parsed.botId, { connected: true, last_event_at: at });
        }
        conn.info({ bot_id: parsed.botId, kind: parsed.kind }, "event_stored");
      } catch (err) {
        conn.error({ error: (err as Error).name }, "event_store_failed");
      }
    });

    ws.on("close", () => {
      clearInterval(ping);
      const at = new Date(now()).toISOString();
      for (const botId of bots) setStatus(botId, { connected: false, disconnected_at: at });
      conn.info({ bot_ids: [...bots] }, "ws_closed");
    });
  };

  server.on("upgrade", (req, socket, head) => {
    const trace = newTrace();
    const conn = log.child({ trace_id: trace.traceId });
    const url = new URL(req.url ?? "/", "http://localhost");
    const reason = rejection(req.headers, url, opts, now());
    if (reason) {
      conn.warn({ reason }, "ws_rejected");
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      conn.info("ws_connected");
      onConnection(ws, conn);
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, resolve));
  const address = server.address();
  log.info(
    { host: opts.host, port: typeof address === "object" && address ? address.port : opts.port },
    "receiver_started",
  );
  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.close(() => resolve());
      }),
  };
}
