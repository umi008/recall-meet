import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Config } from "./config.ts";
import { newTrace } from "./trace.ts";

export type TranscriptionMode = "realtime" | "accurate" | "fast_en";

export function transcriptConfig(mode: TranscriptionMode): { provider: Record<string, unknown> } {
  switch (mode) {
    case "realtime":
      return {
        provider: {
          assembly_ai_v3_streaming: {
            speech_model: "universal-streaming-multilingual",
            language_detection: true,
            format_turns: true,
          },
        },
      };
    case "fast_en":
      return { provider: { recallai_streaming: { mode: "prioritize_low_latency", language_code: "en" } } };
    case "accurate":
      return { provider: { recallai_streaming: { mode: "prioritize_accuracy", language_code: "auto" } } };
  }
}

const REALTIME_EVENTS = [
  "transcript.data",
  "participant_events.chat_message",
  "participant_events.join",
  "participant_events.leave",
  "participant_events.update",
];

export const AUTOMATIC_LEAVE = {
  waiting_room_timeout: 300,
  noone_joined_timeout: 600,
  everyone_left_timeout: { timeout: 30, activate_after: 300 },
  in_call_not_recording_timeout: 300,
  recording_permission_denied_timeout: 30,
  silence_detection: { timeout: 900, activate_after: 300 },
};

const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 30_000;
const MAX_RETRY_MS = 120_000;
const RETRYABLE = new Set([429, 507]);

export interface BotStatusChange {
  code: string;
  sub_code?: string | null;
  message?: string | null;
  created_at: string;
}

export interface MediaShortcut {
  status?: { code?: string };
  data?: {
    download_url?: string | null;
    participants_download_url?: string | null;
    speaker_timeline_download_url?: string | null;
    title?: string | null;
  } | null;
}

export interface Bot {
  id: string;
  meeting_url?: unknown;
  status_changes?: BotStatusChange[];
  recordings?: Array<{
    id: string;
    status?: { code?: string };
    media_shortcuts?: Record<string, MediaShortcut | null>;
  }>;
}

export interface CreateBotOptions {
  meetingUrl: string;
  botName: string;
  wsUrl: string;
  transcription: TranscriptionMode;
  retentionHours: number;
  joinAt?: string;
  joinMessage?: string;
}

export interface SendChatOptions {
  message: string;
  to?: string;
  pin?: boolean;
}

export function retryDelayMs(header: string | null, now: number): number {
  if (header === null) return DEFAULT_RETRY_MS;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  const ms = trimmed !== "" && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(trimmed) - now;
  if (!Number.isFinite(ms)) return DEFAULT_RETRY_MS;
  return Math.min(Math.max(ms, 0), MAX_RETRY_MS);
}

export class RecallClient {
  private useTokenPrefix = false;
  private cfg: Config;
  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  private get base() {
    return `https://${this.cfg.region}.recall.ai/api/v1`;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let attempts = 0;
    for (;;) {
      const res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: this.useTokenPrefix ? `Token ${this.cfg.apiKey}` : this.cfg.apiKey,
          accept: "application/json",
          "content-type": "application/json",
          traceparent: newTrace().traceparent,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status === 401 && !this.useTokenPrefix) {
        this.useTokenPrefix = true;
        continue;
      }
      attempts++;
      const text = await res.text();
      if (RETRYABLE.has(res.status) && attempts < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, retryDelayMs(res.headers.get("retry-after"), Date.now())));
        continue;
      }
      if (res.status === 401) throw new RecallError(401, `${method} ${path} -> 401: API key rejected`);
      if (res.status === 402)
        throw new RecallError(
          402,
          `${method} ${path} -> 402: Recall.ai account has insufficient credit. Add credit in the Recall dashboard and retry.`,
        );
      if (!res.ok) throw new RecallError(res.status, `${method} ${path} -> ${res.status}: ${text.slice(0, 500)}`);
      return (text ? JSON.parse(text) : {}) as T;
    }
  }

  createBot(opts: CreateBotOptions): Promise<Bot> {
    const body: Record<string, unknown> = {
      meeting_url: opts.meetingUrl,
      bot_name: opts.botName,
      metadata: { source: "recall-meet" },
      automatic_leave: AUTOMATIC_LEAVE,
      recording_config: {
        transcript: transcriptConfig(opts.transcription),
        participant_events: {},
        meeting_metadata: {},
        video_mixed_mp4: {},
        retention: { type: "timed", hours: opts.retentionHours },
        realtime_endpoints: [{ type: "websocket", url: opts.wsUrl, events: REALTIME_EVENTS }],
      },
    };
    if (opts.joinAt) body.join_at = opts.joinAt;
    if (opts.joinMessage) body.chat = { on_bot_join: { send_to: "everyone", message: opts.joinMessage, pin: true } };
    return this.request<Bot>("POST", "/bot/", body);
  }

  async checkAuth(): Promise<void> {
    await this.request("GET", "/bot/?page_size=1");
  }

  getBot(id: string): Promise<Bot> {
    return this.request<Bot>("GET", `/bot/${encodeURIComponent(id)}/`);
  }

  leaveCall(id: string): Promise<Bot> {
    return this.request<Bot>("POST", `/bot/${encodeURIComponent(id)}/leave_call/`);
  }

  async sendChatMessage(id: string, opts: SendChatOptions): Promise<void> {
    const body: Record<string, unknown> = { message: opts.message, to: opts.to ?? "everyone" };
    if (opts.pin !== undefined) body.pin = opts.pin;
    await this.request("POST", `/bot/${encodeURIComponent(id)}/send_chat_message/`, body);
  }

  async deleteMedia(id: string): Promise<void> {
    await this.request("POST", `/bot/${encodeURIComponent(id)}/delete_media/`);
  }
}

export type RecallApi = Pick<RecallClient, "createBot" | "getBot" | "leaveCall" | "sendChatMessage" | "deleteMedia">;

export class RecallError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function download(url: string, dest: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${dest}`);
  await pipeline(
    Readable.fromWeb(res.body as import("node:stream/web").ReadableStream),
    createWriteStream(dest, { mode: 0o600 }),
  );
}

export const latestStatus = (bot: Bot): BotStatusChange | undefined => bot.status_changes?.at(-1);
