# @voice-coder/agent-server

The backend: the coding agent and nothing else. No web app, no audio, no middleware.

| Route | Auth | What |
|---|---|---|
| `GET /healthz` | none | liveness + session count (Railway health check) |
| `WS /api/agent` | subprotocols `voice-coder.v1`, `token.<b64url code>`, `session.<id>` | agent gateway (`src/protocol.ts`) |

**Session isolation** (`SessionRegistry`): every client session id gets its own `AgentSession` (history, turn lock, open question) and its own workspace `<WORKSPACE_DIR>/<id>`. Reconnecting with the same id resumes. Several tabs of one session share events. Detached, idle sessions are dropped after `SESSION_IDLE_MINUTES`, and new sessions are refused (close 4429) beyond `MAX_SESSIONS`. `WORKSPACE_SHARED=1` puts every session in `WORKSPACE_DIR` itself, for one person on their own project locally.

The agent runs Sonnet at `high` effort by default (`AGENT_MODEL`, `AGENT_EFFORT`). Its bash tool never sees secret env vars.

```bash
npm start -w @voice-coder/agent-server   # $PORT (default 8788), 0.0.0.0; reads repo-root .env
npm test -w @voice-coder/agent-server    # real sockets, real sessions + tools, fake model (10)
```
