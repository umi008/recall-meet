import { fc, test } from "@fast-check/vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseEnv } from "../src/config.ts";
import { updateConfigFile } from "../src/config-file.ts";

const root = mkdtempSync(join(tmpdir(), "recall-cfgfile-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(root, `case-${n++}`, "config.env");
const mode = (path: string) => statSync(path).mode & 0o777;

describe("updateConfigFile", () => {
  it("creates a 0600 file inside a 0700 directory", () => {
    const file = fresh();
    updateConfigFile(file, { RECALL_API_KEY: "k", WS_TOKEN: "t" });
    expect(readFileSync(file, "utf8")).toBe("RECALL_API_KEY=k\nWS_TOKEN=t\n");
    expect(mode(file)).toBe(0o600);
    expect(mode(join(file, ".."))).toBe(0o700);
  });

  it("keeps unknown keys, comments and order, and tightens loose modes", () => {
    const file = fresh();
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o755 });
    writeFileSync(file, "# mine\nBOT_NAME=Scribe\nRECALL_API_KEY=old\nCUSTOM_FLAG=1\n", { mode: 0o644 });
    chmodSync(join(file, ".."), 0o755);
    updateConfigFile(file, { RECALL_API_KEY: "new", TUNNEL: "manual" });
    expect(readFileSync(file, "utf8")).toBe(
      "# mine\nBOT_NAME=Scribe\nRECALL_API_KEY=new\nCUSTOM_FLAG=1\nTUNNEL=manual\n",
    );
    expect(mode(file)).toBe(0o600);
    expect(mode(join(file, ".."))).toBe(0o700);
  });

  it("skips empty updates, is idempotent and leaves no temp files", () => {
    const file = fresh();
    updateConfigFile(file, { A: "1", B: undefined, C: "" });
    const first = readFileSync(file, "utf8");
    updateConfigFile(file, { A: "1", B: undefined, C: "" });
    expect(readFileSync(file, "utf8")).toBe(first);
    expect(first).toBe("A=1\n");
    expect(readdirSync(join(file, ".."))).toEqual(["config.env"]);
  });

  it("rejects multi-line values without touching the file", () => {
    const file = fresh();
    updateConfigFile(file, { A: "1" });
    expect(() => updateConfigFile(file, { A: "x\nINJECTED=1" })).toThrow(/single line/);
    expect(readFileSync(file, "utf8")).toBe("A=1\n");
  });

  test.prop([
    fc.dictionary(fc.stringMatching(/^[A-Z][A-Z0-9_]{0,10}$/), fc.stringMatching(/^[A-Za-z0-9_./:@-]{1,20}$/)),
    fc.dictionary(fc.stringMatching(/^[A-Z][A-Z0-9_]{0,10}$/), fc.stringMatching(/^[A-Za-z0-9_./:@-]{1,20}$/)),
  ])("merges every update, keeps every other key and is idempotent", (existing, updates) => {
    const file = fresh();
    updateConfigFile(file, existing);
    updateConfigFile(file, updates);
    const once = readFileSync(file, "utf8");
    expect(parseEnv(once)).toEqual({ ...existing, ...updates });
    updateConfigFile(file, updates);
    expect(readFileSync(file, "utf8")).toBe(once);
  });
});
