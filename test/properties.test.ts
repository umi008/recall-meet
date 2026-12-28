import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fc, test } from "@fast-check/vitest";
import { afterAll, describe, expect, it } from "vitest";
import { clock, parseEnvelope, presentNames, type MeetingRecord } from "../src/events.ts";
import { retryDelayMs } from "../src/recall.ts";
import { appendRecord, listMeetings, readJson, readRecords } from "../src/store.ts";

const root = mkdtempSync(join(tmpdir(), "recall-props-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const jsonValue = fc.json().map((s) => JSON.parse(s) as unknown);

describe("parseEnvelope", () => {
  test.prop([fc.string()])("never throws on arbitrary strings", (raw) => {
    expect(() => parseEnvelope(raw)).not.toThrow();
  });

  test.prop([jsonValue])("never throws on arbitrary JSON documents", (value) => {
    expect(() => parseEnvelope(JSON.stringify(value))).not.toThrow();
  });

  test.prop([
    fc.constantFrom("transcript.data", "participant_events.chat_message", "participant_events.join", "other"),
    fc.dictionary(fc.string(), jsonValue),
  ])("never throws on events with arbitrary payloads", (event, payload) => {
    const raw = JSON.stringify({ event, data: { bot: { id: "b1" }, data: payload } });
    expect(() => parseEnvelope(raw)).not.toThrow();
  });
});

describe("clock", () => {
  test.prop([fc.double()])("renders mm:ss or a placeholder", (seconds) => {
    expect(clock(seconds)).toMatch(/^(--:--|\d{2,}:[0-5]\d)$/);
  });

  test.prop([fc.integer({ min: 0, max: 10_000_000 })])("round-trips whole seconds", (seconds) => {
    const [mm, ss] = clock(seconds).split(":").map(Number);
    expect(mm * 60 + ss).toBe(seconds);
  });

  it("uses a placeholder for missing and negative values", () => {
    expect(clock(undefined)).toBe("--:--");
    expect(clock(-1)).toBe("--:--");
  });
});

describe("store", () => {
  test.prop([fc.uuid(), fc.array(jsonValue, { maxLength: 20 })])(
    "appended records read back in order",
    (bot, values) => {
      for (const v of values) appendRecord(root, bot, "transcript", v);
      const page = readRecords(root, bot, "transcript", 0);
      expect(page.items).toEqual(values);
      expect(page.nextCursor).toBe(values.length);
    },
  );

  test.prop([fc.uuid(), fc.array(fc.array(jsonValue, { maxLength: 5 }), { maxLength: 8 })])(
    "cursors only move forward and never replay records",
    (bot, batches) => {
      let cursor = 0;
      const seen: unknown[] = [];
      for (const batch of batches) {
        for (const v of batch) appendRecord(root, bot, "chat", v);
        const page = readRecords(root, bot, "chat", cursor);
        expect(page.nextCursor).toBeGreaterThanOrEqual(cursor);
        seen.push(...page.items);
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(batches.flat());
      expect(readRecords(root, bot, "chat", cursor).items).toEqual([]);
    },
  );

  it("stops at a torn line without losing earlier records", () => {
    const bot = "33333333-2222-3333-4444-555555555555";
    mkdirSync(join(root, bot));
    writeFileSync(join(root, bot, "chat.jsonl"), '{"a":1}\n{"b":\n{"c":3}\n');
    expect(readRecords(root, bot, "chat", 0)).toEqual({ items: [{ a: 1 }], nextCursor: 1 });
  });

  it("treats unreadable json as missing and ignores stray directories when listing", () => {
    const bot = "44444444-2222-3333-4444-555555555555";
    mkdirSync(join(root, bot));
    writeFileSync(join(root, bot, "meta.json"), "{broken");
    mkdirSync(join(root, "not a bot id!"));
    expect(readJson(root, bot, "meta.json")).toBeNull();
    expect(listMeetings(root).map((m) => m.botId)).toContain(bot);
    expect(listMeetings(root).map((m) => m.botId)).not.toContain("not a bot id!");
    expect(listMeetings(join(root, "absent"))).toEqual([]);
  });
});

describe("retryDelayMs", () => {
  test.prop([fc.option(fc.string(), { nil: null }), fc.integer({ min: 0, max: 4_000_000_000_000 })])(
    "stays between zero and two minutes for any header",
    (header, now) => {
      const ms = retryDelayMs(header, now);
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThanOrEqual(120_000);
    },
  );
});

describe("presentNames", () => {
  const rec = (action: MeetingRecord["action"], id: number, speaker: string): MeetingRecord => ({
    action,
    speaker,
    participant_id: id,
    received_at: "t",
  });

  test.prop([fc.array(fc.integer({ min: 1, max: 5 }), { maxLength: 10 })])(
    "nobody is present after everyone who joined has left",
    (ids) => {
      const records = [...ids.map((id) => rec("join", id, `p${id}`)), ...ids.map((id) => rec("leave", id, `p${id}`))];
      expect(presentNames(records)).toEqual([]);
    },
  );

  it("treats an update for an unseen participant as present", () => {
    expect(presentNames([rec("update", 1, "Ana")])).toEqual(["Ana"]);
  });
});
