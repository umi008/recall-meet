import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOMATIC_LEAVE, RecallClient, RecallError, retryDelayMs, transcriptConfig } from "../src/recall.ts";
import { cleanup, makeConfig } from "./support.ts";

describe("transcriptConfig", () => {
  it("realtime uses AssemblyAI multilingual streaming with language detection", () => {
    expect(transcriptConfig("realtime").provider).toEqual({
      assembly_ai_v3_streaming: {
        speech_model: "universal-streaming-multilingual",
        language_detection: true,
        format_turns: true,
      },
    });
  });

  it("accurate keeps Recall streaming with auto language detection", () => {
    expect(transcriptConfig("accurate").provider).toEqual({
      recallai_streaming: { mode: "prioritize_accuracy", language_code: "auto" },
    });
  });

  it("fast_en keeps Recall low-latency English", () => {
    expect(transcriptConfig("fast_en").provider).toEqual({
      recallai_streaming: { mode: "prioritize_low_latency", language_code: "en" },
    });
  });
});

const respond = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

describe("RecallClient", () => {
  const fetchMock = vi.fn<typeof fetch>();
  let client: RecallClient;

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    client = new RecallClient(makeConfig());
  });
  afterEach(() => {
    cleanup();
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const bodyOf = (call = 0) => JSON.parse(String(fetchMock.mock.calls[call][1]?.body));
  const create = (extra: object = {}) =>
    client.createBot({
      meetingUrl: "https://meet.google.com/a",
      botName: "N",
      wsUrl: "wss://x/ws",
      transcription: "realtime",
      retentionHours: 168,
      ...extra,
    });

  it("creates a credit-safe bot with retention, metadata and participant updates", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond(201, { id: "b" })));
    await create();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://us-east-1.recall.ai/api/v1/bot/");
    expect(init?.method).toBe("POST");
    const body = bodyOf();
    expect(body).toMatchObject({
      meeting_url: "https://meet.google.com/a",
      metadata: { source: "recall-meet" },
      automatic_leave: AUTOMATIC_LEAVE,
    });
    expect(body.recording_config.retention).toEqual({ type: "timed", hours: 168 });
    expect(body.recording_config.realtime_endpoints[0].events).toContain("participant_events.update");
    expect(body).not.toHaveProperty("join_at");
    expect(body).not.toHaveProperty("chat");
  });

  it("sends a fresh W3C traceparent on every request", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond(200)));
    const client = new RecallClient(makeConfig());
    await client.getBot("b");
    await client.getBot("b");
    const sent = fetchMock.mock.calls.map((call) => (call[1]?.headers as Record<string, string>).traceparent);
    expect(sent[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(sent[1]).not.toBe(sent[0]);
  });

  it("adds join_at and the join notice only when given", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond(201, { id: "b" })));
    await create({ joinAt: "2026-12-17T13:00:00.000Z", joinMessage: "Recording" });
    expect(bodyOf()).toMatchObject({
      join_at: "2026-12-17T13:00:00.000Z",
      chat: { on_bot_join: { send_to: "everyone", message: "Recording", pin: true } },
    });
  });

  it("sends chat messages and deletes media on the bot endpoints", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond(200)));
    await client.sendChatMessage("b1", { message: "hi" });
    await client.sendChatMessage("b1", { message: "hi", to: "everyone", pin: true });
    await client.deleteMedia("b1");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "https://us-east-1.recall.ai/api/v1/bot/b1/send_chat_message/",
      "https://us-east-1.recall.ai/api/v1/bot/b1/send_chat_message/",
      "https://us-east-1.recall.ai/api/v1/bot/b1/delete_media/",
    ]);
    expect(bodyOf(0)).toEqual({ message: "hi", to: "everyone" });
    expect(bodyOf(1)).toEqual({ message: "hi", to: "everyone", pin: true });
  });

  it("retries 429 honoring Retry-After and gives up after three attempts", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => Promise.resolve(respond(429, {}, { "retry-after": "2" })));
    const result = expect(client.getBot("b")).rejects.toMatchObject({ status: 429 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("waits 30 seconds on 507 without Retry-After and then succeeds", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(respond(507)).mockResolvedValueOnce(respond(201, { id: "b" }));
    const bot = create();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(bot).resolves.toEqual({ id: "b" });
  });

  it("does not retry other server errors", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond(500, { detail: "bad" })));
    await expect(client.getBot("b")).rejects.toThrow(/500/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("explains insufficient credit on 402", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond(402)));
    const err = await create().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecallError);
    expect((err as RecallError).status).toBe(402);
    expect((err as Error).message).toMatch(/insufficient credit/);
  });

  it("falls back to the Token prefix on 401 and remembers it", async () => {
    fetchMock.mockResolvedValueOnce(respond(401)).mockImplementation(() => Promise.resolve(respond(200, { id: "b" })));
    await client.getBot("b");
    await client.getBot("b");
    const auth = fetchMock.mock.calls.map((c) => (c[1]?.headers as Record<string, string>).authorization);
    expect(auth).toEqual(["key", "Token key", "Token key"]);
  });

  it("reports a rejected key when both schemes fail", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond(401)));
    await expect(client.getBot("b")).rejects.toThrow(/API key rejected/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("retryDelayMs", () => {
  it("uses seconds, HTTP dates, a default and a cap", () => {
    expect(retryDelayMs("5", 0)).toBe(5000);
    expect(retryDelayMs("0", 0)).toBe(0);
    expect(retryDelayMs(null, 0)).toBe(30_000);
    expect(retryDelayMs("garbage", 0)).toBe(30_000);
    expect(retryDelayMs("", 0)).toBe(30_000);
    expect(retryDelayMs("Thu, 01 Jan 1970 00:00:10 GMT", 0)).toBe(10_000);
    expect(retryDelayMs("Thu, 01 Jan 1970 00:00:10 GMT", 20_000)).toBe(0);
    expect(retryDelayMs("99999", 0)).toBe(120_000);
  });
});
