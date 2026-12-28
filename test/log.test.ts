import { describe, expect, it } from "vitest";
import { createLogger } from "../src/log.ts";
import { readVersion } from "../src/version.ts";
import { newTrace } from "../src/trace.ts";

function capture(level?: string) {
  const lines: string[] = [];
  const logger = createLogger({ level, destination: { write: (chunk: string) => void lines.push(chunk) } });
  return { logger, lines, parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe("createLogger", () => {
  it("writes one JSON event per line with level label, ISO ts, service and version", () => {
    const { logger, parsed, lines } = capture();
    logger.info({ bot_id: "b1" }, "event_stored");
    expect(lines[0].endsWith("\n")).toBe(true);
    const [line] = parsed();
    expect(line).toMatchObject({ level: "info", event: "event_stored", service: "recall-meet", bot_id: "b1" });
    expect(line.version).toBe(readVersion());
    expect(new Date(String(line.ts)).toISOString()).toBe(line.ts);
    expect(line).not.toHaveProperty("msg");
  });

  it("removes secrets at the top level and one level down", () => {
    const { logger, lines } = capture();
    logger.info({ token: "t-1", nested: { apiKey: "k-1", secret: "s-1", authorization: "a-1" } }, "probe");
    expect(lines[0]).not.toMatch(/t-1|k-1|s-1|a-1/);
    expect(JSON.parse(lines[0])).toMatchObject({ nested: {} });
  });

  it("honors the level and silences everything when asked", () => {
    const warn = capture("warn");
    warn.logger.info("hidden");
    warn.logger.warn("shown");
    expect(warn.parsed().map((l) => l.event)).toEqual(["shown"]);
    const silent = capture("silent");
    silent.logger.error("hidden");
    expect(silent.lines).toEqual([]);
  });
});

describe("newTrace", () => {
  it("builds a W3C traceparent whose trace id matches", () => {
    const trace = newTrace();
    expect(trace.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(trace.traceparent.split("-")[1]).toBe(trace.traceId);
    expect(newTrace().traceId).not.toBe(trace.traceId);
  });
});
