import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RecordKind } from "./events.ts";
import { writeFileAtomic } from "./fs-util.ts";

const BOT_ID = /^[A-Za-z0-9-]{1,64}$/;

export function meetingDir(root: string, botId: string): string {
  if (!BOT_ID.test(botId)) throw new Error(`Invalid bot id: ${botId}`);
  return join(root, botId);
}

function ensureDir(root: string, botId: string): string {
  const dir = meetingDir(root, botId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function appendRecord(root: string, botId: string, kind: RecordKind, record: unknown): void {
  appendFileSync(join(ensureDir(root, botId), `${kind}.jsonl`), `${JSON.stringify(record)}\n`, {
    mode: 0o600,
  });
}

export function readRecords<T = unknown>(
  root: string,
  botId: string,
  kind: RecordKind,
  cursor = 0,
): { items: T[]; nextCursor: number } {
  const file = join(meetingDir(root, botId), `${kind}.jsonl`);
  if (!existsSync(file)) return { items: [], nextCursor: 0 };
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const items: T[] = [];
  for (const line of lines.slice(Math.max(0, cursor))) {
    try {
      items.push(JSON.parse(line) as T);
    } catch {
      return { items, nextCursor: Math.max(0, cursor) + items.length };
    }
  }
  return { items, nextCursor: lines.length };
}

export function writeJson(root: string, botId: string, name: string, value: unknown): void {
  writeText(root, botId, name, `${JSON.stringify(value, null, 2)}\n`);
}

export function meetingFile(root: string, botId: string, name: string): string {
  return join(ensureDir(root, botId), name);
}

export function writeText(root: string, botId: string, name: string, content: string): void {
  writeFileAtomic(meetingFile(root, botId, name), content);
}

export function readJson<T = unknown>(root: string, botId: string, name: string): T | null {
  const file = join(meetingDir(root, botId), name);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export interface MeetingSummary {
  botId: string;
  meta: Record<string, unknown> | null;
  status: Record<string, unknown> | null;
}

export function listMeetings(root: string): MeetingSummary[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && BOT_ID.test(d.name))
    .map((d) => ({
      botId: d.name,
      meta: readJson<Record<string, unknown>>(root, d.name, "meta.json"),
      status: readJson<Record<string, unknown>>(root, d.name, "status.json"),
    }))
    .sort((a, b) => String(b.meta?.created_at ?? "").localeCompare(String(a.meta?.created_at ?? "")));
}
