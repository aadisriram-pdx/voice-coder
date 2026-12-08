# Voice Coder

Voice-controlled coding agent — screen-free coding for drives, walks, showers.

## Layout
- `packages/coding-agent` — pi-style agent (read/write/edit/bash), dual text+voice responses.
- `packages/web` — phone-frame web front end (voice + text modes); mock agent gateway until the middleware lands.
- `packages/deepgram` — Deepgram client: TTS, prerecorded + live STT (endpointing), browser tokens.
- `packages/repo-rules` — deploy-rule checker (see below).

## Repo rules (Railway)
No hardcoded secrets, dynamic port binding (`$PORT` on `0.0.0.0`), no local databases in prod. Details in `CLAUDE.md`; `npm run check:rules` enforces them and runs first in `npm test`. Env variable names are listed in `.env.example`.

## API keys
- Anthropic: `ANT_API_KEY` env → `ANTHROPIC_API_KEY` env → `env.ANT_API_KEY` in `~/.claude/settings.json` (local dev only).
- Deepgram: `DEEPGRAM_API_KEY` (alias `DEEPGRAM_KEY`) env → same names under `env` in `~/.claude/settings.json` (local dev only).

On Railway, set `ANT_API_KEY` and `DEEPGRAM_API_KEY` as service variables.

## Commands
```bash
npm install
npm run typecheck
npm run check:rules # deploy rules: secrets, ports, local DBs
npm test            # rules check, then offline tests (scripted model, real tools, temp dirs)
npm run test:live   # real Anthropic + Deepgram APIs, uses the key resolution above
npm run test:live -w @voice-coder/deepgram   # Deepgram only
npm run repl -w @voice-coder/coding-agent -- <projectDir>
npm run dev -w @voice-coder/web           # front end at http://localhost:5173
npm run test:e2e -w @voice-coder/web      # Playwright browser e2e
```
