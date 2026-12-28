import { describe, expect, it } from "vitest";
import { formatChat, formatTranscript, parseEnvelope } from "../src/events.ts";

const bot = { id: "11111111-2222-3333-4444-555555555555", metadata: {} };
const participant = { id: 7, name: "Ana", is_host: true, platform: "google_meet", extra_data: null };

describe("parseEnvelope", () => {
  it("normalizes transcript.data into one utterance", () => {
    const raw = JSON.stringify({
      event: "transcript.data",
      data: {
        bot,
        data: {
          participant,
          language_code: "es",
          words: [
            { text: "Hola", start_timestamp: { relative: 65.2 }, end_timestamp: { relative: 65.6 } },
            { text: "equipo", start_timestamp: { relative: 65.7 }, end_timestamp: null },
          ],
        },
      },
    });
    const parsed = parseEnvelope(raw);
    expect(parsed).toMatchObject({
      botId: bot.id,
      kind: "transcript",
      record: { speaker: "Ana", text: "Hola equipo", start: 65.2, language: "es" },
    });
    expect(typeof parsed?.record.received_at).toBe("string");
  });

  it("normalizes participant_events.chat_message", () => {
    const raw = JSON.stringify({
      event: "participant_events.chat_message",
      data: {
        bot,
        data: {
          participant,
          timestamp: { absolute: "2026-12-17T18:00:00Z", relative: 12.5 },
          data: { text: "link: https://x.dev", to: "everyone" },
        },
      },
    });
    expect(parseEnvelope(raw)).toMatchObject({
      botId: bot.id,
      kind: "chat",
      record: { speaker: "Ana", text: "link: https://x.dev", to: "everyone", at: "2026-12-17T18:00:00Z", start: 12.5 },
    });
  });

  it("normalizes participant join and leave", () => {
    for (const action of ["join", "leave"] as const) {
      const raw = JSON.stringify({
        event: `participant_events.${action}`,
        data: { bot, data: { participant, timestamp: { absolute: "2026-12-17T18:01:00Z", relative: 3 }, data: null } },
      });
      expect(parseEnvelope(raw)).toMatchObject({
        botId: bot.id,
        kind: "participants",
        record: { action, speaker: "Ana", at: "2026-12-17T18:01:00Z" },
      });
    }
  });

  it("ignores invalid JSON, unknown events, missing bot ids and empty utterances", () => {
    expect(parseEnvelope("not json")).toBeNull();
    expect(parseEnvelope(JSON.stringify({ event: "audio_mixed_raw.data", data: { bot } }))).toBeNull();
    expect(parseEnvelope(JSON.stringify({ event: "transcript.data", data: { data: { words: [] } } }))).toBeNull();
    expect(
      parseEnvelope(JSON.stringify({ event: "transcript.data", data: { bot, data: { participant, words: [] } } })),
    ).toBeNull();
  });

  it("uses 'Unknown' when the participant has no name", () => {
    const raw = JSON.stringify({
      event: "transcript.data",
      data: {
        bot,
        data: { participant: { id: 1, name: null }, words: [{ text: "hi", start_timestamp: { relative: 0 } }] },
      },
    });
    expect(parseEnvelope(raw)?.record.speaker).toBe("Unknown");
  });
});

describe("formatters", () => {
  it("formats transcript lines with mm:ss offsets", () => {
    expect(
      formatTranscript([
        { speaker: "Ana", text: "Hola", start: 65.2 },
        { speaker: "Luis", text: "Qué tal", start: 3725 },
      ]),
    ).toBe("[01:05] Ana: Hola\n[62:05] Luis: Qué tal");
  });

  it("formats chat lines", () => {
    expect(formatChat([{ speaker: "Ana", text: "hola", start: 12.5, to: "everyone" }])).toBe("[00:12] Ana: hola");
  });
});

describe("participant_events.update", () => {
  it("normalizes a rename with the participant id", () => {
    const raw = JSON.stringify({
      event: "participant_events.update",
      data: {
        bot,
        data: {
          participant: { ...participant, name: "Ana R" },
          timestamp: { absolute: "2026-12-17T10:00:00Z", relative: 12 },
        },
      },
    });
    expect(parseEnvelope(raw)).toMatchObject({
      kind: "participants",
      record: { action: "update", speaker: "Ana R", participant_id: 7, start: 12 },
    });
  });
});
