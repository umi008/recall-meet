import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "../src/fs-util.ts";
import { appendRecord, listMeetings, readJson, readRecords, writeJson } from "../src/store.ts";

const BOT = "11111111-2222-3333-4444-555555555555";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "recall-store-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("store", () => {
  it("returns only records after the cursor and the next cursor", () => {
    appendRecord(root, BOT, "transcript", { text: "a" });
    appendRecord(root, BOT, "transcript", { text: "b" });
    const first = readRecords(root, BOT, "transcript", 0);
    expect(first).toEqual({ items: [{ text: "a" }, { text: "b" }], nextCursor: 2 });

    appendRecord(root, BOT, "transcript", { text: "c" });
    expect(readRecords(root, BOT, "transcript", first.nextCursor)).toEqual({ items: [{ text: "c" }], nextCursor: 3 });
  });

  it("returns an empty page for a meeting without records", () => {
    expect(readRecords(root, BOT, "chat", 0)).toEqual({ items: [], nextCursor: 0 });
  });

  it("rejects bot ids that could escape the meetings directory", () => {
    expect(() => appendRecord(root, "../evil", "chat", {})).toThrow(/invalid bot id/i);
    expect(() => readRecords(root, "a/b", "chat", 0)).toThrow(/invalid bot id/i);
  });

  it("round-trips json files and lists meetings newest first", async () => {
    writeJson(root, BOT, "meta.json", { meeting_url: "https://meet.google.com/x", created_at: "2026-12-17T10:00:00Z" });
    writeJson(root, "22222222-2222-3333-4444-555555555555", "meta.json", { created_at: "2026-12-17T11:00:00Z" });
    expect(readJson(root, BOT, "meta.json")).toMatchObject({ meeting_url: "https://meet.google.com/x" });
    expect(readJson(root, BOT, "missing.json")).toBeNull();
    expect(listMeetings(root).map((m) => m.botId)).toEqual(["22222222-2222-3333-4444-555555555555", BOT]);
  });
});

const mode = (path: string) => statSync(path).mode & 0o777;

describe("file modes and atomic writes", () => {
  it("creates meeting directories 0700 and record files 0600", () => {
    appendRecord(root, BOT, "chat", { text: "a" });
    writeJson(root, BOT, "status.json", { connected: true });
    expect(mode(join(root, BOT))).toBe(0o700);
    expect(mode(join(root, BOT, "chat.jsonl"))).toBe(0o600);
    expect(mode(join(root, BOT, "status.json"))).toBe(0o600);
  });

  it("replaces a loose-permission file with a private one and leaves no temp files", () => {
    const dir = join(root, BOT);
    mkdirSync(dir);
    writeFileSync(join(dir, "meta.json"), "old", { mode: 0o644 });
    writeJson(root, BOT, "meta.json", { fresh: true });
    expect(readJson(root, BOT, "meta.json")).toEqual({ fresh: true });
    expect(mode(join(dir, "meta.json"))).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["meta.json"]);
  });

  it("removes the temp file and keeps the target when the rename fails", () => {
    const target = join(root, "target");
    mkdirSync(join(target, "child"), { recursive: true });
    expect(() => writeFileAtomic(target, "x")).toThrow();
    expect(readdirSync(root)).toEqual(["target"]);
  });

  it("surfaces write errors without leaving temp files", () => {
    expect(() => writeFileAtomic(join(root, "missing", "file"), "x")).toThrow();
    expect(readdirSync(root)).toEqual([]);
  });
});
