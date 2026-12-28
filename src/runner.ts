import { execFile, spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Runner {
  run: (command: string, args: string[]) => Promise<RunResult>;
  stream: (command: string, args: string[]) => Promise<number>;
}

/** Runs OS commands without a shell; `run` captures output and never rejects on a non-zero exit. */
export const systemRunner: Runner = {
  run: (command, args) =>
    new Promise((resolve) => {
      execFile(command, args, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout, stderr: error && typeof error.code !== "number" ? error.message : stderr });
      });
    }),
  stream: (command, args) =>
    new Promise((resolve) => {
      const child = spawn(command, args, { stdio: "inherit" });
      child.on("error", () => resolve(1));
      child.on("close", (code) => resolve(code ?? 1));
    }),
};
