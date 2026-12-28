import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { clearState, readState, writeState } from "../src/state.ts";

const dir = mkdtempSync(join(tmpdir(), "recall-state-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const STATE = { publicUrl: "https://demo.ngrok.app", pid: 4242, startedAt: "2026-12-17T12:00:00.000Z" };

describe("runtime state", () => {
  it("round-trips through a private file created with a private directory", () => {
    const file = join(dir, "nested", "state.json");
    writeState(file, STATE);
    expect(readState(file)).toEqual(STATE);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ public_url: STATE.publicUrl });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, "nested"))).toEqual(["state.json"]);
  });

  it("returns null for missing or malformed files and clears idempotently", () => {
    const file = join(dir, "bad.json");
    expect(readState(file)).toBeNull();
    writeFileSync(file, "{not json");
    expect(readState(file)).toBeNull();
    writeFileSync(file, JSON.stringify({ public_url: 1 }));
    expect(readState(file)).toBeNull();
    clearState(file);
    clearState(file);
    expect(readdirSync(dir)).not.toContain("bad.json");
  });
});
