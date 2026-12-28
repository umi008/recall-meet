import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatReport, runDoctor, type DoctorContext } from "../src/doctor.ts";
import { writeState } from "../src/state.ts";
import type { ServiceManager } from "../src/service.ts";
import { cleanup, makeConfig } from "./support.ts";

const dir = mkdtempSync(join(tmpdir(), "recall-doctor-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SECRET = `whsec_${Buffer.from("key").toString("base64")}`;
let configFile: string;
let stateFile: string;
let n = 0;

const service = (overrides: Partial<Awaited<ReturnType<ServiceManager["status"]>>> = {}): ServiceManager => ({
  name: "systemd user service",
  install: () => Promise.resolve(),
  uninstall: () => Promise.resolve(),
  start: () => Promise.resolve(),
  stop: () => Promise.resolve(),
  restart: () => Promise.resolve(),
  status: () => Promise.resolve({ installed: true, active: true, detail: "active, enabled", ...overrides }),
  logs: () => Promise.resolve(0),
});

const context = (overrides: Partial<DoctorContext> = {}): DoctorContext => ({
  cfg: makeConfig({ webhookSecret: SECRET, publicUrl: "https://tunnel.example.com", port: 8787 }),
  configFile,
  stateFile,
  service: service(),
  nodeVersion: "24.1.0",
  ...overrides,
});

const answers = (down: string[] = []) =>
  vi.fn<typeof fetch>((url) => {
    const target = String(url);
    const dead = down.some((part) => target.includes(part));
    return Promise.resolve(new Response("{}", { status: dead ? 503 : 200 }));
  });

const statusOf = async (ctx: DoctorContext, id: string) =>
  (await runDoctor(ctx)).checks.find((check) => check.id === id)?.status;

beforeEach(() => {
  const base = join(dir, `case-${n++}`);
  configFile = `${base}.env`;
  stateFile = `${base}.state.json`;
  writeFileSync(configFile, "RECALL_API_KEY=key\n", { mode: 0o600 });
  vi.stubGlobal("fetch", answers());
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

describe("runDoctor", () => {
  it("passes when everything is healthy and still says where the AssemblyAI key lives", async () => {
    const report = await runDoctor(context());
    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.status)).toEqual([
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "info",
    ]);
    expect(report.checks.at(-1)?.detail).toMatch(/AssemblyAI key.*Recall dashboard/);
  });

  it("fails on an old Node version", async () => {
    expect(await statusOf(context({ nodeVersion: "20.11.0" }), "node")).toBe("fail");
  });

  it("fails when the config file is missing or readable by others", async () => {
    expect(await statusOf(context({ configFile: join(dir, "absent.env") }), "config_file")).toBe("fail");
    chmodSync(configFile, 0o644);
    const report = await runDoctor(context());
    expect(report.checks.find((check) => check.id === "config_file")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("chmod 600"),
    });
    expect(report.ok).toBe(false);
  });

  it("fails when the API key or both websocket credentials are missing", async () => {
    const cfg = makeConfig({ apiKey: "", wsToken: "", webhookSecret: "" });
    const report = await runDoctor(context({ cfg }));
    expect(report.checks.find((check) => check.id === "config_keys")?.detail).toMatch(/RECALL_API_KEY.*WS_TOKEN/);
    expect(report.checks.find((check) => check.id === "recall_api")?.status).toBe("fail");
  });

  it("warns without a webhook secret and fails on a malformed one", async () => {
    expect(await statusOf(context({ cfg: makeConfig({ publicUrl: "https://t.example.com" }) }), "webhook_secret")).toBe(
      "warn",
    );
    const bad = makeConfig({ webhookSecret: "secret", publicUrl: "https://t.example.com" });
    expect(await statusOf(context({ cfg: bad }), "webhook_secret")).toBe("fail");
  });

  it("fails when the local receiver or the public URL do not answer", async () => {
    vi.stubGlobal("fetch", answers(["127.0.0.1"]));
    expect(await statusOf(context(), "local_health")).toBe("fail");
    vi.stubGlobal("fetch", answers(["tunnel.example.com"]));
    expect(await statusOf(context(), "public_health")).toBe("fail");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    expect(await statusOf(context(), "local_health")).toBe("fail");
  });

  it("finds the public URL from the daemon state and fails when none is known", async () => {
    const cfg = makeConfig({ publicUrl: "", ngrokDomain: "" });
    expect(await statusOf(context({ cfg }), "public_health")).toBe("fail");
    writeState(stateFile, { publicUrl: "https://state.example.com", pid: 1, startedAt: "2026-12-17T00:00:00Z" });
    const fetchMock = answers();
    vi.stubGlobal("fetch", fetchMock);
    expect(await statusOf(context({ cfg }), "public_health")).toBe("pass");
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain("https://state.example.com/health");
  });

  it("fails when Recall rejects the API key and passes with a read-only GET otherwise", async () => {
    const fetchMock = answers(["recall.ai"]);
    vi.stubGlobal("fetch", fetchMock);
    expect(await statusOf(context(), "recall_api")).toBe("fail");
    const ok = answers();
    vi.stubGlobal("fetch", ok);
    await runDoctor(context());
    const recall = ok.mock.calls.find((call) => String(call[0]).includes("recall.ai"));
    expect(String(recall?.[0])).toBe("https://us-east-1.recall.ai/api/v1/bot/?page_size=1");
    expect(recall?.[1]?.method).toBe("GET");
  });

  it("fails when the service is missing, stopped or cannot be queried", async () => {
    expect(await statusOf(context({ service: service({ installed: false, active: false }) }), "service")).toBe("fail");
    expect(await statusOf(context({ service: service({ active: false, detail: "inactive" }) }), "service")).toBe(
      "fail",
    );
    const broken = { ...service(), status: () => Promise.reject(new Error("no bus")) };
    expect(await statusOf(context({ service: broken }), "service")).toBe("fail");
  });
});

describe("formatReport", () => {
  it("prints one marked line per check", async () => {
    const lines = formatReport(await runDoctor(context({ nodeVersion: "18.0.0" })));
    expect(lines[0]).toMatch(/^FAIL node: Node 18.0.0 is too old/);
    expect(lines.at(-1)).toMatch(/^info assemblyai:/);
    expect(lines).toHaveLength(9);
  });
});
