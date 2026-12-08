# Voice Coder

Voice-controlled coding agent — screen-free coding for drives, walks, showers.

## Layout
- `packages/coding-agent` — pi-style agent (read/write/edit/bash), dual text+voice responses.
- `packages/web` — the app (voice + text modes) from the Claude Design handoff; talks to the server over WebSocket, Deepgram speech.
- `packages/server` — app server: serves the web app, runs the agent, WebSocket gateway, Deepgram proxy, access code.
- `packages/deepgram` — standalone Deepgram client + live test harness (TTS, prerecorded + live STT with endpointing, tokens).
- `packages/repo-rules` — deploy-rule checker (see below).

## Repo rules (Railway)
No hardcoded secrets, dynamic port binding (`$PORT` on `0.0.0.0`), no local databases in prod. Details in `CLAUDE.md`; `npm run check:rules` enforces them and runs first in `npm test`. Env variable names are listed in `.env.example`.

## Run it locally
```bash
npm install
cp .env.example .env    # set APP_ACCESS_TOKEN (openssl rand -hex 16), DEEPGRAM_API_KEY, optionally WORKSPACE_DIR
npm run app             # builds the web app, starts the server on http://localhost:8787
```
Open http://localhost:8787 and enter the access code. Mic access works on `localhost`; from a phone on your LAN the browser needs HTTPS, so test the phone path after deploy (or through a tunnel).
`npm run dev` runs Vite with hot reload and proxies `/api` to a server started separately (`npm start -w @voice-coder/server`).

## API keys
- Anthropic: `ANT_API_KEY` env → `ANTHROPIC_API_KEY` env → `env.ANT_API_KEY` in `~/.claude/settings.json` (local dev only).
- Deepgram: `DEEPGRAM_API_KEY` (alias `DEEPGRAM_KEY`) env → same names under `env` in `~/.claude/settings.json` (local dev only).

On Railway, set `ANT_API_KEY` and `DEEPGRAM_API_KEY` as service variables. The server (`npm run app`) reads env and `.env`; the `~/.claude/settings.json` fallback applies to the coding-agent and deepgram test harnesses.

## Commands
```bash
npm install
npm run typecheck
npm run check:rules # deploy rules: secrets, ports, local DBs
npm test            # rules check, then offline tests (scripted model, real tools, temp dirs)
npm run test:live   # real Anthropic + Deepgram APIs, uses the key resolution above
npm run test:live -w @voice-coder/deepgram   # Deepgram only
npm run repl -w @voice-coder/coding-agent -- <projectDir>
npm run app                               # build web + start the server (http://localhost:8787)
npm run dev                               # Vite dev server (proxies /api to :8787)
npm run test:e2e -w @voice-coder/web      # Playwright browser e2e
```
