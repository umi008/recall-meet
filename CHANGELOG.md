# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-17

### Added

- MCP server `recall-meet-mcp` over stdio with nine tools (`join_meeting`, `get_transcript`, `get_chat`, `meeting_status`, `list_meetings`, `leave_meeting`, `save_recording`, `send_chat_message`, `delete_recording`), each with a title, annotations and an output schema.
- Meeting resources `meeting://{bot_id}/transcript` and `meeting://{bot_id}/chat`, and prompts `summarize_meeting` and `follow_meeting`.
- `recall-meet` CLI: `setup`, `doctor`, `daemon`, `start`, `stop`, `restart`, `status`, `logs`, `uninstall`, with a systemd user service and a macOS LaunchAgent.
- Receiver with an in-process ngrok tunnel (or a manual tunnel), Recall.ai signature verification with a token fallback, and owner-only file modes.
- Three transcription modes: `realtime` (AssemblyAI multilingual, default), `accurate` and `fast_en`.
- Credit-safe `automatic_leave` defaults, scheduled joins with `join_at`, timed retention and `Retry-After` handling for 429 and 507.
- JSON logs with redaction and W3C `traceparent` propagation.
- Quality gates: ESLint, Prettier, strict TypeScript, Vitest with an 80% coverage floor including branches, property tests, pre-commit hooks, gitleaks and CI.
