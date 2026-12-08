# @voice-coder/deepgram

Thin Deepgram client. Zero runtime deps: global `fetch` and `WebSocket`, so the same code runs in Node and the browser.

```ts
const dg = createDeepgramClient({ auth: { kind: 'key', key } });          // server
const dg = createDeepgramClient({ auth: { kind: 'token', token } });      // browser, token from grantToken()

await dg.speak(text, { encoding: 'linear16', sampleRate: 16000 });      // TTS → { audio, contentType, model, requestId }
await dg.transcribe(audio, { contentType: 'audio/wav' });               // prerecorded STT → { transcript, confidence, duration }
await dg.grantToken({ ttlSeconds: 30 });                                // key auth only; key needs Member permission
await dg.checkAuth();                                                   // free credential check

const s = dg.listen({ encoding: 'linear16', sampleRate: 16000, endpointingMs: 300, utteranceEndMs: 1000 });
s.subscribe((e) => { if (e.type === 'utterance') handle(e.text); });
s.send(pcmChunk);      // queued until open
s.finalize();          // push-to-talk release: flush finals now
await s.close();       // CloseStream → finals + Metadata → close
```

## Live STT
- Auth via `Sec-WebSocket-Protocol`: `['token', key]` or `['bearer', jwt]`. Browsers can't set WS headers.
- State: `connecting → open → closing → closed`, or `connecting → closed` on failure. `opened` rejects if the socket closes before opening. Every stream emits exactly one `close`.
- `utterance` events come from `UtteranceAssembler`: `is_final` segments are joined until `speech_final`, with `UtteranceEnd` as the backstop and a flush on close. This follows Deepgram's guidance that `speech_final` alone isn't the full utterance.
- Node's WebSocket fires `error` but not `close` on a rejected handshake, so the client ends the stream itself (code 1006).

## Key
`DEEPGRAM_API_KEY` (alias `DEEPGRAM_KEY`): env first, then `env` in `~/.claude/settings.json`. Server-side only. The browser gets `grantToken()` JWTs.

## Tests
- `npm test` runs 26 offline tests against a local fake Deepgram. The fake is an HTTP server plus a minimal RFC 6455 WebSocket server, so the handshake, subprotocol auth, binary frames and close codes are all real.
- `npm run test:live` uses the real API with no fixtures: TTS generates speech, STT must recover it. It prints endpoint latency (silence → `speech_final`) and finalize latency (push-to-talk).
