import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Config } from "../src/config.ts";
import type { Bot, RecallApi } from "../src/recall.ts";
import type { RunResult, Runner } from "../src/runner.ts";
import { createServer, type ServerDeps } from "../src/server.ts";

export const BOT = "11111111-2222-3333-4444-555555555555";
export const NOW = new Date("2026-12-17T12:00:00.000Z");

const dirs: string[] = [];

export function cleanup(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function makeConfig(overrides: Partial<Config> = {}): Config {
  const meetingsDir = mkdtempSync(join(tmpdir(), "recall-mcp-"));
  dirs.push(meetingsDir);
  return {
    apiKey: "key",
    region: "us-east-1",
    ngrokDomain: "demo.ngrok.app",
    wsToken: "token",
    port: 8787,
    meetingsDir,
    botName: "Notetaker",
    retentionHours: 168,
    joinMessage: "",
    webhookSecret: "",
    logLevel: "info",
    tunnel: "ngrok",
    publicUrl: "",
    ngrokAuthtoken: "",
    ...overrides,
  };
}

export function makeRecall(overrides: Partial<RecallApi> = {}): RecallApi {
  const bot: Bot = { id: BOT };
  return {
    createBot: () => Promise.resolve(bot),
    getBot: () => Promise.resolve(bot),
    leaveCall: () => Promise.resolve(bot),
    sendChatMessage: () => Promise.resolve(),
    deleteMedia: () => Promise.resolve(),
    ...overrides,
  };
}

export async function connect(cfg: Config, deps: Partial<ServerDeps> = {}): Promise<Client> {
  const server = createServer(cfg, {
    recall: makeRecall(),
    now: () => NOW,
    probe: () => Promise.resolve(true),
    download: () => Promise.resolve(),
    state: () => null,
    ...deps,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

export const textOf = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
  (result.content as Array<{ text: string }>)[0].text;

export interface FakeRunner extends Runner {
  calls: string[];
}

export function makeRunner(reply: (command: string) => Partial<RunResult> = () => ({})): FakeRunner {
  const calls: string[] = [];
  return {
    calls,
    run: (command, args) => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      return Promise.resolve({ code: 0, stdout: "", stderr: "", ...reply(line) });
    },
    stream: (command, args) => {
      calls.push(`stream ${[command, ...args].join(" ")}`);
      return Promise.resolve(0);
    },
  };
}
