#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { createCli } from "./cli-app.ts";
import { CONFIG_FILE, STATE_FILE } from "./config.ts";
import { startDaemon } from "./daemon.ts";
import { createPrompter, type Prompter } from "./prompt.ts";
import { systemRunner } from "./runner.ts";
import { readVersion } from "./version.ts";

if (process.argv[2] === "daemon") process.umask(0o077);

let prompter: Prompter | undefined;
const cli = createCli({
  env: process.env,
  configFile: CONFIG_FILE,
  stateFile: STATE_FILE,
  platform: process.platform,
  home: homedir(),
  uid: process.getuid?.() ?? 0,
  username: userInfo().username,
  execPath: process.execPath,
  scriptPath: realpathSync(process.argv[1]),
  nodeVersion: process.versions.node,
  version: readVersion(),
  runner: systemRunner,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  ask: (question, secret) => (prompter ??= createPrompter(process.stdin, process.stdout)).ask(question, secret),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  startDaemon,
  stopSignal: () =>
    new Promise((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    }),
});

const code = await cli.run(process.argv.slice(2));
prompter?.close();
process.exit(code);
