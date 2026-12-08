# @voice-coder/middleware

Deterministic voice middleware. It runs **in the client** (the web app's `AppController`) and is pure: no I/O, no timers, no model calls on the critical path.

- `parseCommand`: whole-utterance built-in commands (`recap` / "Claude recap", `done`, `rewind`), checked before any other routing.
- `RecapBook`: turn log + recap mode. `start()` gives the last 3 turns (≤4 sentences) and `step()` goes one turn further back. Answers are instant: model text (Haiku, via the web host) when it was prefetched, otherwise built from the turns' voice replies. Each turn prefetches the window and each step prefetches the next.
- `ProgressLoop`: on a prompt, "Working on <gist> now." at once. Then, after each 5 s of silence, the newest update (tool call in plain words, or short narration), else "Continuing to work on this." It stops at `turn_end`.

```bash
npm test -w @voice-coder/middleware   # 11
```
