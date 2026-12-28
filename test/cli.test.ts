import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCli, type CliDeps } from "../src/cli-app.ts";
import { parseEnv } from "../src/config.ts";
import type { Daemon, DaemonOptions } from "../src/daemon.ts";
import { writeState } from "../src/state.ts";
import { makeRunner, type FakeRunner } from "./support.ts";

const SECRET = `whsec_${Buffer.from("key").toString("base64")}`;
let home: string;
let runner: FakeRunner;
let out: string[];
let err: string[];
let questions: string[];
let secretQuestions: string[];

const configFile = () => join(home, "config", "config.env");
const stateFile = () => join(home, "config", "state.json");
const stored = () => parseEnv(readFileSync(configFile(), "utf8"));

function cli(overrides: Partial<CliDeps> = {}, replies: string[] = []) {
  const queue = [...replies];
  return createCli({
    env: {},
    configFile: configFile(),
    stateFile: stateFile(),
    platform: "linux",
    home,
    uid: 1000,
    username: "martin",
    execPath: "/opt/node/bin/node",
    scriptPath: "/opt/recall/dist/cli.js",
    nodeVersion: "24.1.0",
    version: "9.9.9",
    runner,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ask: (question, secret) => {
      questions.push(question);
      if (secret) secretQuestions.push(question);
      return Promise.resolve(queue.shift() ?? "");
    },
    sleep: () => Promise.resolve(),
    startDaemon: () => Promise.reject(new Error("daemon not expected")),
    stopSignal: () => Promise.resolve(),
    ...overrides,
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "recall-cli-"));
  runner = makeRunner((line) => (line.includes("is-active") ? { stdout: "active\n" } : {}));
  out = [];
  err = [];
  questions = [];
  secretQuestions = [];
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

const flags = [
  "setup",
  "--non-interactive",
  "--api-key",
  "key-123",
  "--tunnel",
  "ngrok",
  "--ngrok-authtoken",
  "ngrok-tok",
  "--ngrok-domain",
  "demo.ngrok.app",
];

describe("setup --non-interactive", () => {
  it("writes a private config with a generated token, installs the service and runs doctor", async () => {
    expect(await cli().run([...flags, "--linger"])).toBe(0);
    expect(stored()).toMatchObject({
      RECALL_API_KEY: "key-123",
      TUNNEL: "ngrok",
      NGROK_AUTHTOKEN: "ngrok-tok",
      NGROK_DOMAIN: "demo.ngrok.app",
    });
    expect(stored().WS_TOKEN).toMatch(/^[0-9a-f]{48}$/);
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "config")).mode & 0o777).toBe(0o700);
    expect(runner.calls).toContain("systemctl --user enable --now recall-meet.service");
    expect(runner.calls).toContain("loginctl enable-linger martin");
    expect(out.some((line) => line.includes("generated WS_TOKEN"))).toBe(true);
    expect(out.join("\n")).not.toMatch(/key-123|ngrok-tok/);
    expect(out.some((line) => line.startsWith("ok   service:"))).toBe(true);
  });

  it("waits for the public tunnel to answer before running doctor", async () => {
    let publicCalls = 0;
    let sleeps = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((url) => {
        if (String(url).includes("demo.ngrok.app")) {
          publicCalls += 1;
          return Promise.resolve(new Response("{}", { status: publicCalls === 1 ? 503 : 200 }));
        }
        return Promise.resolve(new Response("{}"));
      }),
    );
    expect(await cli({ sleep: () => ((sleeps += 1), Promise.resolve()) }).run(flags)).toBe(0);
    expect(publicCalls).toBeGreaterThanOrEqual(2);
    expect(sleeps).toBeGreaterThanOrEqual(1);
    expect(out.some((line) => line.startsWith("ok   public_health"))).toBe(true);
  });

  it("is idempotent: a second run keeps the token and the file bytes", async () => {
    await cli().run(flags);
    const first = readFileSync(configFile(), "utf8");
    out.length = 0;
    expect(await cli().run(flags)).toBe(0);
    expect(readFileSync(configFile(), "utf8")).toBe(first);
    expect(out.some((line) => line.includes("generated"))).toBe(false);
  });

  it("preserves unknown keys and accepts values from the environment", async () => {
    mkdirIfMissing();
    writeFileSync(configFile(), "BOT_NAME=Scribe\nWS_TOKEN=keep\n");
    const env = { RECALL_API_KEY: "from-env", TUNNEL: "manual", PUBLIC_URL: "https://t.example.com" };
    expect(await cli({ env }).run(["setup", "--non-interactive", "--webhook-secret", SECRET])).toBe(0);
    expect(stored()).toMatchObject({
      BOT_NAME: "Scribe",
      WS_TOKEN: "keep",
      RECALL_API_KEY: "from-env",
      TUNNEL: "manual",
      PUBLIC_URL: "https://t.example.com",
      RECALL_WEBHOOK_SECRET: SECRET,
    });
  });

  it("rejects incomplete or invalid input without writing anything", async () => {
    const run = (...args: string[]) => cli().run(["setup", "--non-interactive", ...args]);
    expect(await run("--tunnel", "ngrok", "--ngrok-authtoken", "t")).toBe(2);
    expect(await run("--api-key", "k", "--tunnel", "ngrok")).toBe(2);
    expect(await run("--api-key", "k", "--tunnel", "manual")).toBe(2);
    expect(await run("--api-key", "k", "--tunnel", "carrier-pigeon")).toBe(2);
    expect(
      await run(
        "--api-key",
        "k",
        "--tunnel",
        "manual",
        "--public-url",
        "https://t.example.com",
        "--webhook-secret",
        "x",
      ),
    ).toBe(2);
    expect(err.join("\n")).toMatch(/RECALL_API_KEY is required/);
    expect(err.join("\n")).toMatch(/NGROK_AUTHTOKEN/);
    expect(err.join("\n")).toMatch(/PUBLIC_URL/);
    expect(err.join("\n")).toMatch(/ngrok or manual/);
    expect(err.join("\n")).toMatch(/whsec_/);
    expect(existsSync(configFile())).toBe(false);
    expect(runner.calls).toEqual([]);
  });

  it("fails with a clear message when the service cannot be installed", async () => {
    runner = makeRunner(() => ({ code: 1, stderr: "no user bus" }));
    expect(await cli().run(flags)).toBe(1);
    expect(err.join("\n")).toMatch(/no user bus/);
  });
});

function mkdirIfMissing() {
  mkdirSync(join(home, "config"), { recursive: true });
}

describe("setup interactive", () => {
  it("asks for each value, offers existing ones and keeps them on empty answers", async () => {
    const first = ["key-abc", "eu-central-1", SECRET, "ngrok", "tok-1", "demo.ngrok.app"];
    expect(await cli({}, first).run(["setup"])).toBe(0);
    expect(stored()).toMatchObject({
      RECALL_API_KEY: "key-abc",
      RECALL_REGION: "eu-central-1",
      NGROK_AUTHTOKEN: "tok-1",
    });
    const token = stored().WS_TOKEN;
    questions.length = 0;
    expect(await cli({}, ["", "", "", "", "", ""]).run(["setup"])).toBe(0);
    expect(stored()).toMatchObject({ RECALL_API_KEY: "key-abc", RECALL_REGION: "eu-central-1", WS_TOKEN: token });
    expect(questions.join("\n")).toMatch(/Recall.ai API key \[keep current\]/);
    expect(questions.join("\n")).toMatch(/region \[eu-central-1\]/);
    expect(questions.join("\n")).not.toMatch(/key-abc|tok-1/);
  });

  it("asks for secrets in masked mode and for everything else in the clear", async () => {
    const first = ["key-abc", "eu-central-1", SECRET, "ngrok", "tok-1", "demo.ngrok.app"];
    expect(await cli({}, first).run(["setup"])).toBe(0);
    expect(secretQuestions.map((q) => q.split(" [")[0].replace(/: $/, ""))).toEqual([
      "Recall.ai API key",
      "Webhook secret whsec_... (optional)",
      "ngrok authtoken",
    ]);
    expect(questions).toHaveLength(6);
  });

  it("asks for the public URL when the manual tunnel is chosen", async () => {
    const replies = ["key", "", "", "manual", "https://t.example.com"];
    expect(await cli({}, replies).run(["setup"])).toBe(0);
    expect(stored()).toMatchObject({ TUNNEL: "manual", PUBLIC_URL: "https://t.example.com" });
    expect(questions.some((q) => q.includes("ngrok authtoken"))).toBe(false);
  });
});

describe("doctor", () => {
  it("prints a JSON report and exits non-zero when a check fails", async () => {
    const code = await cli().run(["doctor", "--json"]);
    const report = JSON.parse(out.join("\n")) as { ok: boolean; checks: Array<{ id: string; status: string }> };
    expect(code).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "config_file")?.status).toBe("fail");
  });

  it("exits zero when every check passes", async () => {
    mkdirIfMissing();
    writeFileSync(configFile(), `RECALL_API_KEY=k\nWS_TOKEN=t\nTUNNEL=manual\nPUBLIC_URL=https://t.example.com\n`);
    chmodSync(configFile(), 0o600);
    expect(await cli().run(["doctor"])).toBe(0);
    expect(out.every((line) => !line.startsWith("FAIL"))).toBe(true);
  });
});

describe("daemon", () => {
  const daemonConfig = () => {
    mkdirIfMissing();
    writeFileSync(configFile(), "WS_TOKEN=t\n");
  };

  it("starts the daemon, waits for the stop signal, then stops it", async () => {
    daemonConfig();
    const order: string[] = [];
    const handle: Daemon = { publicUrl: "https://t.example.com", stop: () => Promise.resolve(void order.push("stop")) };
    const startDaemon = vi.fn<(opts: DaemonOptions) => Promise<Daemon>>(() => Promise.resolve(handle));
    const stopSignal = () => Promise.resolve(void order.push("signal"));
    expect(await cli({ startDaemon, stopSignal }).run(["daemon"])).toBe(0);
    expect(order).toEqual(["signal", "stop"]);
    expect(startDaemon.mock.calls[0][0]).toMatchObject({ stateFile: stateFile(), cfg: { wsToken: "t" } });
  });

  it("refuses to start without any websocket credential and reports start failures", async () => {
    expect(await cli().run(["daemon"])).toBe(1);
    expect(err.join("\n")).toMatch(/WS_TOKEN or RECALL_WEBHOOK_SECRET/);
    daemonConfig();
    err.length = 0;
    expect(await cli().run(["daemon"])).toBe(1);
    expect(err.join("\n")).toMatch(/Daemon failed to start: daemon not expected/);
  });
});

describe("service commands", () => {
  it("start, stop and restart go through the service manager", async () => {
    for (const action of ["start", "stop", "restart"]) expect(await cli().run([action])).toBe(0);
    expect(runner.calls).toEqual([
      "systemctl --user start recall-meet.service",
      "systemctl --user stop recall-meet.service",
      "systemctl --user restart recall-meet.service",
    ]);
  });

  it("status shows the service and the runtime state", async () => {
    mkdirIfMissing();
    writeState(stateFile(), { publicUrl: "https://t.example.com", pid: 77, startedAt: "2026-12-17T00:00:00.000Z" });
    expect(await cli().run(["status"])).toBe(0);
    expect(out).toEqual([
      "service: active, not enabled",
      "public url: https://t.example.com",
      "pid: 77",
      "started: 2026-12-17T00:00:00.000Z",
    ]);
    runner = makeRunner(() => ({ code: 3, stdout: "inactive\n" }));
    out.length = 0;
    expect(await cli().run(["status"])).toBe(1);
  });

  it("logs streams, optionally following", async () => {
    expect(await cli().run(["logs", "-f"])).toBe(0);
    expect(runner.calls[0]).toBe("stream journalctl --user -u recall-meet.service -n 200 --no-pager -f");
  });

  it("uninstall removes the service and the runtime state but keeps the config", async () => {
    mkdirIfMissing();
    writeFileSync(configFile(), "A=1\n");
    writeState(stateFile(), { publicUrl: "https://t.example.com", pid: 1, startedAt: "x" });
    expect(await cli().run(["uninstall"])).toBe(0);
    expect(existsSync(stateFile())).toBe(false);
    expect(existsSync(configFile())).toBe(true);
    expect(runner.calls).toContain("systemctl --user disable --now recall-meet.service");
  });

  it("reports unsupported platforms", async () => {
    expect(await cli({ platform: "win32" }).run(["status"])).toBe(1);
    expect(err.join("\n")).toMatch(/WSL2/);
  });
});

describe("usage", () => {
  it("prints help, the version, and rejects unknown commands and flags", async () => {
    expect(await cli().run(["--help"])).toBe(0);
    expect(out.join("\n")).toMatch(/Usage: recall-meet/);
    out.length = 0;
    expect(await cli().run([])).toBe(0);
    expect(out.join("\n")).toMatch(/setup .*doctor .*daemon/s);
    out.length = 0;
    expect(await cli().run(["--version"])).toBe(0);
    expect(out).toEqual(["9.9.9"]);
    expect(await cli().run(["frobnicate"])).toBe(2);
    expect(err.join("\n")).toMatch(/Unknown command: frobnicate/);
    err.length = 0;
    expect(await cli().run(["status", "--bogus"])).toBe(2);
    expect(err.join("\n")).toMatch(/Usage: recall-meet/);
  });
});
