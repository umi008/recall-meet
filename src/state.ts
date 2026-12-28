import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./fs-util.ts";

const stateSchema = z.object({ public_url: z.string(), pid: z.number(), started_at: z.string() });

export interface RuntimeState {
  publicUrl: string;
  pid: number;
  startedAt: string;
}

/** Writes the daemon runtime state atomically with owner-only permissions. */
export function writeState(file: string, state: RuntimeState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const body = { public_url: state.publicUrl, pid: state.pid, started_at: state.startedAt };
  writeFileAtomic(file, `${JSON.stringify(body, null, 2)}\n`);
}

/** Reads the daemon runtime state, or null when it is missing or malformed. */
export function readState(file: string): RuntimeState | null {
  try {
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success) return null;
    return { publicUrl: parsed.data.public_url, pid: parsed.data.pid, startedAt: parsed.data.started_at };
  } catch {
    return null;
  }
}

/** Removes the daemon runtime state. */
export function clearState(file: string): void {
  rmSync(file, { force: true });
}
