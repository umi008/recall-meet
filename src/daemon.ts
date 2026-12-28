import type { Logger } from "pino";
import type { Config } from "./config.ts";
import { startReceiver } from "./receiver.ts";
import { clearState, writeState } from "./state.ts";
import { openTunnel, type Tunnel } from "./tunnel.ts";

export interface DaemonOptions {
  cfg: Config;
  logger: Logger;
  stateFile: string;
  openTunnel?: (cfg: Config) => Promise<Tunnel>;
  startReceiver?: typeof startReceiver;
  now?: () => Date;
  pid?: number;
}

export interface Daemon {
  publicUrl: string;
  stop: () => Promise<void>;
}

/** Starts the receiver and the tunnel, records the runtime state, and returns a handle that stops both. */
export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const { cfg, logger } = opts;
  const receiver = await (opts.startReceiver ?? startReceiver)({
    port: cfg.port,
    host: "127.0.0.1",
    token: cfg.wsToken,
    webhookSecret: cfg.webhookSecret,
    meetingsDir: cfg.meetingsDir,
    logger,
  });
  let tunnel: Tunnel;
  try {
    tunnel = await (opts.openTunnel ?? openTunnel)(cfg);
  } catch (err) {
    logger.error({ provider: cfg.tunnel, status: "error", error: (err as Error).message }, "tunnel_status");
    await receiver.close();
    throw err;
  }
  logger.info({ provider: tunnel.provider, status: "up" }, "tunnel_status");
  writeState(opts.stateFile, {
    publicUrl: tunnel.url,
    pid: opts.pid ?? process.pid,
    startedAt: (opts.now?.() ?? new Date()).toISOString(),
  });
  return {
    publicUrl: tunnel.url,
    stop: async () => {
      clearState(opts.stateFile);
      await tunnel.close();
      logger.info({ provider: tunnel.provider, status: "down" }, "tunnel_status");
      await receiver.close();
    },
  };
}
