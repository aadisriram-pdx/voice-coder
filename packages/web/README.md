# @voice-coder/web

Phone-app front end, rendered in a 6.1" (390×844 CSS px) device frame centred on the page for demos.
Runs against an in-browser mock agent until the middleware exists.

## Modules (one direction of dependency: ui → app → {gateway, speech, conversation})
| Module | Role | Depends on |
|---|---|---|
| `src/gateway/` | `AgentGateway` port (prompt/steer/abort/answer/subscribe) + `MockGateway` with scripted scenarios | agent contract (type-only) |
| `src/speech/` | `SpeechInput` / `SpeechOutput` ports (output reports word progress, pause/resume, rate); Web Speech adapters; fakes | — |
| `src/conversation/` | Pure reducer (events → transcript items, incl. questions/answers), `parseAnswer`, `codeBlocks`, and `karaoke.ts` (transcript + playback → lyric lines) | gateway types |
| `src/app/` | `AppController` (all UI state + input routing + playback), `compose.ts` (only place that reads URL / picks adapters) | the three above |
| `src/ui/` | React views over `AppController` via `useSyncExternalStore`; Nocturne tokens (`nocturne.css`) + Phosphor icons | app |

Agent wire types come from `packages/coding-agent/src/contract.ts` through a tsconfig path alias (`@voice-coder/agent-contract`), type-only — no runtime coupling, no drift.

## Design
Implements the Claude Design handoff "Voice Coding Agent" (Nocturne design system). Approval cards and permission modes from the prototype are intentionally out: the agent only asks questions.

## Behaviour
- **Voice mode (karaoke)**: the reply's `voice` text is spoken and shown like lyrics — sentences go past/active/future, unspoken words in the active sentence are dimmed. Code from the `text` reply appears as a card marked "On screen · not read aloud".
- **Orb**: tap to talk / tap to send (hold = push-to-talk; Space on desktop). While speaking, tap pauses/resumes. Skip finishes the utterance; speed cycles 1× / 1.25× / 1.5×.
- **While the agent runs**: anything said or typed is a **steer**; "stop" / "cancel" / "never mind" **aborts** (Stop button too).
- **Questions** (`TurnResult.question`): spoken after the voice text ("One: …, recommended. Two: …"). Answer by voice ("two", "the first one", a label), by tapping an option, or by typing a number; anything else is a free-form answer. Sent with `gateway.answer()`. Bookmarks and the 2 s option gaps arrive with the ask-flow component.
- **Peek**: the full transcript over voice mode without stopping audio. Three styles (`pulldown` default, `sheet`, `split`), picked on the stage or with `?peek=`.
- **Text mode**: full markdown + code cards, tool rows with expandable output, composer (steer/stop/answer). Never speaks.

## URL params
`?speech=fake` scriptable speech, exposes `window.__vc` · `?fast=1` short mock delays · `?mode=text` · `?peek=pulldown|sheet|split`

## Commands
```bash
npm run dev -w @voice-coder/web        # http://localhost:5173 (Chrome/Safari for speech recognition)
npm test -w @voice-coder/web           # node --test: gateway conformance, reducer, karaoke, controller (36)
npm run test:e2e -w @voice-coder/web   # Playwright, 13 browser e2e (needs: npx playwright install chromium,
                                       #   or PW_CHROME_PATH=/path/to/chrome)
```
Demo script: say "the checkout tests are flaky", then answer "two".

## Next
- Ask-flow component (bookmarks, 2 s gaps, recap of bookmarked options), recap/rewind, shelf mode — see `architecture/voice-flows.md`.
- `WebSocketGateway` once the middleware contract exists; it must pass `test/unit/gateway-conformance.test.ts`.
