import { createHmac, timingSafeEqual } from "node:crypto";

export interface SignedHeaders {
  id?: string;
  timestamp?: string;
  signature?: string;
}

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: "invalid_secret" | "missing_headers" | "bad_timestamp" | "stale_timestamp" | "bad_signature" };

const PREFIX = "whsec_";
const TOLERANCE_SECONDS = 300;

/** Reports whether a value has the whsec_<base64> shape of a Recall.ai workspace secret. */
export function isWebhookSecret(secret: string): boolean {
  return secret.startsWith(PREFIX) && Buffer.from(secret.slice(PREFIX.length), "base64").length > 0;
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Verifies the Svix-style webhook signature Recall.ai sends on the websocket upgrade. */
export function verifyRecallSignature(secret: string, headers: SignedHeaders, nowMs: number): SignatureResult {
  const key = secret.startsWith(PREFIX) ? Buffer.from(secret.slice(PREFIX.length), "base64") : Buffer.alloc(0);
  if (key.length === 0) return { ok: false, reason: "invalid_secret" };
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) return { ok: false, reason: "missing_headers" };
  const seconds = Number(timestamp);
  if (!Number.isInteger(seconds)) return { ok: false, reason: "bad_timestamp" };
  if (Math.abs(nowMs / 1000 - seconds) > TOLERANCE_SECONDS) return { ok: false, reason: "stale_timestamp" };
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).digest("base64");
  const matched = signature
    .split(" ")
    .map((entry) => entry.split(","))
    .filter(([version]) => version === "v1")
    .map(([, value]) => equal(value ?? "", expected));
  return matched.some(Boolean) ? { ok: true } : { ok: false, reason: "bad_signature" };
}
