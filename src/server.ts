import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Config, requireConfig, STATE_FILE } from "./config.ts";
import { clock, formatChat, formatParticipants, formatTranscript, type MeetingRecord, presentNames } from "./events.ts";
import { probe } from "./http.ts";
import { download, latestStatus, RecallClient, type RecallApi } from "./recall.ts";
import { listMeetings, meetingDir, meetingFile, readJson, readRecords, writeJson, writeText } from "./store.ts";
import { readState, type RuntimeState } from "./state.ts";
import { resolvePublicUrl, websocketUrl } from "./tunnel.ts";
import { readVersion } from "./version.ts";

export interface ServerDeps {
  recall: RecallApi;
  now: () => Date;
  probe: (url: string) => Promise<boolean>;
  download: (url: string, dest: string) => Promise<void>;
  state: () => RuntimeState | null;
}

export function defaultDeps(cfg: Config): ServerDeps {
  return { recall: new RecallClient(cfg), now: () => new Date(), probe, download, state: () => readState(STATE_FILE) };
}

const INSTRUCTIONS = [
  "Recall.ai meeting bots: send a bot to a meeting, follow it live, then keep the recording.",
  "Typical flow: join_meeting -> poll get_transcript and get_chat passing back next_cursor to read only new content -> meeting_status to see the bot state -> leave_meeting -> save_recording once the status is 'done'.",
  "A closed live stream right after leave_meeting or at the end of the call is normal; save_recording recovers anything missed.",
  "send_chat_message posts a message as the bot; delete_recording permanently deletes the recording on Recall.ai.",
  "Meetings are also exposed as resources meeting://{bot_id}/transcript and meeting://{bot_id}/chat.",
].join("\n");

const TEXT = { type: "text" as const };
const ok = (structuredContent: Record<string, unknown>, text: string) => ({
  content: [{ ...TEXT, text }],
  structuredContent,
});
const fail = (text: string) => ({ content: [{ ...TEXT, text }], isError: true as const });
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const MIN_SCHEDULE_MS = 10 * 60_000;

const READ_LOCAL = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };

const stream = z.string().describe("Health of the live websocket stream");
const record = {
  speaker: z.string(),
  text: z.string(),
  start: z.number().optional().describe("Seconds since the recording started"),
};

function liveWarning(cfg: Config, botId: string): string {
  const status = readJson<{ connected?: boolean; disconnected_at?: string; last_event_at?: string }>(
    cfg.meetingsDir,
    botId,
    "status.json",
  );
  if (!status) return "Live stream: no events received yet (bot may still be joining or waiting to be admitted).";
  if (status.connected === false)
    return `Live stream closed at ${status.disconnected_at}. Normal if the call ended (check meeting_status; then save_recording). If the call is still going, Recall retries for ~90s; data missed after that is recovered by save_recording after the call.`;
  return `Live stream: connected, last event ${status.last_event_at}.`;
}

function presentParticipants(cfg: Config, botId: string): string[] {
  return presentNames(readRecords<MeetingRecord>(cfg.meetingsDir, botId, "participants", 0).items);
}

interface FinalUtterance {
  participant?: { name?: string | null };
  words?: Array<{ text?: string; start_timestamp?: { relative?: number } }>;
}

const MODE_NOTES = {
  realtime: "Transcription mode realtime (AssemblyAI multilingual): lines arrive within seconds.",
  accurate: "Transcription mode accurate: transcript lines arrive ~3-10 min behind; chat arrives instantly.",
  fast_en: "Transcription mode fast_en: English only, ~1-3 s latency.",
};

function meetingMarkdown(cfg: Config, botId: string, kind: "transcript" | "chat"): string {
  const { items } = readRecords<MeetingRecord>(cfg.meetingsDir, botId, kind, 0);
  const body = items.length ? formatTranscript(items) : `(no ${kind} lines yet)`;
  return `# ${kind === "transcript" ? "Transcript" : "Chat"} of ${botId}\n\n${body}\n`;
}

/** Builds the recall-meet MCP server with every tool, resource and prompt registered. */
export function createServer(cfg: Config, deps: ServerDeps): McpServer {
  const { recall } = deps;
  const server = new McpServer({ name: "recall-meet", version: readVersion() }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "join_meeting",
    {
      title: "Send a recording bot to a meeting",
      description:
        "Use to start recording a Google Meet / Zoom / Teams call. Sends a Recall.ai bot that records video, transcribes and captures chat, streaming them live to local files. Returns the bot_id every other tool needs. In Google Meet someone must admit the bot.",
      inputSchema: {
        meeting_url: z.string().url().describe("Meeting link, e.g. https://meet.google.com/abc-defg-hij"),
        bot_name: z.string().max(100).optional().describe("Name shown in the meeting"),
        transcription: z
          .enum(["realtime", "accurate", "fast_en"])
          .default("realtime")
          .describe(
            "realtime (default): AssemblyAI multilingual streaming (Spanish/English, auto-detected), arrives in seconds. accurate: Recall streaming, any language, ~3-10 min late. fast_en: Recall, English only, ~1-3 s.",
          ),
        join_at: z.iso
          .datetime({ offset: true })
          .optional()
          .describe("ISO 8601 time to join at; must be more than 10 minutes ahead. Omit to join now."),
      },
      outputSchema: {
        bot_id: z.string(),
        files_dir: z.string().describe("Local folder where the meeting files are written"),
        transcription: z.enum(["realtime", "accurate", "fast_en"]),
        join_at: z.string().optional().describe("Scheduled join time, when one was given"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ meeting_url, bot_name, transcription, join_at }) => {
      if (join_at && Date.parse(join_at) - deps.now().getTime() <= MIN_SCHEDULE_MS)
        return fail("join_at must be more than 10 minutes in the future. Omit it to join now.");
      try {
        requireConfig(cfg, ["apiKey", "wsToken"]);
      } catch (err) {
        return fail(message(err));
      }
      const publicUrl = resolvePublicUrl(cfg, deps.state());
      if (!publicUrl)
        return fail("No public URL. Run `recall-meet setup`, or set PUBLIC_URL or NGROK_DOMAIN in the config file.");
      if (!(await deps.probe(`http://127.0.0.1:${cfg.port}/health`)))
        return fail("Local receiver is not running. Start it: recall-meet start");
      if (!(await deps.probe(`${publicUrl}/health`)))
        return fail(`Tunnel ${publicUrl} is not reachable. Check it with: recall-meet doctor`);

      const wsUrl = websocketUrl(publicUrl, cfg.wsToken);
      try {
        const bot = await recall.createBot({
          meetingUrl: meeting_url,
          botName: bot_name ?? cfg.botName,
          wsUrl,
          transcription,
          retentionHours: cfg.retentionHours,
          joinAt: join_at,
          joinMessage: cfg.joinMessage || undefined,
        });
        writeJson(cfg.meetingsDir, bot.id, "meta.json", {
          bot_id: bot.id,
          meeting_url,
          transcription,
          created_at: deps.now().toISOString(),
          join_at,
        });
        const filesDir = meetingDir(cfg.meetingsDir, bot.id);
        return ok(
          { bot_id: bot.id, files_dir: filesDir, transcription, join_at },
          [
            `Bot sent. bot_id=${bot.id}`,
            `Files: ${filesDir}`,
            MODE_NOTES[transcription],
            join_at ? `Scheduled: the bot joins at ${join_at}.` : "",
            "Read it with get_transcript / get_chat, passing back next_cursor to get only new content.",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      } catch (err) {
        return fail(`Create bot failed: ${message(err)}`);
      }
    },
  );

  server.registerTool(
    "get_transcript",
    {
      title: "Read the live transcript",
      description:
        "Use to follow what is being said. Returns transcript lines received so far for a bot. Pass the next_cursor from the previous call to get only new lines (each Claude session keeps its own cursor).",
      inputSchema: {
        bot_id: z.string(),
        cursor: z.number().int().min(0).default(0).describe("0 = from the start"),
        max_lines: z.number().int().min(1).max(2000).default(400).describe("Keeps the most recent lines when exceeded"),
      },
      outputSchema: {
        lines: z.array(z.object(record)),
        next_cursor: z.number().int().describe("Pass back as cursor to read only newer lines"),
        omitted: z.number().int().describe("Older lines dropped because of max_lines"),
        stream,
      },
      annotations: READ_LOCAL,
    },
    async ({ bot_id, cursor, max_lines }) => {
      try {
        const { items, nextCursor } = readRecords<MeetingRecord>(cfg.meetingsDir, bot_id, "transcript", cursor);
        const shown = items.slice(-max_lines);
        const omitted = items.length - shown.length;
        const warning = liveWarning(cfg, bot_id);
        return ok(
          {
            lines: shown.map((r) => ({ speaker: r.speaker, text: r.text ?? "", start: r.start })),
            next_cursor: nextCursor,
            omitted,
            stream: warning,
          },
          [
            warning,
            omitted > 0 ? `(${omitted} older lines omitted; lower the cursor or raise max_lines to see them)` : "",
            shown.length ? formatTranscript(shown) : "(no new transcript lines)",
            `next_cursor=${nextCursor}`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  server.registerTool(
    "get_chat",
    {
      title: "Read the meeting chat",
      description:
        "Use to read what participants typed in the meeting chat. Returns chat messages received so far. Pass next_cursor back to get only new messages.",
      inputSchema: { bot_id: z.string(), cursor: z.number().int().min(0).default(0) },
      outputSchema: {
        messages: z.array(z.object({ ...record, to: z.string().optional() })),
        next_cursor: z.number().int(),
      },
      annotations: READ_LOCAL,
    },
    async ({ bot_id, cursor }) => {
      try {
        const { items, nextCursor } = readRecords<MeetingRecord>(cfg.meetingsDir, bot_id, "chat", cursor);
        return ok(
          {
            messages: items.map((r) => ({ speaker: r.speaker, text: r.text ?? "", start: r.start, to: r.to })),
            next_cursor: nextCursor,
          },
          [items.length ? formatChat(items) : "(no new chat messages)", `next_cursor=${nextCursor}`].join("\n"),
        );
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  server.registerTool(
    "meeting_status",
    {
      title: "Bot and stream status",
      description:
        "Use to check whether the bot is in, waiting to be admitted or done. Shows the bot's Recall status (joining, waiting room, recording, done...), live stream health and who is in the call.",
      inputSchema: { bot_id: z.string() },
      outputSchema: {
        status_code: z.string().describe("Latest Recall status code, or 'unknown'"),
        status_sub_code: z.string().optional(),
        status_at: z.string().optional(),
        stream,
        in_call: z.array(z.string()),
        join_log: z.array(z.object({ speaker: z.string(), action: z.string(), start: z.number().optional() })),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ bot_id }) => {
      try {
        meetingDir(cfg.meetingsDir, bot_id);
        const bot = await recall.getBot(bot_id);
        const st = latestStatus(bot);
        const people = presentParticipants(cfg, bot_id);
        const { items: joins } = readRecords<MeetingRecord>(cfg.meetingsDir, bot_id, "participants", 0);
        const warning = liveWarning(cfg, bot_id);
        return ok(
          {
            status_code: st?.code ?? "unknown",
            status_sub_code: st?.sub_code ?? undefined,
            status_at: st?.created_at,
            stream: warning,
            in_call: people,
            join_log: joins
              .slice(-20)
              .map((r) => ({ speaker: r.speaker, action: r.action ?? "leave", start: r.start })),
          },
          [
            `Recall status: ${st ? `${st.code}${st.sub_code ? ` (${st.sub_code})` : ""} at ${st.created_at}` : "unknown"}`,
            warning,
            `In the call now: ${people.length ? people.join(", ") : "(unknown)"}`,
            joins.length ? `Join/leave log:\n${formatParticipants(joins.slice(-20))}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  server.registerTool(
    "list_meetings",
    {
      title: "List recorded meetings",
      description: "Use to find a bot_id. Lists bots/meetings stored locally, newest first, with live and saved flags.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(10) },
      outputSchema: {
        meetings: z.array(
          z.object({
            bot_id: z.string(),
            created_at: z.string().optional(),
            meeting_url: z.string().optional(),
            live: z.boolean(),
            saved: z.boolean(),
          }),
        ),
      },
      annotations: READ_LOCAL,
    },
    ({ limit }) => {
      const meetings = listMeetings(cfg.meetingsDir)
        .slice(0, limit)
        .map((m) => ({
          bot_id: m.botId,
          created_at: typeof m.meta?.created_at === "string" ? m.meta.created_at : undefined,
          meeting_url: typeof m.meta?.meeting_url === "string" ? m.meta.meeting_url : undefined,
          live: m.status?.connected === true,
          saved: Boolean(m.meta?.saved_at),
        }));
      const rows = meetings.map(
        (m) =>
          `${m.bot_id}  ${m.created_at ?? "?"}  ${m.meeting_url ?? ""}  ${m.live ? "LIVE" : ""}${m.saved ? " saved" : ""}`,
      );
      return ok({ meetings }, rows.length ? rows.join("\n") : `No meetings in ${cfg.meetingsDir}`);
    },
  );

  server.registerTool(
    "leave_meeting",
    {
      title: "Remove the bot from the call",
      description:
        "Use when the meeting is over or the bot should stop recording. Makes the bot leave the meeting; the recording is then processed, so call save_recording a few minutes later.",
      inputSchema: { bot_id: z.string() },
      outputSchema: { bot_id: z.string(), leaving: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ bot_id }) => {
      try {
        meetingDir(cfg.meetingsDir, bot_id);
        await recall.leaveCall(bot_id);
        return ok(
          { bot_id, leaving: true },
          "Bot is leaving the call. Run save_recording in a few minutes to download video and final transcript.",
        );
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  server.registerTool(
    "save_recording",
    {
      title: "Download video and final transcript",
      description:
        "Use after the call ends (Recall status 'done'). Downloads video.mp4, the final transcript, participants.json and speaker_timeline.json into the meeting folder, writes transcript.md and chat.md and stores the meeting title in meta.json. Reports what could not be saved.",
      inputSchema: { bot_id: z.string() },
      outputSchema: {
        ready: z.boolean().describe("False while the bot status is not 'done'"),
        status: z.string(),
        directory: z.string().optional(),
        saved: z.array(z.string()),
        missing: z.array(z.string()),
        title: z.string().optional().describe("Meeting title, when the platform provides one"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ bot_id }) => {
      try {
        const dir = meetingDir(cfg.meetingsDir, bot_id);
        const bot = await recall.getBot(bot_id);
        const st = latestStatus(bot);
        if (st?.code !== "done")
          return ok(
            { ready: false, status: st?.code ?? "unknown", saved: [], missing: [] },
            `Not ready yet: bot status is '${st?.code ?? "unknown"}'. Try again once it is 'done'.`,
          );
        const shortcuts = bot.recordings?.[0]?.media_shortcuts ?? {};
        const saved: string[] = [];
        const missing: string[] = [];

        const videoUrl = shortcuts.video_mixed?.data?.download_url;
        if (videoUrl) {
          await deps.download(videoUrl, meetingFile(cfg.meetingsDir, bot_id, "video.mp4"));
          saved.push("video.mp4");
        } else missing.push("video (no download_url)");

        const transcriptUrl = shortcuts.transcript?.data?.download_url;
        if (transcriptUrl) {
          await deps.download(transcriptUrl, meetingFile(cfg.meetingsDir, bot_id, "transcript.final.json"));
          const utterances = readJson<FinalUtterance[]>(cfg.meetingsDir, bot_id, "transcript.final.json") ?? [];
          const md = utterances
            .map((u) => {
              const words = u.words ?? [];
              return `[${clock(words[0]?.start_timestamp?.relative)}] ${u.participant?.name ?? "Unknown"}: ${words.map((w) => w.text).join(" ")}`;
            })
            .join("\n");
          writeText(cfg.meetingsDir, bot_id, "transcript.md", `${md}\n`);
          saved.push("transcript.final.json", "transcript.md");
        } else missing.push("transcript (no download_url)");

        for (const [url, file, label] of [
          [shortcuts.participant_events?.data?.participants_download_url, "participants.json", "participants"],
          [
            shortcuts.participant_events?.data?.speaker_timeline_download_url,
            "speaker_timeline.json",
            "speaker timeline",
          ],
        ] as const) {
          if (url) {
            await deps.download(url, meetingFile(cfg.meetingsDir, bot_id, file));
            saved.push(file);
          } else missing.push(`${label} (no download_url)`);
        }

        const title = shortcuts.meeting_metadata?.data?.title ?? undefined;
        if (!title) missing.push("title (not provided by the platform)");

        const chat = readRecords<MeetingRecord>(cfg.meetingsDir, bot_id, "chat", 0).items;
        if (chat.length) {
          writeText(cfg.meetingsDir, bot_id, "chat.md", `${formatChat(chat)}\n`);
          saved.push("chat.md");
        }

        const meta = readJson<Record<string, unknown>>(cfg.meetingsDir, bot_id, "meta.json") ?? {};
        writeJson(cfg.meetingsDir, bot_id, "meta.json", {
          ...meta,
          ...(title ? { title } : {}),
          saved_at: deps.now().toISOString(),
        });
        return ok(
          { ready: true, status: "done", directory: dir, saved, missing, title },
          [`Saved in ${dir}: ${saved.join(", ") || "nothing"}`, missing.length ? `Missing: ${missing.join(", ")}` : ""]
            .filter(Boolean)
            .join("\n"),
        );
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  server.registerTool(
    "send_chat_message",
    {
      title: "Send a chat message as the bot",
      description:
        "Use to post a message in the meeting chat as the bot, for example to announce that the call is being recorded. Visible to the participants. Max 4096 characters (Google Meet shows about 4000).",
      inputSchema: {
        bot_id: z.string(),
        message: z.string().min(1).max(4096),
        to: z.string().optional().describe("Recipient; defaults to everyone"),
        pin: z.boolean().optional().describe("Pin the message (Google Meet and Teams only)"),
      },
      outputSchema: { bot_id: z.string(), sent: z.boolean(), to: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ bot_id, message: body, to, pin }) => {
      try {
        meetingDir(cfg.meetingsDir, bot_id);
        await recall.sendChatMessage(bot_id, { message: body, to, pin });
        return ok({ bot_id, sent: true, to: to ?? "everyone" }, `Message sent to ${to ?? "everyone"}.`);
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  server.registerTool(
    "delete_recording",
    {
      title: "Delete the recording on Recall.ai",
      description:
        "Use to permanently delete the video, audio and transcript stored by Recall.ai for a bot. Irreversible; call save_recording first if you want local copies. Files already saved locally are kept.",
      inputSchema: { bot_id: z.string() },
      outputSchema: { bot_id: z.string(), deleted: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ bot_id }) => {
      try {
        meetingDir(cfg.meetingsDir, bot_id);
        await recall.deleteMedia(bot_id);
        const meta = readJson<Record<string, unknown>>(cfg.meetingsDir, bot_id, "meta.json") ?? {};
        writeJson(cfg.meetingsDir, bot_id, "meta.json", { ...meta, media_deleted_at: deps.now().toISOString() });
        return ok({ bot_id, deleted: true }, "Recording deleted on Recall.ai. Local files were not touched.");
      } catch (err) {
        return fail(message(err));
      }
    },
  );

  for (const kind of ["transcript", "chat"] as const) {
    const title = kind === "transcript" ? "Meeting transcript" : "Meeting chat";
    server.registerResource(
      `meeting-${kind}`,
      new ResourceTemplate(`meeting://{bot_id}/${kind}`, {
        list: () => ({
          resources: listMeetings(cfg.meetingsDir).map((m) => ({
            uri: `meeting://${m.botId}/${kind}`,
            name: `${m.botId} ${kind}`,
            title: `${title} ${m.botId}`,
            mimeType: "text/markdown",
          })),
        }),
        complete: {
          bot_id: (value) =>
            listMeetings(cfg.meetingsDir)
              .map((m) => m.botId)
              .filter((id) => id.startsWith(value)),
        },
      }),
      { title, description: `Markdown ${kind} of a recorded meeting, as received so far.`, mimeType: "text/markdown" },
      (uri, variables) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: meetingMarkdown(cfg, String(variables.bot_id), kind),
          },
        ],
      }),
    );
  }

  server.registerPrompt(
    "summarize_meeting",
    {
      title: "Summarize a meeting",
      description:
        "Summarize a recorded meeting from its transcript and chat: decisions, action items, open questions.",
      argsSchema: {
        bot_id: z.string().describe("bot_id returned by join_meeting"),
        focus: z.string().optional().describe("Optional topic or angle to emphasize"),
      },
    },
    ({ bot_id, focus }) => {
      meetingDir(cfg.meetingsDir, bot_id);
      const resource = (kind: "transcript" | "chat") => ({
        type: "resource" as const,
        resource: {
          uri: `meeting://${bot_id}/${kind}`,
          mimeType: "text/markdown",
          text: meetingMarkdown(cfg, bot_id, kind),
        },
      });
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              ...TEXT,
              text: `Summarize meeting ${bot_id}: key decisions, action items with owners, and open questions. Quote nothing verbatim unless needed.${focus ? ` Focus on: ${focus}.` : ""} Transcript and chat follow.`,
            },
          },
          { role: "user" as const, content: resource("transcript") },
          { role: "user" as const, content: resource("chat") },
        ],
      };
    },
  );

  server.registerPrompt(
    "follow_meeting",
    {
      title: "Follow a meeting live",
      description: "Follow a live meeting and report new discussion, decisions and questions as they happen.",
      argsSchema: { bot_id: z.string().describe("bot_id returned by join_meeting") },
    },
    ({ bot_id }) => {
      meetingDir(cfg.meetingsDir, bot_id);
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              ...TEXT,
              text: `Follow meeting ${bot_id} live. Call get_transcript and get_chat with cursor 0, then keep polling and passing back next_cursor to read only new content. After each poll give a brief update: what was discussed, decisions, questions directed at me. Check meeting_status now and then; when the status is 'done', run save_recording and give a final summary.`,
            },
          },
        ],
      };
    },
  );

  return server;
}
