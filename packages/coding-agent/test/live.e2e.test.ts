/**
 * Live smoke test against the real model. Skipped unless an API key resolves
 * (ANT_API_KEY | ANTHROPIC_API_KEY | ~/.claude/settings.json env.ANT_API_KEY).
 *   npm run test:live
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveApiKey } from '../src/config/api-key.ts';
import { createAnthropicClient, isAnthropicEffort } from '../src/model/anthropic.ts';
import { AgentSession } from '../src/session.ts';
import { assertSpeakable, assertValidHistory } from './harness/assertions.ts';
import { createWorkspace } from './harness/workspace.ts';

const live = process.env.VC_LIVE === '1';
const resolved = live ? resolveApiKey() : null;
const apiKey = resolved?.key;
const modelOpts = {
  ...(process.env.AGENT_MODEL ? { model: process.env.AGENT_MODEL } : {}),
  ...(isAnthropicEffort(process.env.AGENT_EFFORT) ? { effort: process.env.AGENT_EFFORT } : {}),
};

describe('live model', { skip: (!live && 'run via npm run test:live') || (!apiKey && 'no API key configured') }, () => {
  it('key works: one minimal completion', { timeout: 30_000 }, async () => {
    console.log(`  key source: ${resolved?.source}`); // source only, never the key
    const client = createAnthropicClient({ apiKey: apiKey!, ...modelOpts });
    const res = await client.complete({
      system: 'Reply with exactly the word: pong',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      tools: [],
      maxTokens: 64,
    });
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    console.log(`  reply: ${JSON.stringify(text)} usage: ${JSON.stringify(res.usage)}`);
    assert.equal(res.stopReason, 'end_turn');
    assert.match(text, /pong/i);
  });

  it('fixes a bug with real tools and returns a speakable voice response', { timeout: 180_000 }, async () => {
    const ws = await createWorkspace({
      'package.json': '{"type":"module"}\n',
      'src/math.js': 'export const add = (a, b) => a - b;\n',
      'check.js': "import { add } from './src/math.js';\nif (add(2, 3) !== 5) { console.log('FAIL'); process.exit(1); }\nconsole.log('PASS');\n",
    });
    try {
      const session = new AgentSession({
        cwd: ws.dir,
        model: createAnthropicClient({ apiKey: apiKey!, ...modelOpts }),
        maxIterations: 15,
      });
      session.subscribe((e) => {
        if (e.type === 'tool_start') console.log(`  tool ${e.name} ${JSON.stringify(e.args).slice(0, 100)}`);
      });
      const result = await session.prompt('node check.js fails. Fix the bug and confirm the check passes.');
      console.log('TEXT:\n' + result.response.text + '\nVOICE:\n' + result.response.voice);

      assert.equal(result.status, 'completed');
      assert.match(await ws.read('src/math.js'), /a \+ b/);
      assert.equal(result.voiceSource, 'model', 'model should follow the dual-response format');
      assertSpeakable(result.response.voice);
      assert.ok(result.response.voice.split(/[.!?]/).filter((s) => s.trim()).length <= 6, 'voice too long');
      assertValidHistory(session.messages);
    } finally {
      await ws.cleanup();
    }
  });
});
