# Voice Coder

Voice-controlled coding agent — screen-free coding for drives, walks, showers.

## Layout
- `packages/coding-agent` — pi-style agent (read/write/edit/bash), dual text+voice responses.

## API key
Resolution order: `ANT_API_KEY` env → `ANTHROPIC_API_KEY` env → `env.ANT_API_KEY` in `~/.claude/settings.json` (local dev only).
On Railway, set `ANT_API_KEY` as a service variable.

## Commands
```bash
npm install
npm run typecheck
npm test            # offline: scripted model, real tools, temp dirs
npm run test:live   # real Anthropic API, uses the key resolution above
npm run repl -w @voice-coder/coding-agent -- <projectDir>
```
