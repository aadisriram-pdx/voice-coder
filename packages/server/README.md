# @voice-coder/server

The app server: serves the built web app, runs the coding agent (and, later, the middleware) in-process, exposes the agent over a WebSocket gateway, and proxies Deepgram speech so the browser never holds a key.

| Route | Auth | What |
|---|---|---|
| `GET /healthz` | none | liveness (Railway health check) |
| `GET /api/session` | Bearer access code | `{ workspaceLabel, deepgram }` — the app's access check |
| `WS /api/agent` | `token.<b64url>` subprotocol | agent gateway (`src/protocol.ts`) |
| `WS /api/stt` | same | relay to Deepgram live STT (nova-3, interim results, endpointing 300 ms, utterance end 1 s) |
| `POST /api/tts` | Bearer | `{text}` → Deepgram Aura-2 MP3 |
| `GET *` | none | `packages/web/dist`, SPA fallback |

One shared `AgentSession` per server: events go to every client, results to the requester. The agent's bash tool runs with secret env vars scrubbed.

## Config (env; see `.env.example`)
`APP_ACCESS_TOKEN` (required, 16+ chars), `ANT_API_KEY` (or `~/.claude/settings.json` locally), `DEEPGRAM_API_KEY` (optional), `WORKSPACE_DIR` (default repo-root `./workspace`), `PORT` (default 8787; bound on 0.0.0.0).

```bash
npm run app                      # repo root: build web + start this server (loads repo-root .env)
npm test -w @voice-coder/server  # real server + real AgentSession/tools, fake model, fake Deepgram (14)
```
