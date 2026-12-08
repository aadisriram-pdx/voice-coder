import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { DeepgramKeyNotFoundError, DeepgramSettingsError, requireDeepgramKey, resolveDeepgramKey } from '../src/config/api-key.ts';
import { createWorkspace, type Workspace } from './harness/workspace.ts';

const FAKE = 'dg-fake-0123';
let ws: Workspace;
before(async () => {
  ws = await createWorkspace({
    'good.json': JSON.stringify({ env: { ANT_API_KEY: 'other', DEEPGRAM_API_KEY: ` ${FAKE}\n` } }),
    'no-key.json': JSON.stringify({ env: { ANT_API_KEY: 'other' } }),
    'alias.json': JSON.stringify({ env: { DEEPGRAM_KEY: FAKE } }),
    'both.json': JSON.stringify({ env: { DEEPGRAM_KEY: 'alias', DEEPGRAM_API_KEY: 'canonical' } }),
    'bad.json': `{"env": {"DEEPGRAM_API_KEY": "${FAKE}"`,
  });
});
after(() => ws.cleanup());

describe('resolveDeepgramKey', () => {
  it('env wins over settings and never reads the file', () => {
    assert.deepEqual(resolveDeepgramKey({ env: { DEEPGRAM_API_KEY: 'e' }, settingsPath: ws.path('bad.json') }), { key: 'e', source: 'env', name: 'DEEPGRAM_API_KEY' });
  });

  it('falls back to env.DEEPGRAM_API_KEY in settings, trimmed; blank env counts as unset', () => {
    assert.deepEqual(resolveDeepgramKey({ env: { DEEPGRAM_API_KEY: ' ' }, settingsPath: ws.path('good.json') }), { key: FAKE, source: 'claude-settings', name: 'DEEPGRAM_API_KEY' });
  });

  it('accepts DEEPGRAM_KEY as an alias in settings and env; canonical name wins when both are set', () => {
    assert.deepEqual(resolveDeepgramKey({ env: {}, settingsPath: ws.path('alias.json') }), { key: FAKE, source: 'claude-settings', name: 'DEEPGRAM_KEY' });
    assert.equal(resolveDeepgramKey({ env: {}, settingsPath: ws.path('both.json') })?.key, 'canonical');
    assert.deepEqual(resolveDeepgramKey({ env: { DEEPGRAM_KEY: 'a' }, settingsPath: ws.path('bad.json') }), { key: 'a', source: 'env', name: 'DEEPGRAM_KEY' });
  });

  it('null when the file or the key is missing', () => {
    assert.equal(resolveDeepgramKey({ env: {}, settingsPath: ws.path('missing.json') }), null);
    assert.equal(resolveDeepgramKey({ env: {}, settingsPath: ws.path('no-key.json') }), null);
  });

  it('malformed settings throw without leaking contents', () => {
    assert.throws(() => resolveDeepgramKey({ env: {}, settingsPath: ws.path('bad.json') }), (e: Error) => e instanceof DeepgramSettingsError && !e.message.includes(FAKE));
  });

  it('requireDeepgramKey names both sources when nothing is configured', () => {
    assert.throws(() => requireDeepgramKey({ env: {}, settingsPath: ws.path('missing.json') }), (e: Error) => e instanceof DeepgramKeyNotFoundError && /DEEPGRAM_API_KEY/.test(e.message) && e.message.includes('missing.json'));
  });
});
