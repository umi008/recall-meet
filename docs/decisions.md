# Decisions

Only structural or hard-to-reverse decisions. They are not rewritten: a new one supersedes the old one and only the old one's status changes (`accepted` or `superseded by NNNN`).

## ADR 0001: separate daemon instead of an MCP-hosted receiver

**Date:** 2026-12-17 · **Status:** accepted

**Context.** Recall.ai pushes live events to a websocket endpoint that must stay up for the whole meeting. An MCP stdio server lives and dies with the client session, and every client session starts its own copy.

**Decision.** A single background daemon (`recall-meet daemon`, installed as a systemd user service or a macOS LaunchAgent) owns the receiver and the tunnel and writes meeting files to disk. The MCP server only reads those files and calls the Recall.ai API. The port bind on 127.0.0.1 is the single-instance guard.

**Rejected alternatives.**

- Receiver inside the MCP process: events are lost when the session closes, and several sessions fight for the port.
- Polling the Recall.ai API only: no live transcript, only the final one after the call.

## ADR 0002: file-based JSONL store

**Date:** 2026-12-17 · **Status:** accepted

**Context.** Two processes (daemon and any number of MCP servers) share meeting data on one machine, and users want to read or grep it without the server.

**Decision.** One folder per bot under `~/meetings`, with append-only `transcript.jsonl`, `chat.jsonl` and `participants.jsonl`, and atomically written JSON snapshots. Cursors are line numbers. Modes are 0700 for folders and 0600 for files.

**Rejected alternatives.**

- SQLite: a native dependency and a locking story for no query need.
- In-memory state shared over IPC: lost on restart and invisible to other tools.

## ADR 0003: in-process ngrok tunnel plus a manual tunnel option

**Date:** 2026-12-17 · **Status:** accepted

**Context.** Recall.ai needs a public wss URL. The free ngrok dev domain is stable and free, but users already run other tunnels.

**Decision.** The daemon opens the tunnel in process through `@ngrok/ngrok` and records the public URL in `state.json`. `TUNNEL=manual` with `PUBLIC_URL` skips ngrok for any user-run tunnel.

**Rejected alternatives.**

- Spawning the ngrok binary: another process to supervise and an external install.
- ngrok only: locks out Cloudflare Tunnel, Tailscale Funnel and similar.

## ADR 0004: signature verification with a token fallback

**Date:** 2026-12-17 · **Status:** accepted

**Context.** The receiver is reachable from the internet. Recall.ai signs the websocket upgrade with the workspace secret, but the secret is optional for users.

**Decision.** With `RECALL_WEBHOOK_SECRET` set, the receiver verifies the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers (HMAC-SHA256, constant-time compare, five-minute tolerance) and ignores the query token. Without it, a random `WS_TOKEN` in the URL is required. Queries and URLs are never logged.

**Rejected alternatives.**

- Token only: a leaked URL grants write access.
- Signature only: blocks users who have not created a workspace secret.

## ADR 0005: W3C traceparent and pino instead of bundling the OpenTelemetry SDK

**Date:** 2026-12-17 · **Status:** accepted

**Context.** The standard asks for a `trace_id` in every JSON log line and a `traceparent` on outgoing calls. The OpenTelemetry SDK adds many dependencies to a small stdio server that has no collector.

**Decision.** Generate a W3C trace context per tool call and per connection, log its `trace_id` with pino (one JSON event per line, redaction on) and send `traceparent` to Recall.ai. Adding the OpenTelemetry SDK later only has to replace `newTrace`.

**Rejected alternatives.**

- Full OpenTelemetry SDK: heavy install for users who never export traces.
- Free-text logs: not machine readable and no correlation.

## ADR 0006: compiled `dist/` for npm

**Date:** 2026-12-17 · **Status:** accepted

**Context.** Node refuses to run TypeScript from under `node_modules`, and `npx` runs the package from there.

**Decision.** Publish JavaScript compiled by `tsc` into `dist/`, with `bin` entries pointing at `dist/mcp.js` and `dist/cli.js`. `prepack` builds, and `files` limits the tarball. Development runs the same code through Vitest.

**Rejected alternatives.**

- Shipping `.ts` and relying on type stripping: fails under `node_modules`.
- Bundling with esbuild: one more tool for a package with no browser target.

## ADR 0007: AssemblyAI realtime as the default transcription

**Date:** 2026-12-17 · **Status:** accepted

**Context.** Following a live meeting needs lines within seconds, and users talk in more than one language. Recall's own streaming either lags by minutes (accurate) or is English only (fast).

**Decision.** `join_meeting` defaults to `realtime`: AssemblyAI universal streaming multilingual with language detection, configured through Recall.ai. `accurate` and `fast_en` stay available per call. The AssemblyAI key lives in the Recall dashboard, not in this project.

**Rejected alternatives.**

- `accurate` by default: transcript arrives about 3 to 10 minutes late.
- `fast_en` by default: English only.
