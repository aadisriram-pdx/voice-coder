/** Exercises the real Anthropic adapter against a local HTTP server (no network). */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createAnthropicClient } from '../src/model/anthropic.ts';
import { ModelError } from '../src/model/types.ts';

type Handler = (req: IncomingMessage, body: string) => { status: number; json?: unknown; text?: string; hang?: boolean };

let server: Server;
let baseUrl: string;
let handler: Handler;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const out = handler(req, body);
      if (out.hang) return; // never respond
      res.writeHead(out.status, { 'content-type': out.json ? 'application/json' : 'text/plain' });
      res.end(out.json ? JSON.stringify(out.json) : (out.text ?? ''));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

describe('Anthropic adapter', () => {
  it('sends a well-formed request and maps the response', async () => {
    let seen: { headers: IncomingMessage['headers']; url: string | undefined; body: Record<string, unknown> } | undefined;
    handler = (req, body) => {
      seen = { headers: req.headers, url: req.url, body: JSON.parse(body) };
      return {
        status: 200,
        json: {
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'Reading.' },
            { type: 'tool_use', id: 't1', name: 'read', input: { path: 'a' } },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      };
    };
    const client = createAnthropicClient({ apiKey: 'sk-test', baseUrl, model: 'test-model', maxTokens: 123 });
    const res = await client.complete({
      system: 'SYS',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 'read', description: 'd', input_schema: { type: 'object' } }],
    });

    assert.equal(seen?.url, '/v1/messages');
    assert.equal(seen?.headers['x-api-key'], 'sk-test');
    assert.equal(seen?.headers['anthropic-version'], '2023-06-01');
    assert.equal(seen?.body.model, 'test-model');
    assert.equal(seen?.body.max_tokens, 123);
    assert.deepEqual(seen?.body.system, [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }]);
    assert.equal((seen?.body.tools as unknown[]).length, 1);
    assert.deepEqual(seen?.body.output_config, { effort: 'low' }, 'default effort is low');

    assert.deepEqual(res, {
      content: [
        { type: 'text', text: 'Reading.' },
        { type: 'tool_use', id: 't1', name: 'read', input: { path: 'a' } },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  });

  it('omits tools when none are offered and honors per-request maxTokens', async () => {
    let body: Record<string, unknown> = {};
    handler = (_req, b) => {
      body = JSON.parse(b);
      return { status: 200, json: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } };
    };
    const client = createAnthropicClient({ apiKey: 'k', baseUrl });
    await client.complete({ system: 's', messages: [], tools: [], maxTokens: 400 });
    assert.equal('tools' in body, false);
    assert.equal(body.max_tokens, 400);
  });

  it('sends the configured effort and rejects unknown values', async () => {
    let body: Record<string, unknown> = {};
    handler = (_req, b) => {
      body = JSON.parse(b);
      return { status: 200, json: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } };
    };
    await createAnthropicClient({ apiKey: 'k', baseUrl, effort: 'high' }).complete({ system: 's', messages: [], tools: [] });
    assert.deepEqual(body.output_config, { effort: 'high' });
    assert.throws(() => createAnthropicClient({ apiKey: 'k', effort: 'turbo' as never }), /invalid effort/);
    await createAnthropicClient({ apiKey: 'k', baseUrl, effort: null }).complete({ system: 's', messages: [], tools: [] });
    assert.equal(body.output_config, undefined, 'effort: null omits output_config (e.g. Haiku recaps)');
  });

  it('throws ModelError with status on non-2xx', async () => {
    handler = () => ({ status: 529, text: '{"error":"overloaded"}' });
    const client = createAnthropicClient({ apiKey: 'k', baseUrl });
    await assert.rejects(
      client.complete({ system: 's', messages: [], tools: [] }),
      (err: unknown) => err instanceof ModelError && err.status === 529 && /overloaded/.test(err.message),
    );
  });

  it('cancels the in-flight request on abort', async () => {
    handler = () => ({ status: 0, hang: true });
    const client = createAnthropicClient({ apiKey: 'k', baseUrl });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(client.complete({ system: 's', messages: [], tools: [], signal: controller.signal }), /abort/i);
  });
});
