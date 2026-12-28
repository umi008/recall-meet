import pino, { type DestinationStream, type Logger } from "pino";
import { readVersion } from "./version.ts";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

export interface LoggerOptions {
  level?: string;
  destination?: DestinationStream;
}

const REDACTED = ["token", "apiKey", "secret", "authorization", "webhookSecret"];

/** Creates the JSON logger: one event per line with level label, ISO ts, service, version and redaction. */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const options: pino.LoggerOptions = {
    level: opts.level ?? "info",
    messageKey: "event",
    base: { service: "recall-meet", version: readVersion() },
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: [...REDACTED, ...REDACTED.map((key) => `*.${key}`)], remove: true },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}
