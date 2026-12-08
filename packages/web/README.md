# @voice-coder/web

Phone-app front end, rendered in a 6.1" (390×844 CSS px) device frame centred on the page for demos.
Runs against an in-browser mock agent until the middleware exists.

## Modules (one direction of dependency: ui → app → {gateway, speech, conversation})
| Module | Role | Depends on |
|---|---|---|
| `src/gateway/` | `AgentGateway` port; `WebSocketGateway` (the real one, to `packages/server`); `MockGateway` (in-browser, `?gateway=mock`) | agent contract + server protocol (type-only) |
| `src/speech/` | `SpeechInput` / `SpeechOutput` ports; Deepgram adapters via the server proxy (default when the server has a key); Web Speech fallback; fakes | — |
| `src/conversation/` | Pure reducer (events → transcript, questions/answers), `parseAnswer`, `codeBlocks`, `karaoke.ts` | gateway types |
| `src/app/` | `AppController` (UI state, input routing, playback, barge-in), `barge-in.ts` (echo guard), `access.ts` (access code), `compose.ts` (only place that reads the URL / picks adapters) | the three above |
| `src/ui/` | `Root` (access gate) + React views over `AppController`; Nocturne tokens + Phosphor | app |

## Behaviour
- **The real app**: served by `packages/server`. First visit asks for the access code (or take it once from `?code=` in a link); it is remembered on the device.
- **Voice mode (karaoke)**: the reply's `voice` text is spoken (Deepgram Aura-2) and shown like lyrics; code from the `text` reply shows as a card, never read aloud. Speech in is Deepgram nova-3 with endpointing: the utterance ends by itself when you stop talking (tap the orb to send early).
- **The user always wins (barge-in)**: while a reply plays the mic stays armed. The first speech that isn't the agent's own echo pauses playback and is routed like any utterance — prompt, steer, answer, or "stop". A false alarm resumes playback. `?bargein=0` turns it off.
- **Orb**: tap to talk; while speaking, tap pauses/resumes. Skip, speed 1× / 1.25× / 1.5×, Stop while working.
- **Questions**: spoken after the voice text; answer by voice ("two", even mid-read), tap or typed number; anything else is a free-form answer.
- **Peek**: transcript over voice without stopping audio; pull-down / sheet / split chosen in the peek header (remembered).
- **Text mode**: markdown + code cards, tool rows, question cards, composer (steer/stop/answer). Never speaks.
- **Layout**: full screen on phones (safe areas), a 390×844 panel on wide screens.

## URL params
`?gateway=mock` in-browser agent · `?speech=fake|web` · `?fast=1` · `?mode=text` · `?peek=pulldown|sheet|split` · `?bargein=0` · `?code=…` (one-time unlock)

## Commands
```bash
npm run app                            # repo root: build + serve on :8787
npm run dev -w @voice-coder/web        # Vite dev server, /api proxied to :8787
npm test -w @voice-coder/web           # 54 node tests (incl. WebSocketGateway against the real server)
npm run test:e2e -w @voice-coder/web   # 18 Playwright tests: UI on the mock agent + the real server path
                                       #   (npx playwright install chromium, or PW_CHROME_PATH=/path/to/chrome)
```

## Next
- Ask-flow (bookmarks), progress loop, recap/rewind, shelf — `architecture/voice-flows.md`.
