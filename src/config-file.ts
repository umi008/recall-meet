import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "./fs-util.ts";

const KEY_LINE = /^\s*([A-Z0-9_]+)\s*=/;

/** Merges updates into an env file in place, preserving unknown keys and comments, with 0600 in a 0700 dir. */
export function updateConfigFile(file: string, updates: Record<string, string | undefined>): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  if (lines.at(-1) === "") lines.pop();
  const pending = new Map(Object.entries(updates).filter((entry): entry is [string, string] => !!entry[1]));
  for (const [key, value] of pending) {
    if (/[\r\n]/.test(value)) throw new Error(`Value for ${key} must be a single line`);
  }
  const merged = lines.map((line) => {
    const key = KEY_LINE.exec(line)?.[1];
    const value = key === undefined ? undefined : pending.get(key);
    if (key === undefined || value === undefined) return line;
    pending.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of pending) merged.push(`${key}=${value}`);
  writeFileAtomic(file, `${merged.join("\n")}\n`);
}
