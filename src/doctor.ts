import { existsSync, statSync } from "node:fs";
import type { Config } from "./config.ts";
import { probe } from "./http.ts";
import { RecallClient } from "./recall.ts";
import type { ServiceManager } from "./service.ts";
import { isWebhookSecret } from "./signature.ts";
import { readState } from "./state.ts";
import { resolvePublicUrl } from "./tunnel.ts";

export type CheckStatus = "pass" | "fail" | "warn" | "info";

export interface Check {
  id: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: Check[];
}

export interface DoctorContext {
  cfg: Config;
  configFile: string;
  stateFile: string;
  service: ServiceManager;
  nodeVersion: string;
}

const MIN_NODE_MAJOR = 22;

const check = (id: string, status: CheckStatus, detail: string): Check => ({ id, status, detail });

function nodeCheck(version: string): Check {
  const major = Number(version.split(".")[0]);
  return major >= MIN_NODE_MAJOR
    ? check("node", "pass", `Node ${version}`)
    : check("node", "fail", `Node ${version} is too old; Node ${MIN_NODE_MAJOR} or newer is required`);
}

function configCheck(ctx: DoctorContext): Check {
  if (!existsSync(ctx.configFile)) return check("config_file", "fail", `${ctx.configFile} does not exist`);
  const mode = statSync(ctx.configFile).mode & 0o777;
  const octal = mode.toString(8).padStart(3, "0");
  return mode & 0o077
    ? check("config_file", "fail", `${ctx.configFile} has mode ${octal}; run: chmod 600 ${ctx.configFile}`)
    : check("config_file", "pass", `${ctx.configFile} has mode ${octal}`);
}

function keysCheck(cfg: Config): Check {
  const missing = [
    ...(cfg.apiKey ? [] : ["RECALL_API_KEY"]),
    ...(cfg.wsToken || cfg.webhookSecret ? [] : ["WS_TOKEN or RECALL_WEBHOOK_SECRET"]),
  ];
  return missing.length
    ? check("config_keys", "fail", `Missing: ${missing.join(", ")}`)
    : check("config_keys", "pass", "Required keys are set");
}

function secretCheck(secret: string): Check {
  if (!secret) {
    return check("webhook_secret", "warn", "RECALL_WEBHOOK_SECRET is not set; the websocket uses the ?token= fallback");
  }
  return isWebhookSecret(secret)
    ? check("webhook_secret", "pass", "Webhook secret format is valid")
    : check("webhook_secret", "fail", "RECALL_WEBHOOK_SECRET must look like whsec_<base64>");
}

async function recallCheck(cfg: Config): Promise<Check> {
  if (!cfg.apiKey) return check("recall_api", "fail", "No API key to test");
  try {
    await new RecallClient(cfg).checkAuth();
    return check("recall_api", "pass", `Recall API key accepted in ${cfg.region}`);
  } catch (err) {
    return check("recall_api", "fail", (err as Error).message);
  }
}

async function publicCheck(ctx: DoctorContext): Promise<Check> {
  const url = resolvePublicUrl(ctx.cfg, readState(ctx.stateFile));
  if (!url) return check("public_health", "fail", "No public URL known; start the daemon or set PUBLIC_URL");
  return (await probe(`${url}/health`))
    ? check("public_health", "pass", `${url}/health answered`)
    : check("public_health", "fail", `${url}/health did not answer`);
}

async function serviceCheck(service: ServiceManager): Promise<Check> {
  try {
    const status = await service.status();
    if (!status.installed) return check("service", "fail", `${service.name} is not installed; run: recall-meet setup`);
    return status.active
      ? check("service", "pass", `${service.name}: ${status.detail}`)
      : check("service", "fail", `${service.name} is not running (${status.detail}); run: recall-meet start`);
  } catch (err) {
    return check("service", "fail", (err as Error).message);
  }
}

/** Runs every diagnostic check and reports whether any of them failed. */
export async function runDoctor(ctx: DoctorContext): Promise<DoctorReport> {
  const local = (await probe(`http://127.0.0.1:${ctx.cfg.port}/health`))
    ? check("local_health", "pass", `Receiver answered on 127.0.0.1:${ctx.cfg.port}`)
    : check("local_health", "fail", `No receiver on 127.0.0.1:${ctx.cfg.port}; run: recall-meet start`);
  const checks = [
    nodeCheck(ctx.nodeVersion),
    configCheck(ctx),
    keysCheck(ctx.cfg),
    secretCheck(ctx.cfg.webhookSecret),
    local,
    await publicCheck(ctx),
    await recallCheck(ctx.cfg),
    await serviceCheck(ctx.service),
    check(
      "assemblyai",
      "info",
      "The AssemblyAI key for realtime transcription lives in the Recall dashboard (Transcription), not in this config",
    ),
  ];
  return { ok: checks.every((item) => item.status !== "fail"), checks };
}

/** Formats a doctor report as one line per check. */
export function formatReport(report: DoctorReport): string[] {
  const marks: Record<CheckStatus, string> = { pass: "ok  ", fail: "FAIL", warn: "warn", info: "info" };
  return report.checks.map((item) => `${marks[item.status]} ${item.id}: ${item.detail}`);
}
