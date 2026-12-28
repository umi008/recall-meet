import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "./config.ts";
import { updateConfigFile } from "./config-file.ts";
import type { Daemon, DaemonOptions } from "./daemon.ts";
import { formatReport, runDoctor } from "./doctor.ts";
import { probe } from "./http.ts";
import { createLogger } from "./log.ts";
import type { Runner } from "./runner.ts";
import { serviceFor, type ServiceManager } from "./service.ts";
import { isWebhookSecret } from "./signature.ts";
import { clearState, readState } from "./state.ts";
import { resolvePublicUrl } from "./tunnel.ts";

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  configFile: string;
  stateFile: string;
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  username: string;
  execPath: string;
  scriptPath: string;
  nodeVersion: string;
  version: string;
  runner: Runner;
  out: (line: string) => void;
  err: (line: string) => void;
  ask: (question: string, secret?: boolean) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  startDaemon: (opts: DaemonOptions) => Promise<Daemon>;
  stopSignal: () => Promise<void>;
}

const OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  json: { type: "boolean" },
  follow: { type: "boolean", short: "f" },
  linger: { type: "boolean" },
  "non-interactive": { type: "boolean" },
  "api-key": { type: "string" },
  region: { type: "string" },
  "webhook-secret": { type: "string" },
  tunnel: { type: "string" },
  "ngrok-authtoken": { type: "string" },
  "ngrok-domain": { type: "string" },
  "public-url": { type: "string" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

const SETUP_FLAGS: Array<[keyof Values, string]> = [
  ["api-key", "RECALL_API_KEY"],
  ["region", "RECALL_REGION"],
  ["webhook-secret", "RECALL_WEBHOOK_SECRET"],
  ["tunnel", "TUNNEL"],
  ["ngrok-authtoken", "NGROK_AUTHTOKEN"],
  ["ngrok-domain", "NGROK_DOMAIN"],
  ["public-url", "PUBLIC_URL"],
];

const USAGE = [
  "Usage: recall-meet <command> [options]",
  "",
  "Commands:",
  "  setup [--non-interactive] [--linger]   Configure, install the service and run doctor",
  "        flags: --api-key --region --webhook-secret --tunnel ngrok|manual",
  "               --ngrok-authtoken --ngrok-domain --public-url",
  "  doctor [--json]                        Check the installation",
  "  daemon                                 Run the receiver and tunnel in the foreground",
  "  start | stop | restart | status        Manage the background service",
  "  logs [-f]                              Show the service logs",
  "  uninstall                              Remove the service (config and meetings are kept)",
  "",
  "Options: -h, --help, -v, --version",
];

class UsageError extends Error {}

/** Builds the recall-meet command line with every side effect injected. */
export function createCli(deps: CliDeps): { run: (argv: string[]) => Promise<number> } {
  const loadCurrent = (): Config => loadConfig(deps.env, deps.configFile);
  const service = (): ServiceManager =>
    serviceFor({
      platform: deps.platform,
      home: deps.home,
      uid: deps.uid,
      username: deps.username,
      execPath: deps.execPath,
      script: deps.scriptPath,
      configFile: deps.configFile,
      runner: deps.runner,
    });

  const doctor = async (cfg: Config, json: boolean): Promise<number> => {
    const report = await runDoctor({
      cfg,
      configFile: deps.configFile,
      stateFile: deps.stateFile,
      service: service(),
      nodeVersion: deps.nodeVersion,
    });
    if (json) deps.out(JSON.stringify(report, null, 2));
    else formatReport(report).forEach(deps.out);
    return report.ok ? 0 : 1;
  };

  const promptValue = async (label: string, current: string, secret = false): Promise<string | undefined> => {
    const shown = secret ? "keep current" : current;
    const answer = (await deps.ask(`${label}${current ? ` [${shown}]` : ""}: `, secret)).trim();
    return answer || undefined;
  };

  const interactiveAnswers = async (current: Config): Promise<Record<string, string | undefined>> => {
    const apiKey = await promptValue("Recall.ai API key", current.apiKey, true);
    const region = await promptValue("Recall.ai region", current.region);
    const webhookSecret = await promptValue("Webhook secret whsec_... (optional)", current.webhookSecret, true);
    const tunnel = await promptValue("Tunnel provider (ngrok or manual)", current.tunnel);
    const answers: Record<string, string | undefined> = {
      RECALL_API_KEY: apiKey,
      RECALL_REGION: region,
      RECALL_WEBHOOK_SECRET: webhookSecret,
      TUNNEL: tunnel,
    };
    if ((tunnel ?? current.tunnel) === "manual") {
      answers.PUBLIC_URL = await promptValue("Public https URL of your tunnel", current.publicUrl);
    } else {
      answers.NGROK_AUTHTOKEN = await promptValue("ngrok authtoken", current.ngrokAuthtoken, true);
      answers.NGROK_DOMAIN = await promptValue("ngrok static domain (optional)", current.ngrokDomain);
    }
    return answers;
  };

  const flagAnswers = (values: Values): Record<string, string | undefined> =>
    Object.fromEntries(SETUP_FLAGS.map(([flag, key]) => [key, (values[flag] as string | undefined) ?? deps.env[key]]));

  const validate = (merged: Config, answers: Record<string, string | undefined>): void => {
    if (answers.TUNNEL && answers.TUNNEL !== "ngrok" && answers.TUNNEL !== "manual")
      throw new UsageError("Tunnel provider must be ngrok or manual");
    if (!merged.apiKey) throw new UsageError("RECALL_API_KEY is required (--api-key)");
    if (merged.webhookSecret && !isWebhookSecret(merged.webhookSecret))
      throw new UsageError("RECALL_WEBHOOK_SECRET must look like whsec_<base64>");
    if (merged.tunnel === "manual" && !/^https?:\/\//.test(merged.publicUrl))
      throw new UsageError("TUNNEL=manual needs PUBLIC_URL starting with http:// or https:// (--public-url)");
    if (merged.tunnel === "ngrok" && !merged.ngrokAuthtoken)
      throw new UsageError("TUNNEL=ngrok needs NGROK_AUTHTOKEN (--ngrok-authtoken)");
  };

  const waitForReceiver = async (port: number): Promise<void> => {
    for (let attempt = 0; attempt < 10; attempt++) {
      if (await probe(`http://127.0.0.1:${port}/health`)) return;
      await deps.sleep(500);
    }
  };

  const waitForPublic = async (cfg: Config): Promise<void> => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const url = resolvePublicUrl(cfg, readState(deps.stateFile));
      if (url && (await probe(`${url}/health`))) return;
      await deps.sleep(500);
    }
  };

  const setup = async (values: Values): Promise<number> => {
    const current = loadCurrent();
    const answers = values["non-interactive"] ? flagAnswers(values) : await interactiveAnswers(current);
    const merged = loadConfig(
      Object.fromEntries(Object.entries(answers).filter((entry): entry is [string, string] => !!entry[1])),
      deps.configFile,
    );
    validate(merged, answers);
    const generated = merged.wsToken ? undefined : randomBytes(24).toString("hex");
    updateConfigFile(deps.configFile, { ...answers, WS_TOKEN: generated });
    deps.out(`Wrote ${deps.configFile} (mode 600)${generated ? " and generated WS_TOKEN" : ""}`);
    const manager = service();
    await manager.install({ linger: values.linger });
    deps.out(`Installed and started the ${manager.name}`);
    const cfg = loadCurrent();
    await waitForReceiver(cfg.port);
    await waitForPublic(cfg);
    return doctor(cfg, false);
  };

  const daemon = async (): Promise<number> => {
    const cfg = loadCurrent();
    if (!cfg.wsToken && !cfg.webhookSecret) {
      deps.err("Missing config: WS_TOKEN or RECALL_WEBHOOK_SECRET. Run: recall-meet setup");
      return 1;
    }
    const logger = createLogger({ level: cfg.logLevel });
    let running: Daemon;
    try {
      running = await deps.startDaemon({ cfg, logger, stateFile: deps.stateFile });
    } catch (err) {
      deps.err(`Daemon failed to start: ${(err as Error).message}`);
      return 1;
    }
    await deps.stopSignal();
    await running.stop();
    return 0;
  };

  const status = async (): Promise<number> => {
    const state = await service().status();
    deps.out(`service: ${state.detail}`);
    const runtime = readState(deps.stateFile);
    if (runtime) {
      deps.out(`public url: ${runtime.publicUrl}`);
      deps.out(`pid: ${runtime.pid}`);
      deps.out(`started: ${runtime.startedAt}`);
    }
    return state.active ? 0 : 1;
  };

  const control = (action: "start" | "stop" | "restart") => async (): Promise<number> => {
    await service()[action]();
    deps.out(`${action} requested`);
    return 0;
  };

  const run = async (argv: string[]): Promise<number> => {
    try {
      const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
      if (values.version) {
        deps.out(deps.version);
        return 0;
      }
      const command = positionals[0];
      if (values.help || !command) {
        USAGE.forEach(deps.out);
        return 0;
      }
      switch (command) {
        case "setup":
          return await setup(values);
        case "doctor":
          return await doctor(loadCurrent(), values.json === true);
        case "daemon":
          return await daemon();
        case "start":
        case "stop":
        case "restart":
          return await control(command)();
        case "status":
          return await status();
        case "logs":
          return await service().logs(values.follow === true);
        case "uninstall":
          await service().uninstall();
          clearState(deps.stateFile);
          deps.out("Service removed. Config and meeting data were kept.");
          return 0;
        default:
          throw new UsageError(`Unknown command: ${command}`);
      }
    } catch (err) {
      deps.err((err as Error).message);
      if (err instanceof UsageError || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
        USAGE.forEach(deps.err);
        return 2;
      }
      return 1;
    }
  };

  return { run };
}
