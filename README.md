# Voice Coder

Voice-controlled coding agent — screen-free coding for drives, walks, showers.

## Layout
Two services. The backend is the coding agent only; everything voice-related runs on the client.
- `packages/web` — the app (Claude Design, Nocturne): voice + text modes, karaoke, peek, client middleware, Deepgram speech in the browser.
- `packages/middleware` — deterministic client middleware: commands, recap book, progress loop.
- `packages/deepgram` — Deepgram client (live STT, streaming TTS, tokens), same code in the browser and Node.
- `packages/web-host` — front-end service: serves the app, short-lived Deepgram tokens, recap summaries (Sonnet 5.5, medium).
- `packages/agent-server` — backend: one isolated coding-agent session per client session id, over WebSocket.
- `packages/coding-agent` — pi-style agent (read/write/edit/bash), dual text+voice responses.
- `packages/repo-rules` — deploy-rule checker.

## Repo rules (Railway)
No hardcoded secrets, dynamic port binding (`$PORT` on `0.0.0.0`), no local databases in prod. Details in `CLAUDE.md`; `npm run check:rules` enforces them and runs first in `npm test`. Env variable names are listed in `.env.example`.

## Run it locally
```bash
npm install
cp .env.example .env    # set APP_ACCESS_TOKEN (4+ chars, typed once per device); keys can also come from ~/.claude/settings.json
npm run app             # builds the web app, starts the agent server (:8788) and the web host (http://localhost:8787)
```
Open http://localhost:8787 and enter the access code. Mic access works on `localhost`; from a phone on your LAN the browser needs HTTPS, so test the phone path after deploy (or through a tunnel).
`npm run dev` runs Vite with hot reload and proxies `/api` to the web host (start both with `node scripts/app.mjs`).

## API keys
- Anthropic: `ANT_API_KEY` env → `ANTHROPIC_API_KEY` env → `env.ANT_API_KEY` in `~/.claude/settings.json` (local dev only).
- Deepgram: `DEEPGRAM_API_KEY` (alias `DEEPGRAM_KEY`) env → same names under `env` in `~/.claude/settings.json` (local dev only).

On Railway: `APP_ACCESS_TOKEN` and `ANT_API_KEY` on both services, `DEEPGRAM_API_KEY` and `AGENT_URL` on the web host. Locally, both services also read keys from `~/.claude/settings.json`.

## Commands
```bash
npm install
npm run typecheck
npm run check:rules # deploy rules: secrets, ports, local DBs
npm test            # rules check, then offline tests (scripted model, real tools, temp dirs)
npm run test:live   # real Anthropic + Deepgram APIs, uses the key resolution above
npm run test:live -w @voice-coder/deepgram   # Deepgram only
npm run repl -w @voice-coder/coding-agent -- <projectDir>
npm run app                               # build web + start agent server and web host (http://localhost:8787)
npm run dev                               # Vite dev server (proxies /api to :8787)
npm run test:e2e -w @voice-coder/web      # Playwright browser e2e
```
