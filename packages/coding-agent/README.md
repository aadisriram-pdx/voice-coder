# @voice-coder/coding-agent

A coding agent modeled on pi, with four tools: `read`, `write`, `edit` and `bash`. Every turn returns two responses:

- **text**: the full markdown reply, for the screen and for reviewing later.
- **voice**: 2–4 short plain sentences with no code, paths or URLs. This is what the middleware sends to TTS.

Zero runtime dependencies. Requires Node ≥ 22.18, which runs the `.ts` files directly.

## Contract (what the middleware uses)

```ts
const session = new AgentSession({ cwd, model: createAnthropicClient({ apiKey }) });
session.subscribe((event: AgentEvent) => { /* tool progress, steering, turn_end */ });
const result: TurnResult = await session.prompt('fix the failing test');
result.response.text;  // show in app
result.response.voice; // speak
session.steer('actually, skip the docs'); // while running
session.abort();                          // while running

// Structured questions: answer with a normal prompt
if (result.question) await session.prompt(formatAnswer(result.question, { kind: 'option', index: 0 }));

// Checkpoint + fork: seed a new session from a stored history
const cp = session.messagesSnapshot();
const fork = new AgentSession({ cwd, model, initialMessages: cp }); // throws InvalidHistoryError if unsendable
```

State machine: `idle → running → idle`.

- `prompt()` while running throws `AgentBusyError`.
- `steer()` and `abort()` while idle return `false`.
- After a turn starts, `prompt()` always resolves; it never rejects. Status is one of `completed | aborted | error | max_iterations`, and every result carries a `DualResponse`.

| Concern | Behavior |
|---|---|
| Dual response | The model's final message carries `<text_response>` and `<voice_response>` tags. If voice is missing, one extra no-tools rewrite call fills it, falling back to a heuristic. `toSpeakable()` always sanitizes voice. |
| Steering | Queued text is injected before the next model call, prefixed `[User interjection…]`. Tool calls left in the current batch are skipped. A steer that arrives during the final model call reopens the turn. |
| Abort | Kills the in-flight model fetch and the bash process group. Every `tool_use` still gets a `tool_result`, so history stays valid. |
| Questions | Optional `<ask_user>` JSON section → `TurnResult.question` (`{ question, options[{label, description?, recommended}] }`, 2–6 options, ≤1 recommended). Invalid payload → `question` absent, `questionError` set. Never leaks into text or voice; voice is lead-in only. Answers go back via `formatAnswer()` (prefix `[Answer to your question]`). |
| Seeding | `initialMessages` is validated (`validateHistory`) and deep-copied. `messagesSnapshot()` returns a deep copy, safe to store. Turn ids restart at `turn-1` per session; checkpoint keys belong to the middleware. |
| Ownership | The agent owns only the LLM history (`session.messages`). Transcript, recap window and voice/text mode belong to the middleware. |

## Tools

| Tool | Args | Notes |
|---|---|---|
| read | path, offset?, limit? | Capped at 2000 lines or 50KB, with a continuation hint. Errors on binaries and directories. |
| write | path, content | Creates parent dirs and overwrites. |
| edit | path, oldText, newText | Exact match that must be unique. Tolerates CRLF files. |
| bash | command, timeout? (s) | Keeps the tail 2000 lines / 50KB. Non-zero exit is an error. Default timeout 120s. Kills the whole process group. |

## Commands

```bash
npm run typecheck
npm test                                        # unit + e2e (scripted model, real tools, temp dirs)
npm run test:live                               # real model smoke test (skips if no key)
npm run repl -- ../some-project
```

`AGENT_MODEL` overrides the default model (`claude-sonnet-5-5`). `AGENT_EFFORT` (`low|medium|high|xhigh|max`) overrides the default effort (`low`), sent as `output_config.effort`.

API key resolution (`resolveApiKey` / `requireApiKey`): `ANT_API_KEY` env → `ANTHROPIC_API_KEY` env → `env.ANT_API_KEY` in `~/.claude/settings.json`. Railway sets `ANT_API_KEY`; local dev uses the settings file. The adapter itself still just takes `apiKey`.
