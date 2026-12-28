import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LOG_LEVELS } from "./log.ts";

export const CONFIG_FILE = process.env.RECALL_MEET_CONFIG ?? join(homedir(), ".config", "recall-meet", "config.env");

export const STATE_FILE = join(dirname(CONFIG_FILE), "state.json");

export type TunnelProvider = "ngrok" | "manual";

export interface Config {
  apiKey: string;
  region: string;
  ngrokDomain: string;
  wsToken: string;
  port: number;
  meetingsDir: string;
  botName: string;
  retentionHours: number;
  joinMessage: string;
  webhookSecret: string;
  logLevel: string;
  tunnel: TunnelProvider;
  publicUrl: string;
  ngrokAuthtoken: string;
}

export function parseEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

function parseEnvFile(file: string): Record<string, string> {
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, file: string = CONFIG_FILE): Config {
  const vars: Record<string, string | undefined> = { ...parseEnvFile(file), ...env };
  const retention = Number(vars.RETENTION_HOURS);
  return {
    apiKey: vars.RECALL_API_KEY ?? "",
    region: vars.RECALL_REGION ?? "us-east-1",
    ngrokDomain: (vars.NGROK_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/$/, ""),
    wsToken: vars.WS_TOKEN ?? "",
    port: Number(vars.RECEIVER_PORT ?? 8787),
    meetingsDir: (vars.MEETINGS_DIR ?? join(homedir(), "meetings")).replace(/^~(?=\/)/, homedir()),
    botName: vars.BOT_NAME ?? "Notetaker",
    retentionHours: Number.isInteger(retention) && retention > 0 ? retention : 168,
    joinMessage: vars.JOIN_MESSAGE ?? "",
    webhookSecret: vars.RECALL_WEBHOOK_SECRET ?? "",
    tunnel: vars.TUNNEL === "manual" ? "manual" : "ngrok",
    publicUrl: (vars.PUBLIC_URL ?? "").trim().replace(/\/+$/, ""),
    ngrokAuthtoken: vars.NGROK_AUTHTOKEN ?? "",
    logLevel: LOG_LEVELS.find((level) => level === vars.LOG_LEVEL) ?? "info",
  };
}

export function requireConfig(cfg: Config, keys: (keyof Config)[]): void {
  const missing = keys.filter((k) => !cfg[k]);
  if (missing.length) throw new Error(`Missing config in ${CONFIG_FILE}: ${missing.join(", ")}`);
}
