import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./fs-util.ts";
import type { Runner } from "./runner.ts";

export const SYSTEMD_UNIT = "recall-meet.service";
export const LAUNCHD_LABEL = "dev.recallmeet.agent";

export interface ServiceContext {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  username: string;
  execPath: string;
  script: string;
  configFile: string;
  runner: Runner;
}

export interface ServiceStatus {
  installed: boolean;
  active: boolean;
  detail: string;
}

export interface InstallOptions {
  linger?: boolean;
}

export interface ServiceManager {
  name: string;
  install: (opts?: InstallOptions) => Promise<void>;
  uninstall: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  restart: () => Promise<void>;
  status: () => Promise<ServiceStatus>;
  logs: (follow: boolean) => Promise<number>;
}

const systemdQuote = (value: string): string => {
  const escaped = value.replaceAll("%", "%%");
  return /[\s"'\\]/.test(value) ? JSON.stringify(escaped) : escaped;
};

const xmlEscape = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Renders the systemd user unit with absolute paths and hardening directives. */
export function systemdUnitText(ctx: Pick<ServiceContext, "execPath" | "script" | "configFile">): string {
  return [
    "[Unit]",
    "Description=recall-meet daemon (Recall.ai websocket receiver and tunnel)",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `Environment=${systemdQuote(`RECALL_MEET_CONFIG=${ctx.configFile}`)}`,
    `ExecStart=${systemdQuote(ctx.execPath)} ${systemdQuote(ctx.script)} daemon`,
    "Restart=always",
    "RestartSec=2",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** Renders the macOS LaunchAgent property list. */
export function launchdPlistText(ctx: Pick<ServiceContext, "execPath" | "script" | "configFile" | "home">): string {
  const str = (value: string) => `<string>${xmlEscape(value)}</string>`;
  const log = join(ctx.home, "Library", "Logs", "recall-meet.log");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>${str(LAUNCHD_LABEL)}`,
    `  <key>ProgramArguments</key><array>${str(ctx.execPath)}${str(ctx.script)}${str("daemon")}</array>`,
    `  <key>EnvironmentVariables</key><dict><key>RECALL_MEET_CONFIG</key>${str(ctx.configFile)}</dict>`,
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "  <key>Umask</key><integer>63</integer>",
    `  <key>StandardOutPath</key>${str(log)}`,
    `  <key>StandardErrorPath</key>${str(log)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function writeDefinition(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, content);
}

async function must(ctx: ServiceContext, command: string, args: string[]): Promise<void> {
  const result = await ctx.runner.run(command, args);
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  }
}

function systemdService(ctx: ServiceContext): ServiceManager {
  const unitFile = join(ctx.home, ".config", "systemd", "user", SYSTEMD_UNIT);
  const ctl = (...args: string[]) => must(ctx, "systemctl", ["--user", ...args]);
  return {
    name: "systemd user service",
    install: async (opts = {}) => {
      writeDefinition(unitFile, systemdUnitText(ctx));
      await ctl("daemon-reload");
      await ctl("enable", "--now", SYSTEMD_UNIT);
      if (opts.linger) await must(ctx, "loginctl", ["enable-linger", ctx.username]);
    },
    uninstall: async () => {
      await ctx.runner.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
      rmSync(unitFile, { force: true });
      await ctl("daemon-reload");
    },
    start: () => ctl("start", SYSTEMD_UNIT),
    stop: () => ctl("stop", SYSTEMD_UNIT),
    restart: () => ctl("restart", SYSTEMD_UNIT),
    status: async () => {
      const active = await ctx.runner.run("systemctl", ["--user", "is-active", SYSTEMD_UNIT]);
      const enabled = await ctx.runner.run("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT]);
      const state = active.stdout.trim() || "unknown";
      return {
        installed: enabled.code === 0 || active.code === 0,
        active: active.code === 0,
        detail: `${state}, ${enabled.stdout.trim() || "not enabled"}`,
      };
    },
    logs: (follow) =>
      ctx.runner.stream("journalctl", [
        "--user",
        "-u",
        SYSTEMD_UNIT,
        "-n",
        "200",
        "--no-pager",
        ...(follow ? ["-f"] : []),
      ]),
  };
}

function launchdService(ctx: ServiceContext): ServiceManager {
  const plistFile = join(ctx.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  const logFile = join(ctx.home, "Library", "Logs", "recall-meet.log");
  const domain = `gui/${ctx.uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const ctl = (...args: string[]) => must(ctx, "launchctl", args);
  const loaded = async () => (await ctx.runner.run("launchctl", ["print", target])).code === 0;
  return {
    name: "launchd LaunchAgent",
    install: async () => {
      writeDefinition(plistFile, launchdPlistText(ctx));
      await ctx.runner.run("launchctl", ["bootout", target]);
      await ctl("bootstrap", domain, plistFile);
      await ctl("kickstart", "-k", target);
    },
    uninstall: async () => {
      await ctx.runner.run("launchctl", ["bootout", target]);
      rmSync(plistFile, { force: true });
    },
    start: async () => {
      if (!(await loaded())) await ctl("bootstrap", domain, plistFile);
      await ctl("kickstart", target);
    },
    stop: () => ctl("bootout", target),
    restart: async () => {
      if (!(await loaded())) await ctl("bootstrap", domain, plistFile);
      await ctl("kickstart", "-k", target);
    },
    status: async () => {
      const printed = await ctx.runner.run("launchctl", ["print", target]);
      const running = /state = running/.test(printed.stdout);
      return { installed: printed.code === 0, active: running, detail: running ? "running" : "not running" };
    },
    logs: (follow) => ctx.runner.stream("tail", ["-n", "200", ...(follow ? ["-f"] : []), logFile]),
  };
}

/** Picks the service manager for the platform: systemd user units on Linux, a LaunchAgent on macOS. */
export function serviceFor(ctx: ServiceContext): ServiceManager {
  if (ctx.platform === "linux") return systemdService(ctx);
  if (ctx.platform === "darwin") return launchdService(ctx);
  throw new Error(`Service management is not supported on ${ctx.platform}; on Windows use WSL2.`);
}
