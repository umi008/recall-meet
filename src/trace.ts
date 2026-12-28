import { randomBytes } from "node:crypto";

export interface TraceContext {
  traceId: string;
  traceparent: string;
}

/** Creates a W3C trace context with a fresh trace id and span id. */
export function newTrace(): TraceContext {
  const traceId = randomBytes(16).toString("hex");
  return { traceId, traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01` };
}
