# @voice-coder/web-host

The front-end service: serves the web app and the few helpers the client-side middleware needs that require secrets. No agent and no audio pass through it.

| Route | Auth | What |
|---|---|---|
| `GET /api/config` | Bearer code | `{ agentUrl, deepgram, recap }`: where the agent server is, and which helpers are on |
| `GET /api/deepgram/token` | Bearer code | short-lived Deepgram token (60 s); the browser streams STT/TTS to Deepgram itself |
| `POST /api/recap` | Bearer code | recap summary (Sonnet 5.5, medium effort), prefetched by the client's RecapBook |
| `GET /healthz`, `GET *` | none | liveness; the built app with SPA fallback |

Keys are optional: without Deepgram the browser uses its own speech API, and without Anthropic recaps are the deterministic ones.

```bash
npm start -w @voice-coder/web-host   # $PORT (default 8787), 0.0.0.0; AGENT_URL (default ws://localhost:8788)
npm test -w @voice-coder/web-host    # real HTTP, fake model and token minter (9)
```
