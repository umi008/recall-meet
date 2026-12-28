import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { startDaemon } from "../src/daemon.ts";
import { createLogger } from "../src/log.ts";
import { readState } from "../src/state.ts";
import type { Tunnel } from "../src/tunnel.ts";
import { cleanup, makeConfig } from "./support.ts";

const dir = mkdtempSync(join(tmpdir(), "recall-daemon-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(cleanup);

function capture() {
  const lines: string[] = [];
  const logger = createLogger({ destination: { write: (chunk: string) => void lines.push(chunk) } });
  return { logger, lines, events: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

const manual = (url: string): Tunnel & { close: ReturnType<typeof vi.fn> } => ({
  provider: "manual",
  url,
  close: vi.fn(() => Promise.resolve()),
});

describe("startDaemon", () => {
  it("serves the receiver, records the runtime state and stops both cleanly", async () => {
    const stateFile = join(dir, "state.json");
    const logs = capture();
    const tunnel = manual("https://tunnel.example.com");
    const daemon = await startDaemon({
      cfg: makeConfig({ port: 0 }),
      logger: logs.logger,
      stateFile,
      openTunnel: () => Promise.resolve(tunnel),
      now: () => new Date("2026-12-17T12:00:00.000Z"),
      pid: 4242,
    });
    expect(daemon.publicUrl).toBe("https://tunnel.example.com");
    expect(readState(stateFile)).toEqual({
      publicUrl: "https://tunnel.example.com",
      pid: 4242,
      startedAt: "2026-12-17T12:00:00.000Z",
    });
    await daemon.stop();
    expect(existsSync(stateFile)).toBe(false);
    expect(tunnel.close).toHaveBeenCalledOnce();
    const events = logs.events();
    expect(events.map((line) => line.event)).toEqual(["receiver_started", "tunnel_status", "tunnel_status"]);
    expect(events.slice(1).map((line) => line.status)).toEqual(["up", "down"]);
    expect(logs.lines.join("")).not.toContain("tunnel.example.com");
  });

  it("closes the receiver and rethrows when the tunnel cannot open", async () => {
    const logs = capture();
    const closed = vi.fn(() => Promise.resolve());
    await expect(
      startDaemon({
        cfg: makeConfig({ port: 0 }),
        logger: logs.logger,
        stateFile: join(dir, "never.json"),
        startReceiver: () => Promise.resolve({ server: {} as never, close: closed }),
        openTunnel: () => Promise.reject(new Error("ngrok offline")),
      }),
    ).rejects.toThrow("ngrok offline");
    expect(closed).toHaveBeenCalledOnce();
    expect(existsSync(join(dir, "never.json"))).toBe(false);
    expect(logs.events()[0]).toMatchObject({ event: "tunnel_status", status: "error", level: "error" });
  });

  it("uses the process pid and clock by default", async () => {
    const stateFile = join(dir, "defaults.json");
    const daemon = await startDaemon({
      cfg: makeConfig({ port: 0 }),
      logger: capture().logger,
      stateFile,
      openTunnel: () => Promise.resolve(manual("https://t.example.com")),
    });
    expect(readState(stateFile)?.pid).toBe(process.pid);
    await daemon.stop();
  });
});
