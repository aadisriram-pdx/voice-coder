/**
 * Deterministic stand-in for Claude, used by server tests, the web gateway
 * integration test and the fake-app e2e server. Stateless rules over the last
 * message, so a real AgentSession (real tools, real history) runs behind it.
 *
 *   "...flaky..."                 -> read a file, then a reply that asks a 3-option question
 *   "[Answer to your question]…"  -> reply naming the chosen option
 *   "...slow..."                  -> bash `sleep 2` (for steer / abort), then a reply
 *   anything else                 -> write notes.md, then a reply
 */
import type { ModelClient, ModelRequest, ModelResponse } from '@voice-coder/coding-agent';

const final = (text: string, voice: string, extra = ''): ModelResponse => ({
  content: [{ type: 'text', text: `<text_response>${text}</text_response>\n<voice_response>${voice}</voice_response>${extra}` }],
  stopReason: 'end_turn',
});

const tool = (id: string, name: string, input: unknown): ModelResponse => ({
  content: [{ type: 'tool_use', id, name, input }],
  stopReason: 'tool_use',
});

export const FLAKY_QUESTION = {
  question: 'How should I fix the race?',
  options: [
    { label: 'Wait for the Stripe ready event', description: 'Deterministic', recommended: true },
    { label: 'Retry the confirm click', description: 'Hides the race' },
    { label: 'Mock Stripe in e2e', description: 'Less coverage' },
  ],
};

let seq = 0;

export function fakeModel(opts: { delayMs?: number } = {}): ModelClient & { calls: number } {
  const model = {
    calls: 0,
    async complete(req: ModelRequest): Promise<ModelResponse> {
      model.calls++;
      if (opts.delayMs) await sleep(opts.delayMs, req.signal);
      if (req.tools.length === 0) return { content: [{ type: 'text', text: 'Done.' }], stopReason: 'end_turn' };
      const last = req.messages.at(-1);
      const afterTool = last?.role === 'user' && last.content.some((b) => b.type === 'tool_result');
      const prompt = firstPromptOfTurn(req);

      if (prompt.startsWith('[Answer to your question]')) {
        const m = /option \d+: (.+)$/.exec(prompt);
        const choice = m ? m[1]! : 'your approach';
        return final(`Went with **${choice}**.`, `Okay, going with ${choice}.`);
      }
      if (/flaky/i.test(prompt)) {
        if (!afterTool) return tool(`t${++seq}`, 'read', { path: 'README.md' });
        return final(
          'Ran the suite: **2 failed**.\n\n```ts\n// e2e/checkout.spec.ts:88\nawait page.click("#confirm");\n```',
          'The checkout suite failed twice. The test clicks confirm too early.',
          `\n<ask_user>${JSON.stringify(FLAKY_QUESTION)}</ask_user>`,
        );
      }
      if (/slow/i.test(prompt)) {
        if (!afterTool) return tool(`t${++seq}`, 'bash', { command: 'sleep 2; echo slept' });
        const steered = req.messages.some((m) => m.role === 'user' && m.content.some((b) => b.type === 'text' && b.text.startsWith('[User interjection')));
        return final(steered ? 'Changed course as you asked.' : 'Finished the slow task.', steered ? 'Okay, I changed course.' : 'The slow task is done.');
      }
      if (!afterTool) return tool(`t${++seq}`, 'write', { path: 'notes.md', content: `${prompt}\n` });
      return final(`Saved your note to \`notes.md\`: _${prompt}_`, 'I saved that to your notes file.');
    },
  };
  return model;
}

/** The user text that opened the current turn (last user message without tool results). */
function firstPromptOfTurn(req: ModelRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role !== 'user') continue;
    const texts = m.content.flatMap((b) => (b.type === 'text' && !b.text.startsWith('[User interjection') ? [b.text] : []));
    if (texts.length) return texts.at(-1)!;
  }
  return '';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  });
}

/** Stand-in for the recap model: echoes which turns it summarised, with a little markdown to prove it is cleaned. */
export function fakeRecapModel(): ModelClient & { requests: ModelRequest[] } {
  const m = {
    requests: [] as ModelRequest[],
    async complete(req: ModelRequest): Promise<ModelResponse> {
      m.requests.push(req);
      const user = req.messages[0]?.content[0];
      const body = user && user.type === 'text' ? user.text : '';
      const asked = [...body.matchAll(/User asked: (.+)/g)].map((x) => x[1]);
      const text = body.startsWith('Recap these')
        ? `**Recap:** ${asked.map((a, i) => `Turn ${i + 1} was ${a}.`).join(' ')}`
        : `Before that, you asked for ${asked[0]}. Say recap to go further back, or done.`;
      return { content: [{ type: 'text', text }], stopReason: 'end_turn' };
    },
  };
  return m;
}
