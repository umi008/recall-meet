# recall-meet

[![ci](https://github.com/umi008/recall-meet/actions/workflows/ci.yml/badge.svg)](https://github.com/umi008/recall-meet/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An [MCP](https://modelcontextprotocol.io) server that sends a [Recall.ai](https://www.recall.ai) bot to a Google Meet, Zoom or Microsoft Teams call and lets your AI client follow the transcript and chat live, then keep the recording.

Meeting notes tools summarize after the call. This one gives the assistant the meeting while it is happening, so you can ask "what did they just decide?" mid-call. Everything the bot captures is written to plain files on your machine.

## How it works

```
Meet / Zoom / Teams
        │  bot joins, records, transcribes
        ▼
   Recall.ai ──wss──► tunnel (ngrok or your own) ──► daemon (127.0.0.1:8787)
                                                          │ appends
                                                          ▼
                                            ~/meetings/<bot_id>/*.jsonl
                                                          ▲ reads
   MCP client ◄──stdio──► recall-meet-mcp ───────────────┘
                              │ REST
                              └──► Recall.ai API (create bot, status, leave, download)
```

Two processes share a folder. The daemon (`recall-meet daemon`) is a background service that receives Recall's live events through the tunnel. The MCP server (`recall-meet-mcp`) is started by each client session, reads those files and calls the Recall.ai API. See [docs/decisions.md](docs/decisions.md) for why they are separate.

## Features

- Nine tools to join, follow, inspect, leave, save and delete, all with titles, annotations and output schemas.
- Incremental reads: pass `next_cursor` back to get only new transcript lines and chat messages.
- Meetings as MCP resources (`meeting://{bot_id}/transcript`, `meeting://{bot_id}/chat`) and two prompts.
- Three transcription modes, from seconds-latency multilingual to English-only low latency.
- Credit-safe defaults: the bot leaves on its own when nobody joins, everyone leaves or it is alone and silent.
- Scheduled joins, a join notice in the meeting chat, and timed retention of media on Recall.ai.
- A `recall-meet` CLI that configures, installs a systemd user service or macOS LaunchAgent, and diagnoses the setup.
- Signed websocket verification, owner-only file permissions, and JSON logs with redaction.

## Requirements

- Node.js 22 or newer.
- A [Recall.ai](https://www.recall.ai) account and API key.
- A public tunnel to the daemon. The default is [ngrok](https://ngrok.com) with its free static dev domain; any HTTPS tunnel works with `TUNNEL=manual`.
- Linux (systemd) or macOS (launchd) for the background service. On Windows use WSL2. Without a service manager, run `recall-meet daemon` yourself.

## Quick start

```bash
npm install --global recall-meet-mcp
recall-meet setup
```

`recall-meet setup` asks for your Recall.ai API key, region, optional webhook secret and tunnel settings (secrets are not echoed), writes the config file with mode 0600, generates `WS_TOKEN`, installs and starts the service, and runs `recall-meet doctor`. Pass `--non-interactive` with flags to script it; run `recall-meet --help` for the list.

The service runs the installed copy of the package, so install it globally rather than through `npx`. Then register the MCP server in your client; `npx -y recall-meet-mcp` runs it without a global install.

### Claude Code

```bash
claude mcp add --scope user recall-meet -- npx -y recall-meet-mcp
```

### Claude Desktop and Cursor

```json
{
  "mcpServers": {
    "recall-meet": { "command": "npx", "args": ["-y", "recall-meet-mcp"] }
  }
}
```

### VS Code

```json
{
  "servers": {
    "recall-meet": { "type": "stdio", "command": "npx", "args": ["-y", "recall-meet-mcp"] }
  }
}
```

### OpenCode

```json
{
  "mcp": {
    "recall-meet": { "type": "local", "command": ["npx", "-y", "recall-meet-mcp"] }
  }
}
```

Then ask: "Join this meeting: https://meet.google.com/abc-defg-hij". In Google Meet someone must admit the bot.

## Configuration

Values come from the config file `~/.config/recall-meet/config.env` (override the path with `RECALL_MEET_CONFIG`) and from environment variables, which win. [config.env.example](config.env.example) lists the keys without values.

| Key                     | Default            | Description                                                                    |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------ |
| `RECALL_API_KEY`        | none (required)    | Recall.ai API key.                                                             |
| `RECALL_REGION`         | `us-east-1`        | Recall.ai region, the `<region>.recall.ai` host.                               |
| `RECALL_WEBHOOK_SECRET` | none               | Workspace secret `whsec_...`; when set, websocket signatures are verified.     |
| `WS_TOKEN`              | generated by setup | Shared token in the websocket URL; checked only when no webhook secret is set. |
| `TUNNEL`                | `ngrok`            | `ngrok` (in-process) or `manual` (you run the tunnel and set `PUBLIC_URL`).    |
| `NGROK_AUTHTOKEN`       | none               | Required for `TUNNEL=ngrok`.                                                   |
| `NGROK_DOMAIN`          | none               | Static ngrok domain; also used to find the public URL.                         |
| `PUBLIC_URL`            | none               | Public base URL of your own tunnel; required for `TUNNEL=manual`.              |
| `RECEIVER_PORT`         | `8787`             | Local port the daemon listens on (127.0.0.1 only).                             |
| `MEETINGS_DIR`          | `~/meetings`       | Where meeting files are stored.                                                |
| `BOT_NAME`              | `Notetaker`        | Default bot display name; `join_meeting` can override it.                      |
| `RETENTION_HOURS`       | `168`              | Hours Recall.ai keeps the media before deleting it.                            |
| `JOIN_MESSAGE`          | none               | Chat notice the bot posts and pins when it joins; empty sends nothing.         |
| `LOG_LEVEL`             | `info`             | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`.                |

## Tools

| Tool                | Purpose                                                                                      | Annotations                         |
| ------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------- |
| `join_meeting`      | Send a bot to a meeting now, or at `join_at` (more than 10 minutes ahead). Returns `bot_id`. | write, not idempotent, open world   |
| `get_transcript`    | Transcript lines since `cursor`, with `next_cursor` and stream health.                       | read-only, idempotent, local        |
| `get_chat`          | Chat messages since `cursor`.                                                                | read-only, idempotent, local        |
| `meeting_status`    | Recall bot status, stream health, who is in the call.                                        | read-only, idempotent, open world   |
| `list_meetings`     | Locally stored meetings, newest first.                                                       | read-only, idempotent, local        |
| `leave_meeting`     | Remove the bot from the call.                                                                | destructive, idempotent, open world |
| `save_recording`    | After status `done`: download video, final transcript, participants, speaker timeline.       | write, idempotent, open world       |
| `send_chat_message` | Post a message in the meeting chat as the bot (up to 4096 characters).                       | write, not idempotent, open world   |
| `delete_recording`  | Permanently delete the recording stored by Recall.ai. Local files are kept.                  | destructive, idempotent, open world |

Resources: `meeting://{bot_id}/transcript` and `meeting://{bot_id}/chat` (Markdown, listed and completable).

Prompts: `summarize_meeting` (`bot_id`, optional `focus`) and `follow_meeting` (`bot_id`).

Meeting files in `~/meetings/<bot_id>/`: `meta.json`, `status.json`, `transcript.jsonl`, `chat.jsonl`, `participants.jsonl`, and after `save_recording` also `video.mp4`, `transcript.final.json`, `transcript.md`, `chat.md`, `participants.json`, `speaker_timeline.json`.

## Transcription modes

| Mode                 | Engine                                       | Languages          | Latency        |
| -------------------- | -------------------------------------------- | ------------------ | -------------- |
| `realtime` (default) | AssemblyAI universal streaming, multilingual | auto-detected      | seconds        |
| `accurate`           | Recall.ai streaming, prioritize accuracy     | any, auto-detected | about 3-10 min |
| `fast_en`            | Recall.ai streaming, low latency             | English only       | about 1-3 s    |

`realtime` needs your AssemblyAI API key in the Recall.ai dashboard (Transcription). Chat and join/leave events are always real time, whatever the mode.

## Costs

Recall.ai bills bot time from joining until it is done, waiting room included, at about $0.50 per hour. `accurate` and `fast_en` use Recall.ai transcription, about $0.15 per hour. `realtime` transcription is billed by AssemblyAI. Media stays on Recall.ai storage for free for 7 days (`RETENTION_HOURS`). Check current prices on the Recall.ai pricing page.

The default `automatic_leave` ends the bot after 5 minutes in the waiting room, 10 minutes with nobody joining, 30 seconds after everyone leaves (after the first 5 minutes), and 15 minutes of silence (after the first 5 minutes), so a forgotten bot does not keep billing.

## Security and privacy

- Meeting audio and video go to Recall.ai, and in `realtime` mode to AssemblyAI through Recall.ai. The transcript and chat are then sent to your tunnel and stored locally. This project sends no telemetry.
- The daemon listens on 127.0.0.1 only. The tunnel makes `/ws` reachable from the internet; with `TUNNEL=ngrok`, ngrok relays that traffic.
- With `RECALL_WEBHOOK_SECRET` set, each websocket upgrade must carry a valid Recall signature (HMAC-SHA256, constant-time compare, five-minute tolerance). Without it, a random `WS_TOKEN` in the URL is required. Setting the secret is recommended.
- The config directory is 0700 and the config file 0600; meeting folders are 0700 and files 0600. `recall-meet doctor` flags a config file that is too open.
- Logs are JSON lines with metadata only. Transcript and chat text, participant names, meeting URLs and query strings are never logged; tokens, secrets and API keys are redacted.
- Retention: Recall.ai deletes media after `RETENTION_HOURS`. Use `delete_recording` to delete it earlier; local copies stay until you remove the folder.
- Tell participants that the meeting is recorded. `JOIN_MESSAGE` posts a notice in the chat when the bot joins.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Troubleshooting

- Run `recall-meet doctor` (or `recall-meet doctor --json`). It checks Node, the config file mode and keys, the webhook secret, the local and public health endpoints, the Recall.ai API key and the service.
- `recall-meet status` and `recall-meet logs -f` show the service state and its JSON logs.
- If the tunnel drops, Recall.ai retries the websocket for about 90 seconds. After that, live data stops but Recall.ai keeps recording: run `save_recording` after the call.
- If the bot does not appear in Google Meet, someone has to admit it from the waiting room.
- `join_meeting` checks the receiver and the tunnel first and tells you which one is unreachable.
- Recall.ai answers 507 or 429 when it is out of ad-hoc capacity or rate limited; the client retries up to three times honoring `Retry-After`. Use `join_at` to schedule a bot more than 10 minutes ahead and avoid 507.

## Development

Requires Node as pinned in `package.json` (`devEngines`) and pnpm; pnpm downloads both.

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
pnpm audit --audit-level high
```

`sh scripts/ci.sh` runs the same gates as CI, including the secrets scan. Run `uvx --python 3.15 pre-commit install` once to enable the commit hooks. Try the server with the MCP Inspector:

```bash
pnpm build
npx @modelcontextprotocol/inspector node dist/mcp.js
```

Structure and code rules are in [AGENTS.md](AGENTS.md); decisions are in [docs/decisions.md](docs/decisions.md); the engineering standard is in [docs/Engineering_standards.md](docs/Engineering_standards.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
