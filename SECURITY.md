# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: Security tab, "Report a vulnerability" (private vulnerability reporting) on https://github.com/umi008/recall-meet. Do not open a public issue for a security problem. Expect an acknowledgement within a few days.

Only the latest released version is supported.

## Data this project handles

- Credentials in `~/.config/recall-meet/config.env`: Recall.ai API key, optional Recall webhook secret, websocket token, optional ngrok authtoken. The file is written with mode 0600 in a 0700 directory.
- Meeting content in `~/meetings/<bot_id>/`: live transcript, chat and participant events, and after `save_recording` the video, final transcript and speaker timeline. Directories are 0700 and files 0600.
- Logs contain metadata only (event names, bot ids, trace ids). Transcript text, chat text, participant names, meeting URLs and query strings are never logged, and token, secret and API key fields are redacted.

Meeting audio and video are processed by Recall.ai (and AssemblyAI in the default `realtime` transcription mode). The websocket receiver is exposed to the internet through the tunnel you configure and authenticates every connection with Recall's signed headers or a shared token. See the Security and privacy section of the README for details.

## If a secret leaks

Rotate it at the provider (Recall dashboard, ngrok dashboard) and run `recall-meet setup` again. Deleting a file from git history does not revoke a leaked secret.
