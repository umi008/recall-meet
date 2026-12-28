import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyRecallSignature } from "../src/signature.ts";

const KEY = Buffer.from("super-secret-signing-key");
const SECRET = `whsec_${KEY.toString("base64")}`;
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const seconds = (ms: number) => String(Math.floor(ms / 1000));

const sign = (id: string, timestamp: string, key: Buffer = KEY) =>
  `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.`).digest("base64")}`;

const headers = (overrides: Partial<Record<"id" | "timestamp" | "signature", string>> = {}) => {
  const timestamp = overrides.timestamp ?? seconds(NOW);
  const id = overrides.id ?? "msg_1";
  return { id, timestamp, signature: overrides.signature ?? sign(id, timestamp) };
};

describe("verifyRecallSignature", () => {
  it("accepts a correctly signed upgrade", () => {
    expect(verifyRecallSignature(SECRET, headers(), NOW)).toEqual({ ok: true });
  });

  it("accepts any v1 signature in a rotated, space-separated list", () => {
    const old = sign("msg_1", seconds(NOW), Buffer.from("old-key"));
    const list = `${old} v2,ignored ${sign("msg_1", seconds(NOW))}`;
    expect(verifyRecallSignature(SECRET, headers({ signature: list }), NOW)).toEqual({ ok: true });
  });

  it("rejects a signature made with another secret", () => {
    const wrong = sign("msg_1", seconds(NOW), Buffer.from("other"));
    expect(verifyRecallSignature(SECRET, headers({ signature: wrong }), NOW)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("rejects a signature for a different id or timestamp", () => {
    const forged = sign("msg_2", seconds(NOW));
    expect(verifyRecallSignature(SECRET, headers({ signature: forged }), NOW)).toMatchObject({ ok: false });
  });

  it("ignores entries that are not v1 or are malformed", () => {
    expect(verifyRecallSignature(SECRET, headers({ signature: "v2,abc nonsense v1" }), NOW)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("rejects timestamps outside the five minute window in both directions", () => {
    for (const offset of [-301_000, 301_000]) {
      const timestamp = seconds(NOW + offset);
      expect(verifyRecallSignature(SECRET, headers({ timestamp }), NOW)).toEqual({
        ok: false,
        reason: "stale_timestamp",
      });
    }
    expect(verifyRecallSignature(SECRET, headers({ timestamp: seconds(NOW - 299_000) }), NOW)).toEqual({ ok: true });
  });

  it("rejects a timestamp that is not an integer", () => {
    expect(verifyRecallSignature(SECRET, headers({ timestamp: "yesterday" }), NOW)).toEqual({
      ok: false,
      reason: "bad_timestamp",
    });
  });

  it("rejects missing headers", () => {
    for (const missing of ["id", "timestamp", "signature"] as const) {
      expect(verifyRecallSignature(SECRET, { ...headers(), [missing]: undefined }, NOW)).toEqual({
        ok: false,
        reason: "missing_headers",
      });
    }
  });

  it("rejects a secret without the whsec_ prefix or key material", () => {
    for (const secret of ["", "plain", "whsec_"]) {
      expect(verifyRecallSignature(secret, headers(), NOW)).toEqual({ ok: false, reason: "invalid_secret" });
    }
  });
});
