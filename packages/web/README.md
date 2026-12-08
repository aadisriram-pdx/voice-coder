# @voice-coder/web

Phone-app front end, rendered in a 6.1" (390×844 CSS px) device frame centred on the page for demos.
Runs against an in-browser mock agent until the middleware exists.

## Modules (one direction of dependency: ui → app → {gateway, speech, conversation})
| Module | Role | Depends on |
|---|---|---|
| `src/gateway/` | `AgentGateway` port; `WebSocketGateway` (the real one, to `packages/agent-server`, with this device's session id); `MockGateway` (in-browser, `?gateway=mock`) | agent contract + agent-server protocol (type-only) |
| `src/speech/` | `SpeechInput` / `SpeechOutput` ports; Deepgram adapters talking to Deepgram **directly from the browser** (short-lived token from the web host, PCM via Web Audio, streaming TTS); Web Speech fallback; fakes | `@voice-coder/deepgram` |
| `src/conversation/` | Pure reducer (events → transcript, questions/answers), `parseAnswer`, `codeBlocks`, `karaoke.ts` | gateway types |
| `src/app/` | `AppController` (UI state, input routing, playback, barge-in, and the client middleware: commands, recap, progress loop), `barge-in.ts`, `access.ts` (access code, host config, session id, Deepgram tokens), `compose.ts` (only place that reads the URL / picks adapters) | the three above + `@voice-coder/middleware` |
| `src/ui/` | `Root` (access gate) + React views over `AppController`; Nocturne tokens + Phosphor | app |

## Behaviour
- **The real app**: served by `packages/web-host`, talking to `packages/agent-server`. First visit asks for the access code (or takes it once from `?code=` in a link); it is remembered on the device, as is this device's session id.
- **Voice mode (karaoke)**: the reply's `voice` text is spoken (Deepgram Aura-2) and shown like lyrics; code from the `text` reply shows as a card, never read aloud. Speech in is Deepgram nova-3 with endpointing: the utterance ends by itself when you stop talking (tap the orb to send early).
- **The user always wins (barge-in)**: while a reply plays the mic stays armed. The first speech that isn't the agent's own echo pauses playback and is routed like any utterance — prompt, steer, answer, or "stop". A false alarm resumes playback. `?bargein=0` turns it off.
- **Orb**: tap to talk; while speaking, tap pauses/resumes. Skip, speed 1× / 1.25× / 1.5×, Stop while working.
- **Middleware (client side)**: built-in commands are checked first. "Claude recap" answers instantly with the last 3 turns, using Haiku text if it was prefetched; each further "recap" steps back a turn, and "done" returns. Prompts get "Working on … now." at once, then the latest update after every 5 s of silence. `?progress=0` turns the spoken updates off.
- **Questions**: spoken after the voice text; answer by voice ("two", even mid-read), tap or typed number; anything else is a free-form answer.
- **Peek**: transcript over voice without stopping audio; pull-down / sheet / split chosen in the peek header (remembered).
- **Text mode**: markdown + code cards, tool rows, question cards, composer (steer/stop/answer). Never speaks.
- **Layout**: full screen on phones (safe areas), a 390×844 panel on wide screens.

## URL params
`?gateway=mock` in-browser agent · `?speech=fake|web` · `?fast=1` · `?mode=text` · `?peek=pulldown|sheet|split` · `?bargein=0` · `?progress=0` · `?code=…` (one-time unlock)

## Commands
```bash
npm run app                            # repo root: build + web host :8787 + agent server :8788
npm run dev -w @voice-coder/web        # Vite dev server, /api proxied to the web host on :8787
npm test -w @voice-coder/web           # node tests (incl. WebSocketGateway against the real agent server, middleware)
VC_TIMING_TESTS=1 npm test -w @voice-coder/web   # also the timer-driven ask-flow and open-mic tests (skipped by default)
npm run test:e2e -w @voice-coder/web   # 21 Playwright tests: UI on the mock agent + the real two-service stack
                                       #   (npx playwright install chromium, or PW_CHROME_PATH=/path/to/chrome)
```

## Next
- Ask-flow bookmarks, rewind (needs checkpoints), shelf — `architecture/voice-flows.md`.
