import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.ts";
import type { Bot } from "../src/recall.ts";
import { appendRecord, readJson, writeJson } from "../src/store.ts";
import { BOT, cleanup, connect, makeConfig, makeRecall, NOW, textOf } from "./support.ts";

let cfg: Config;
let client: Client;

beforeEach(async () => {
  cfg = makeConfig();
  client = await connect(cfg);
});
afterEach(cleanup);

const seed = () => {
  appendRecord(cfg.meetingsDir, BOT, "transcript", { speaker: "Ana", text: "Hola equipo", start: 65.2 });
  appendRecord(cfg.meetingsDir, BOT, "transcript", { speaker: "Bo", text: "Hi", start: 70 });
  appendRecord(cfg.meetingsDir, BOT, "chat", { speaker: "Ana", text: "link", to: "everyone", start: 80 });
  writeJson(cfg.meetingsDir, BOT, "meta.json", { created_at: "2026-12-17T10:00:00Z", meeting_url: "https://x.test/m" });
};

describe("server surface", () => {
  it("declares instructions, tools, resource templates and prompts", async () => {
    expect(client.getServerVersion()?.version).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
    expect(client.getInstructions()).toContain("join_meeting");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "delete_recording",
      "get_chat",
      "get_transcript",
      "join_meeting",
      "leave_meeting",
      "list_meetings",
      "meeting_status",
      "save_recording",
      "send_chat_message",
    ]);
    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations).toBeDefined();
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName.get_transcript).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    expect(byName.delete_recording).toMatchObject({ destructiveHint: true, idempotentHint: true, openWorldHint: true });
    expect(byName.send_chat_message).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(byName.leave_meeting).toMatchObject({ destructiveHint: true, idempotentHint: true, openWorldHint: true });
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
      "meeting://{bot_id}/chat",
      "meeting://{bot_id}/transcript",
    ]);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["follow_meeting", "summarize_meeting"]);
  });
});

describe("join_meeting", () => {
  it("creates a bot, stores meta and returns structured output", async () => {
    let seen: unknown;
    client = await connect(cfg, {
      recall: makeRecall({
        createBot: (opts) => {
          seen = opts;
          return Promise.resolve({ id: BOT });
        },
      }),
    });
    const res = await client.callTool({
      name: "join_meeting",
      arguments: { meeting_url: "https://meet.google.com/a" },
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ bot_id: BOT, transcription: "realtime" });
    expect(seen).toMatchObject({ botName: "Notetaker", wsUrl: "wss://demo.ngrok.app/ws/?token=token" });
    expect(readJson(cfg.meetingsDir, BOT, "meta.json")).toMatchObject({
      bot_id: BOT,
      created_at: NOW.toISOString(),
    });
  });

  it("fails clearly when config, receiver or tunnel are missing", async () => {
    const noKey = await connect(makeConfig({ apiKey: "" }));
    expect(
      textOf(await noKey.callTool({ name: "join_meeting", arguments: { meeting_url: "https://m.test/a" } })),
    ).toMatch(/Missing config.*apiKey/);
    const noReceiver = await connect(cfg, { probe: () => Promise.resolve(false) });
    const res = await noReceiver.callTool({ name: "join_meeting", arguments: { meeting_url: "https://m.test/a" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/receiver is not running/);
    let calls = 0;
    const noTunnel = await connect(cfg, { probe: () => Promise.resolve(++calls === 1) });
    expect(
      textOf(await noTunnel.callTool({ name: "join_meeting", arguments: { meeting_url: "https://m.test/a" } })),
    ).toMatch(/Tunnel .* not reachable/);
  });

  it("builds the websocket URL from PUBLIC_URL, then daemon state, then NGROK_DOMAIN", async () => {
    const seen: string[] = [];
    const recall = makeRecall({
      createBot: (opts) => {
        seen.push(opts.wsUrl);
        return Promise.resolve({ id: BOT });
      },
    });
    const state = { publicUrl: "https://state.example.com", pid: 1, startedAt: "2026-12-17T00:00:00.000Z" };
    const join = async (config: Config, stateValue: typeof state | null) =>
      (await connect(config, { recall, state: () => stateValue })).callTool({
        name: "join_meeting",
        arguments: { meeting_url: "https://m.test/a" },
      });
    await join(makeConfig({ publicUrl: "https://public.example.com" }), state);
    await join(makeConfig(), state);
    await join(makeConfig(), null);
    expect(seen).toEqual([
      "wss://public.example.com/ws/?token=token",
      "wss://state.example.com/ws/?token=token",
      "wss://demo.ngrok.app/ws/?token=token",
    ]);
  });

  it("probes the resolved public URL and explains when none is configured", async () => {
    const probed: string[] = [];
    const cfg2 = makeConfig({ publicUrl: "https://public.example.com" });
    await (
      await connect(cfg2, { probe: (url) => Promise.resolve(probed.push(url) > 0) })
    ).callTool({ name: "join_meeting", arguments: { meeting_url: "https://m.test/a" } });
    expect(probed).toEqual(["http://127.0.0.1:8787/health", "https://public.example.com/health"]);
    const none = await connect(makeConfig({ ngrokDomain: "" }));
    const res = await none.callTool({ name: "join_meeting", arguments: { meeting_url: "https://m.test/a" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/No public URL.*recall-meet setup/);
  });

  it("reports Recall failures as tool errors", async () => {
    client = await connect(cfg, {
      recall: makeRecall({ createBot: () => Promise.reject(new Error("boom")) }),
    });
    const res = await client.callTool({ name: "join_meeting", arguments: { meeting_url: "https://m.test/a" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe("Create bot failed: boom");
  });
});

describe("join_meeting options", () => {
  const join = (args: Record<string, unknown>) =>
    client.callTool({ name: "join_meeting", arguments: { meeting_url: "https://m.test/a", ...args } });

  it("passes retention and the optional join notice to Recall", async () => {
    let seen: unknown;
    const recall = makeRecall({
      createBot: (opts) => {
        seen = opts;
        return Promise.resolve({ id: BOT });
      },
    });
    client = await connect(makeConfig({ retentionHours: 24, joinMessage: "Recording notes" }), { recall });
    await join({});
    expect(seen).toMatchObject({ retentionHours: 24, joinMessage: "Recording notes" });
    client = await connect(cfg, { recall });
    await join({});
    expect(seen).toMatchObject({ joinMessage: undefined });
  });

  it("schedules a bot when join_at is more than 10 minutes ahead", async () => {
    let seen: unknown;
    client = await connect(cfg, {
      recall: makeRecall({
        createBot: (opts) => {
          seen = opts;
          return Promise.resolve({ id: BOT });
        },
      }),
    });
    const res = await join({ join_at: "2026-12-17T13:00:00.000Z" });
    expect(seen).toMatchObject({ joinAt: "2026-12-17T13:00:00.000Z" });
    expect(res.structuredContent).toMatchObject({ join_at: "2026-12-17T13:00:00.000Z" });
    expect(readJson(cfg.meetingsDir, BOT, "meta.json")).toMatchObject({ join_at: "2026-12-17T13:00:00.000Z" });
  });

  it("rejects a join_at that is too close or in the past", async () => {
    const soon = await join({ join_at: "2026-12-17T12:05:00.000Z" });
    expect(soon.isError).toBe(true);
    expect(textOf(soon)).toMatch(/more than 10 minutes/);
    expect((await join({ join_at: "2026-12-17T11:00:00.000Z" })).isError).toBe(true);
  });
});

describe("send_chat_message", () => {
  it("sends the message to everyone by default", async () => {
    let seen: unknown[] = [];
    client = await connect(cfg, {
      recall: makeRecall({
        sendChatMessage: (id, opts) => {
          seen = [id, opts];
          return Promise.resolve();
        },
      }),
    });
    const res = await client.callTool({ name: "send_chat_message", arguments: { bot_id: BOT, message: "hi" } });
    expect(seen).toEqual([BOT, { message: "hi", to: undefined, pin: undefined }]);
    expect(res.structuredContent).toEqual({ bot_id: BOT, sent: true, to: "everyone" });
  });

  it("validates the message and surfaces Recall errors", async () => {
    for (const message of ["", "x".repeat(4097)]) {
      const invalid = await client.callTool({ name: "send_chat_message", arguments: { bot_id: BOT, message } });
      expect(invalid.isError).toBe(true);
    }
    client = await connect(cfg, { recall: makeRecall({ sendChatMessage: () => Promise.reject(new Error("409")) }) });
    const res = await client.callTool({ name: "send_chat_message", arguments: { bot_id: BOT, message: "hi" } });
    expect(res.isError).toBe(true);
  });
});

describe("delete_recording", () => {
  it("deletes media on Recall and records it locally", async () => {
    seed();
    let deleted = "";
    client = await connect(cfg, {
      recall: makeRecall({
        deleteMedia: (id) => {
          deleted = id;
          return Promise.resolve();
        },
      }),
    });
    const res = await client.callTool({ name: "delete_recording", arguments: { bot_id: BOT } });
    expect(deleted).toBe(BOT);
    expect(res.structuredContent).toEqual({ bot_id: BOT, deleted: true });
    expect(readJson(cfg.meetingsDir, BOT, "meta.json")).toMatchObject({
      meeting_url: "https://x.test/m",
      media_deleted_at: NOW.toISOString(),
    });
  });

  it("reports Recall errors without touching local files", async () => {
    seed();
    client = await connect(cfg, { recall: makeRecall({ deleteMedia: () => Promise.reject(new Error("409")) }) });
    const res = await client.callTool({ name: "delete_recording", arguments: { bot_id: BOT } });
    expect(res.isError).toBe(true);
    expect(readJson(cfg.meetingsDir, BOT, "meta.json")).not.toHaveProperty("media_deleted_at");
  });
});

describe("participants", () => {
  it("follows renames through participant updates", async () => {
    const rows = [
      { speaker: "Ana", action: "join", participant_id: 7, start: 1 },
      { speaker: "Bo", action: "join", participant_id: 8, start: 2 },
      { speaker: "Ana R", action: "update", participant_id: 7, start: 3 },
      { speaker: "Bo", action: "leave", participant_id: 8, start: 4 },
    ];
    for (const r of rows) appendRecord(cfg.meetingsDir, BOT, "participants", r);
    const res = await client.callTool({ name: "meeting_status", arguments: { bot_id: BOT } });
    expect(res.structuredContent).toMatchObject({ in_call: ["Ana R"] });
    expect(textOf(res)).toContain("Ana R updated their details");
  });
});

describe("reading tools", () => {
  it("returns transcript lines with a cursor and stream health", async () => {
    seed();
    const first = await client.callTool({ name: "get_transcript", arguments: { bot_id: BOT, max_lines: 1 } });
    expect(first.structuredContent).toMatchObject({
      lines: [{ speaker: "Bo", text: "Hi", start: 70 }],
      next_cursor: 2,
      omitted: 1,
    });
    expect(textOf(first)).toContain("next_cursor=2");
    const next = await client.callTool({ name: "get_transcript", arguments: { bot_id: BOT, cursor: 2 } });
    expect(next.structuredContent).toMatchObject({ lines: [], next_cursor: 2 });
    expect(textOf(next)).toContain("(no new transcript lines)");
  });

  it("describes a closed or live stream", async () => {
    seed();
    writeJson(cfg.meetingsDir, BOT, "status.json", { connected: false, disconnected_at: "t" });
    expect(textOf(await client.callTool({ name: "get_transcript", arguments: { bot_id: BOT } }))).toContain(
      "Live stream closed at t",
    );
    writeJson(cfg.meetingsDir, BOT, "status.json", { connected: true, last_event_at: "u" });
    expect(textOf(await client.callTool({ name: "get_transcript", arguments: { bot_id: BOT } }))).toContain(
      "connected, last event u",
    );
  });

  it("returns chat messages", async () => {
    seed();
    const res = await client.callTool({ name: "get_chat", arguments: { bot_id: BOT } });
    expect(res.structuredContent).toMatchObject({ messages: [{ speaker: "Ana", text: "link", to: "everyone" }] });
    const empty = await client.callTool({ name: "get_chat", arguments: { bot_id: BOT, cursor: 5 } });
    expect(textOf(empty)).toContain("(no new chat messages)");
  });

  it("rejects bot ids that escape the meetings directory", async () => {
    for (const name of ["get_transcript", "get_chat", "meeting_status", "leave_meeting", "save_recording"]) {
      const res = await client.callTool({ name, arguments: { bot_id: "../evil" } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/Invalid bot id/);
    }
  });

  it("lists meetings newest first with flags", async () => {
    seed();
    writeJson(cfg.meetingsDir, BOT, "status.json", { connected: true });
    writeJson(cfg.meetingsDir, "22222222-2222-3333-4444-555555555555", "meta.json", {
      created_at: "2026-12-17T11:00:00Z",
      saved_at: "x",
    });
    const res = await client.callTool({ name: "list_meetings", arguments: { limit: 5 } });
    expect(res.structuredContent).toEqual({
      meetings: [
        {
          bot_id: "22222222-2222-3333-4444-555555555555",
          created_at: "2026-12-17T11:00:00Z",
          live: false,
          saved: true,
        },
        { bot_id: BOT, created_at: "2026-12-17T10:00:00Z", meeting_url: "https://x.test/m", live: true, saved: false },
      ],
    });
  });

  it("says so when there are no meetings", async () => {
    const res = await client.callTool({ name: "list_meetings", arguments: {} });
    expect(textOf(res)).toContain("No meetings in");
  });
});

describe("meeting_status", () => {
  it("combines the Recall status, stream health and participants", async () => {
    appendRecord(cfg.meetingsDir, BOT, "participants", { speaker: "Ana", action: "join", start: 1 });
    appendRecord(cfg.meetingsDir, BOT, "participants", { speaker: "Bo", action: "join", start: 2 });
    appendRecord(cfg.meetingsDir, BOT, "participants", { speaker: "Bo", action: "leave", start: 3 });
    const bot: Bot = {
      id: BOT,
      status_changes: [{ code: "in_call_recording", sub_code: "x", created_at: "2026-12-17T10:00:00Z" }],
    };
    client = await connect(cfg, { recall: makeRecall({ getBot: () => Promise.resolve(bot) }) });
    const res = await client.callTool({ name: "meeting_status", arguments: { bot_id: BOT } });
    expect(res.structuredContent).toMatchObject({
      status_code: "in_call_recording",
      status_sub_code: "x",
      in_call: ["Ana"],
    });
    expect(textOf(res)).toContain("Join/leave log");
  });

  it("reports unknown status and surfaces Recall errors", async () => {
    const res = await client.callTool({ name: "meeting_status", arguments: { bot_id: BOT } });
    expect(res.structuredContent).toMatchObject({ status_code: "unknown", in_call: [] });
    client = await connect(cfg, { recall: makeRecall({ getBot: () => Promise.reject(new Error("down")) }) });
    const failed = await client.callTool({ name: "meeting_status", arguments: { bot_id: BOT } });
    expect(failed.isError).toBe(true);
  });
});

describe("leave_meeting", () => {
  it("asks Recall to leave the call", async () => {
    let left = "";
    client = await connect(cfg, {
      recall: makeRecall({
        leaveCall: (id) => {
          left = id;
          return Promise.resolve({ id });
        },
      }),
    });
    const res = await client.callTool({ name: "leave_meeting", arguments: { bot_id: BOT } });
    expect(left).toBe(BOT);
    expect(res.structuredContent).toEqual({ bot_id: BOT, leaving: true });
  });

  it("reports Recall errors", async () => {
    client = await connect(cfg, { recall: makeRecall({ leaveCall: () => Promise.reject(new Error("nope")) }) });
    expect(textOf(await client.callTool({ name: "leave_meeting", arguments: { bot_id: BOT } }))).toBe("nope");
  });
});

describe("save_recording", () => {
  const done = (shortcuts: NonNullable<Bot["recordings"]>[number]["media_shortcuts"]): Bot => ({
    id: BOT,
    status_changes: [{ code: "done", created_at: "t" }],
    recordings: [{ id: "r", media_shortcuts: shortcuts }],
  });

  it("is not ready until the bot is done", async () => {
    const res = await client.callTool({ name: "save_recording", arguments: { bot_id: BOT } });
    expect(res.structuredContent).toMatchObject({ ready: false, status: "unknown" });
  });

  it("downloads video and transcript and writes markdown files", async () => {
    seed();
    const downloads: string[] = [];
    client = await connect(cfg, {
      recall: makeRecall({
        getBot: () =>
          Promise.resolve(
            done({
              video_mixed: { data: { download_url: "https://dl.test/video" } },
              transcript: { data: { download_url: "https://dl.test/transcript" } },
            }),
          ),
      }),
      download: (url, dest) => {
        downloads.push(url);
        if (dest.endsWith("transcript.final.json"))
          writeJson(cfg.meetingsDir, BOT, "transcript.final.json", [
            {
              participant: { name: "Ana" },
              words: [{ text: "Hola", start_timestamp: { relative: 5 } }, { text: "a" }],
            },
            { words: [] },
          ]);
        return Promise.resolve();
      },
    });
    const res = await client.callTool({ name: "save_recording", arguments: { bot_id: BOT } });
    expect(res.structuredContent).toMatchObject({
      ready: true,
      saved: ["video.mp4", "transcript.final.json", "transcript.md", "chat.md"],
      missing: [
        "participants (no download_url)",
        "speaker timeline (no download_url)",
        "title (not provided by the platform)",
      ],
    });
    expect(downloads).toEqual(["https://dl.test/video", "https://dl.test/transcript"]);
    expect(readFileSync(join(cfg.meetingsDir, BOT, "transcript.md"), "utf8")).toBe(
      "[00:05] Ana: Hola a\n[--:--] Unknown: \n",
    );
    expect(readJson(cfg.meetingsDir, BOT, "meta.json")).toMatchObject({ saved_at: NOW.toISOString() });
  });

  it("saves participants, speaker timeline and the meeting title", async () => {
    const saved: string[] = [];
    client = await connect(cfg, {
      recall: makeRecall({
        getBot: () =>
          Promise.resolve(
            done({
              participant_events: {
                data: {
                  participants_download_url: "https://dl.test/p",
                  speaker_timeline_download_url: "https://dl.test/s",
                },
              },
              meeting_metadata: { data: { title: "Weekly sync" } },
            }),
          ),
      }),
      download: (url, dest) => {
        saved.push(`${url} ${dest.split("/").at(-1)}`);
        return Promise.resolve();
      },
    });
    const res = await client.callTool({ name: "save_recording", arguments: { bot_id: BOT } });
    expect(saved).toEqual(["https://dl.test/p participants.json", "https://dl.test/s speaker_timeline.json"]);
    expect(res.structuredContent).toMatchObject({
      saved: ["participants.json", "speaker_timeline.json"],
      title: "Weekly sync",
    });
    expect(readJson(cfg.meetingsDir, BOT, "meta.json")).toMatchObject({ title: "Weekly sync" });
  });

  it("reports what is missing and surfaces download failures", async () => {
    client = await connect(cfg, { recall: makeRecall({ getBot: () => Promise.resolve(done({})) }) });
    const res = await client.callTool({ name: "save_recording", arguments: { bot_id: BOT } });
    expect(res.structuredContent).toMatchObject({
      saved: [],
      missing: [
        "video (no download_url)",
        "transcript (no download_url)",
        "participants (no download_url)",
        "speaker timeline (no download_url)",
        "title (not provided by the platform)",
      ],
    });
    client = await connect(cfg, {
      recall: makeRecall({
        getBot: () => Promise.resolve(done({ video_mixed: { data: { download_url: "https://dl.test/v" } } })),
      }),
      download: () => Promise.reject(new Error("Download failed (500)")),
    });
    const failed = await client.callTool({ name: "save_recording", arguments: { bot_id: BOT } });
    expect(failed.isError).toBe(true);
  });
});

describe("resources", () => {
  it("lists, completes and reads transcript and chat", async () => {
    seed();
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri).sort()).toEqual([`meeting://${BOT}/chat`, `meeting://${BOT}/transcript`]);
    const completion = await client.complete({
      ref: { type: "ref/resource", uri: "meeting://{bot_id}/transcript" },
      argument: { name: "bot_id", value: "1111" },
    });
    expect(completion.completion.values).toEqual([BOT]);
    const transcript = await client.readResource({ uri: `meeting://${BOT}/transcript` });
    expect(transcript.contents[0]).toMatchObject({ mimeType: "text/markdown" });
    expect((transcript.contents[0] as { text: string }).text).toContain("[01:05] Ana: Hola equipo");
    const chat = await client.readResource({ uri: `meeting://${BOT}/chat` });
    expect((chat.contents[0] as { text: string }).text).toContain("Ana: link");
  });

  it("renders an empty meeting and rejects invalid ids", async () => {
    const empty = await client.readResource({ uri: `meeting://${BOT}/chat` });
    expect((empty.contents[0] as { text: string }).text).toContain("(no chat lines yet)");
    await expect(client.readResource({ uri: "meeting://bad_id/chat" })).rejects.toThrow();
  });
});

describe("prompts", () => {
  it("summarize_meeting embeds the transcript and honors focus", async () => {
    seed();
    const prompt = await client.getPrompt({ name: "summarize_meeting", arguments: { bot_id: BOT, focus: "budget" } });
    const first = prompt.messages[0].content as { text: string };
    expect(first.text).toContain("Focus on: budget");
    expect(JSON.stringify(prompt.messages)).toContain("Hola equipo");
  });

  it("follow_meeting tells the model to poll with cursors", async () => {
    const prompt = await client.getPrompt({ name: "follow_meeting", arguments: { bot_id: BOT } });
    expect((prompt.messages[0].content as { text: string }).text).toContain("next_cursor");
  });

  it("rejects invalid bot ids", async () => {
    await expect(client.getPrompt({ name: "follow_meeting", arguments: { bot_id: "../x" } })).rejects.toThrow();
  });
});
