import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fc, test } from "@fast-check/vitest";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, parseEnv, requireConfig } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "recall-config-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fileWith = (content: string): string => {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.env`);
  writeFileSync(file, content);
  return file;
};

describe("parseEnv", () => {
  it("reads KEY=value lines, trims keys and strips surrounding quotes", () => {
    expect(parseEnv("RECALL_API_KEY=abc\n  BOT_NAME = \"My Bot\"\nWS_TOKEN='t'\n# comment\nnot a pair\n")).toEqual({
      RECALL_API_KEY: "abc",
      BOT_NAME: "My Bot",
      WS_TOKEN: "t",
    });
  });

  it("handles CRLF line endings", () => {
    expect(parseEnv("A=1\r\nB=2\r\n")).toEqual({ A: "1", B: "2" });
  });

  test.prop([fc.string()])("never throws and only returns upper-case keys", (content) => {
    for (const key of Object.keys(parseEnv(content))) expect(key).toMatch(/^[A-Z0-9_]+$/);
  });

  test.prop([
    fc.dictionary(fc.stringMatching(/^[A-Z][A-Z0-9_]{0,15}$/), fc.stringMatching(/^[A-Za-z0-9_./:@-]{0,30}$/)),
  ])("round-trips serialized pairs", (pairs) => {
    const content = Object.entries(pairs)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    expect(parseEnv(content)).toEqual(pairs);
  });
});

describe("loadConfig", () => {
  it("applies defaults when nothing is configured", () => {
    expect(loadConfig({}, join(dir, "missing.env"))).toEqual({
      apiKey: "",
      region: "us-east-1",
      ngrokDomain: "",
      wsToken: "",
      port: 8787,
      meetingsDir: join(homedir(), "meetings"),
      botName: "Notetaker",
      retentionHours: 168,
      joinMessage: "",
      webhookSecret: "",
      logLevel: "info",
      tunnel: "ngrok",
      publicUrl: "",
      ngrokAuthtoken: "",
    });
  });

  it("reads the file and lets the environment override it", () => {
    const file = fileWith("RECALL_API_KEY=file\nRECALL_REGION=eu-central-1\nRECEIVER_PORT=9000\nJOIN_MESSAGE=Hello\n");
    const cfg = loadConfig({ RECALL_API_KEY: "env" }, file);
    expect(cfg).toMatchObject({ apiKey: "env", region: "eu-central-1", port: 9000, joinMessage: "Hello" });
  });

  it("normalizes the ngrok domain and expands ~ in the meetings dir", () => {
    const cfg = loadConfig({ NGROK_DOMAIN: "https://demo.ngrok.app/", MEETINGS_DIR: "~/notes" }, join(dir, "none"));
    expect(cfg.ngrokDomain).toBe("demo.ngrok.app");
    expect(cfg.meetingsDir).toBe(`${homedir()}/notes`);
  });

  it("reads the webhook secret and a valid log level, ignoring unknown levels", () => {
    const none = join(dir, "none");
    expect(loadConfig({ RECALL_WEBHOOK_SECRET: "whsec_abc", LOG_LEVEL: "debug" }, none)).toMatchObject({
      webhookSecret: "whsec_abc",
      logLevel: "debug",
    });
    expect(loadConfig({ LOG_LEVEL: "loud" }, none).logLevel).toBe("info");
  });

  test.prop([fc.string()])("retention is a positive integer, defaulting to 168", (raw) => {
    const hours = loadConfig({ RETENTION_HOURS: raw }, join(dir, "none")).retentionHours;
    expect(Number.isInteger(hours) && hours > 0).toBe(true);
  });

  it("accepts a custom retention", () => {
    expect(loadConfig({ RETENTION_HOURS: "24" }, join(dir, "none")).retentionHours).toBe(24);
    expect(loadConfig({ RETENTION_HOURS: "-3" }, join(dir, "none")).retentionHours).toBe(168);
    expect(loadConfig({ RETENTION_HOURS: "1.5" }, join(dir, "none")).retentionHours).toBe(168);
  });
});

describe("requireConfig", () => {
  it("lists every missing key", () => {
    const cfg = loadConfig({}, join(dir, "none"));
    expect(() => requireConfig(cfg, ["apiKey", "wsToken", "region"])).toThrow(/apiKey, wsToken/);
    expect(() => requireConfig({ ...cfg, apiKey: "k" }, ["apiKey", "region"])).not.toThrow();
  });
});
