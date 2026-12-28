import { readFileSync } from "node:fs";
import { z } from "zod";

/** Reads the package version from package.json. */
export function readVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return z.object({ version: z.string() }).parse(JSON.parse(raw)).version;
}
