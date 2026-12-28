import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLogger } from "../src/log.ts";
import { startReceiver } from "../src/receiver.ts";
import { readJson, readRecords } from "../src/store.ts";

const BOT = "11111111-2222-3333-4444-555555555555";
const TOKEN = "s3cret-token";
let root: string;
let receiver: Awaited<ReturnType<typeof startReceiver>>;
let port: number;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "recall-recv-"));
  receiver = await startReceiver({ port: 0, host: "127.0.0.1", token: TOKEN, meetingsDir: root });
  port = (receiver.server.address() as AddressInfo).port;
});
afterEach(async () => {
  await receiver.close();
  rmSync(root, { recursive: true, force: true });
});

const waitFor = async (check: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("receiver", () => {
  it("answers the health check", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("rejects websocket connections with a wrong token", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/?token=nope`);
    const status = await new Promise<number>((resolve) =>
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)),
    );
    expect(status).toBe(401);
  });

  it("stores events and tracks connection status per bot", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/?token=${TOKEN}`);
    await new Promise((r) => ws.on("open", r));
    ws.send(
      JSON.stringify({
        event: "transcript.data",
        data: {
          bot: { id: BOT },
          data: { participant: { id: 1, name: "Ana" }, words: [{ text: "hola", start_timestamp: { relative: 1 } }] },
        },
      }),
    );
    await waitFor(() => readRecords(root, BOT, "transcript", 0).items.length === 1);
    expect(readJson(root, BOT, "status.json")).toMatchObject({ connected: true });

    ws.close();
    await waitFor(() => (readJson(root, BOT, "status.json") as { connected?: boolean } | null)?.connected === false);
    expect(readJson(root, BOT, "status.json")).toMatchObject({ connected: false });
  });
});

describe("receiver edge cases", () => {
  it("returns 404 for unknown paths and rejects upgrades outside /ws", async () => {
    expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/other?token=${TOKEN}`);
    const status = await new Promise<number>((resolve) =>
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)),
    );
    expect(status).toBe(401);
  });

  it("keeps serving after unparsable messages and unstorable events", async () => {
    const logs = capture();
    const local = await startReceiver({
      port: 0,
      host: "127.0.0.1",
      token: TOKEN,
      meetingsDir: root,
      logger: logs.logger,
    });
    const localPort = (local.server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${localPort}/ws/?token=${TOKEN}`);
    await new Promise((r) => ws.on("open", r));
    const event = (id: string, text: string) =>
      JSON.stringify({
        event: "participant_events.chat_message",
        data: { bot: { id }, data: { participant: { name: "Ana" }, data: { text } } },
      });
    ws.send("not json");
    ws.send(event("../evil", "x"));
    ws.send(event(BOT, "one"));
    ws.send(event(BOT, "two"));
    await waitFor(() => readRecords(root, BOT, "chat", 0).items.length === 2);
    expect(logs.events()).toContain("event_store_failed");
    expect(logs.events().filter((e) => e === "event_stored")).toHaveLength(2);
    ws.close();
    await waitFor(() => logs.events().includes("ws_closed"));
    await local.close();
  });
});

function capture() {
  const lines: string[] = [];
  const logger = createLogger({ destination: { write: (chunk: string) => void lines.push(chunk) } });
  const parsed = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, lines, parsed, events: () => parsed().map((line) => line.event) };
}

describe("receiver logging", () => {
  it("logs metadata only: no transcript text, names, tokens or query strings", async () => {
    const logs = capture();
    const local = await startReceiver({
      port: 0,
      host: "127.0.0.1",
      token: TOKEN,
      meetingsDir: root,
      logger: logs.logger,
    });
    const localPort = (local.server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${localPort}/ws/?token=${TOKEN}`);
    await new Promise((r) => ws.on("open", r));
    ws.send(
      JSON.stringify({
        event: "transcript.data",
        data: {
          bot: { id: BOT },
          data: {
            participant: { id: 1, name: "Ana Secreta" },
            words: [{ text: "confidencial", start_timestamp: { relative: 1 } }],
          },
        },
      }),
    );
    await waitFor(() => logs.events().includes("event_stored"));
    ws.close();
    await waitFor(() => logs.events().includes("ws_closed"));
    await local.close();

    const output = logs.lines.join("");
    expect(output).not.toMatch(/confidencial|Ana|Secreta|token|s3cret/);
    expect(logs.events()).toEqual(["receiver_started", "ws_connected", "event_stored", "ws_closed"]);
    const stored = logs.parsed().find((line) => line.event === "event_stored");
    expect(stored).toMatchObject({ bot_id: BOT, kind: "transcript", level: "info" });
    const traces = new Set(
      logs
        .parsed()
        .slice(1)
        .map((line) => line.trace_id),
    );
    expect(traces.size).toBe(1);
    expect([...traces][0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it("logs rejected upgrades with a reason and no URL", async () => {
    const logs = capture();
    const local = await startReceiver({
      port: 0,
      host: "127.0.0.1",
      token: TOKEN,
      meetingsDir: root,
      logger: logs.logger,
    });
    const localPort = (local.server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${localPort}/ws/?token=guess`);
    await new Promise((resolve) => ws.on("unexpected-response", resolve));
    await local.close();
    expect(logs.parsed().find((line) => line.event === "ws_rejected")).toMatchObject({
      reason: "bad_token",
      level: "warn",
    });
    expect(logs.lines.join("")).not.toMatch(/guess|\/ws/);
  });
});

describe("receiver signature verification", () => {
  const KEY = Buffer.from("workspace-signing-key");
  const SECRET = `whsec_${KEY.toString("base64")}`;
  const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
  const sign = (id: string, ts: string, key = KEY) =>
    `v1,${createHmac("sha256", key).update(`${id}.${ts}.`).digest("base64")}`;
  let signed: Awaited<ReturnType<typeof startReceiver>>;
  let signedPort: number;
  let logs: ReturnType<typeof capture>;

  beforeEach(async () => {
    logs = capture();
    signed = await startReceiver({
      port: 0,
      host: "127.0.0.1",
      token: TOKEN,
      webhookSecret: SECRET,
      meetingsDir: root,
      logger: logs.logger,
      now: () => NOW,
    });
    signedPort = (signed.server.address() as AddressInfo).port;
  });
  afterEach(() => signed.close());

  const attempt = async (headers: Record<string, string>, query = "") => {
    const ws = new WebSocket(`ws://127.0.0.1:${signedPort}/ws/${query}`, { headers });
    return new Promise<number>((resolve) => {
      ws.on("open", () => {
        ws.close();
        resolve(101);
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    });
  };
  const good = (id = "msg_1", ts = String(NOW / 1000)) => ({
    "webhook-id": id,
    "webhook-timestamp": ts,
    "webhook-signature": sign(id, ts),
  });
  const reasons = () =>
    logs
      .parsed()
      .filter((l) => l.event === "ws_rejected")
      .map((l) => l.reason);

  it("upgrades a correctly signed connection, including during secret rotation", async () => {
    expect(await attempt(good())).toBe(101);
    const rotated = {
      ...good(),
      "webhook-signature": `${sign("msg_1", String(NOW / 1000), Buffer.from("old"))} ${good()["webhook-signature"]}`,
    };
    expect(await attempt(rotated)).toBe(101);
  });

  it("answers 401 and never upgrades on missing headers, a stale timestamp or a wrong secret", async () => {
    expect(await attempt({})).toBe(401);
    expect(await attempt(good("msg_1", String(NOW / 1000 - 3600)))).toBe(401);
    const wrong = { ...good(), "webhook-signature": sign("msg_1", String(NOW / 1000), Buffer.from("nope")) };
    expect(await attempt(wrong)).toBe(401);
    expect(reasons()).toEqual(["missing_headers", "stale_timestamp", "bad_signature"]);
  });

  it("ignores a valid ?token= when a secret is configured", async () => {
    expect(await attempt({}, `?token=${TOKEN}`)).toBe(401);
  });
});

describe("receiver keepalive", () => {
  it("pings clients and terminates the ones that stop answering", async () => {
    const local = await startReceiver({
      port: 0,
      host: "127.0.0.1",
      token: TOKEN,
      meetingsDir: root,
      pingIntervalMs: 40,
    });
    const localPort = (local.server.address() as AddressInfo).port;
    const url = `ws://127.0.0.1:${localPort}/ws/?token=${TOKEN}`;

    const healthy = new WebSocket(url);
    let pings = 0;
    healthy.on("ping", () => pings++);
    await new Promise((r) => healthy.on("open", r));
    const silent = new WebSocket(url, { autoPong: false });
    const silentClosed = new Promise((r) => silent.on("close", r));
    await new Promise((r) => silent.on("open", r));

    await silentClosed;
    expect(pings).toBeGreaterThanOrEqual(2);
    expect(healthy.readyState).toBe(WebSocket.OPEN);
    healthy.close();
    await local.close();
  });
});
