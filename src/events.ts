export type RecordKind = "transcript" | "chat" | "participants";

export interface MeetingRecord {
  speaker: string;
  text?: string;
  start?: number;
  at?: string;
  to?: string;
  action?: "join" | "leave" | "update";
  participant_id?: number;
  language?: string;
  received_at: string;
}

export interface ParsedEvent {
  botId: string;
  kind: RecordKind;
  record: MeetingRecord;
}

interface Participant {
  id?: number | null;
  name?: string | null;
}

interface Timestamp {
  absolute?: string | null;
  relative?: number | null;
}

interface Word {
  text?: string;
  start_timestamp?: Timestamp | null;
}

const speakerOf = (p: Participant | undefined | null): string => p?.name?.trim() || "Unknown";

export function parseEnvelope(raw: string): ParsedEvent | null {
  let msg: { event?: string; data?: { bot?: { id?: string }; data?: Record<string, unknown> } };
  try {
    msg = JSON.parse(raw);
  } catch {
    return null;
  }
  const botId = msg?.data?.bot?.id;
  const payload = msg?.data?.data;
  if (typeof botId !== "string" || !payload) return null;
  const received_at = new Date().toISOString();
  const participant = payload.participant as Participant | undefined;

  switch (msg.event) {
    case "transcript.data": {
      const words = (payload.words as Word[] | undefined) ?? [];
      const text = words
        .map((w) => w.text ?? "")
        .join(" ")
        .trim();
      if (!text) return null;
      const record: MeetingRecord = {
        speaker: speakerOf(participant),
        text,
        start: words[0]?.start_timestamp?.relative ?? undefined,
        received_at,
      };
      if (typeof payload.language_code === "string") record.language = payload.language_code;
      return { botId, kind: "transcript", record };
    }
    case "participant_events.chat_message": {
      const ts = payload.timestamp as Timestamp | undefined;
      const inner = payload.data as { text?: string; to?: string } | undefined;
      if (!inner?.text) return null;
      return {
        botId,
        kind: "chat",
        record: {
          speaker: speakerOf(participant),
          text: inner.text,
          to: inner.to,
          at: ts?.absolute ?? undefined,
          start: ts?.relative ?? undefined,
          received_at,
        },
      };
    }
    case "participant_events.join":
    case "participant_events.leave":
    case "participant_events.update": {
      const ts = payload.timestamp as Timestamp | undefined;
      const record: MeetingRecord = {
        action: msg.event.slice("participant_events.".length) as "join" | "leave" | "update",
        speaker: speakerOf(participant),
        at: ts?.absolute ?? undefined,
        start: ts?.relative ?? undefined,
        received_at,
      };
      if (typeof participant?.id === "number") record.participant_id = participant.id;
      return { botId, kind: "participants", record };
    }
    default:
      return null;
  }
}

export function clock(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  if (!Number.isSafeInteger(total)) return "--:--";
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

type Line = Pick<MeetingRecord, "speaker" | "text" | "start"> & Partial<MeetingRecord>;

export const formatTranscript = (items: Line[]): string =>
  items.map((r) => `[${clock(r.start)}] ${r.speaker}: ${r.text ?? ""}`).join("\n");

export const formatChat = formatTranscript;

const PARTICIPANT_VERBS = { join: "joined", leave: "left", update: "updated their details" } as const;

export function presentNames(items: MeetingRecord[]): string[] {
  const seen = new Map<string | number, { name: string; here: boolean }>();
  for (const r of items) {
    const key = r.participant_id ?? r.speaker;
    const here = r.action === "update" ? (seen.get(key)?.here ?? true) : r.action === "join";
    seen.set(key, { name: r.speaker, here });
  }
  return [...seen.values()].filter((p) => p.here).map((p) => p.name);
}

export const formatParticipants = (items: Partial<MeetingRecord>[]): string =>
  items
    .map((r) => `[${clock(r.start)}] ${r.speaker ?? "Unknown"} ${PARTICIPANT_VERBS[r.action ?? "leave"]}`)
    .join("\n");
