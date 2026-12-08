import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  ApiKeyNotFoundError,
  ApiKeySettingsError,
  requireApiKey,
  resolveApiKey,
} from '../src/config/api-key.ts';
import { createWorkspace, type Workspace } from './harness/workspace.ts';

const SECRET = 'sk-ant-test-0123456789'; // rules:allow no-secrets (fake fixture key)
let ws: Workspace;

before(async () => {
  ws = await createWorkspace({
    'good.json': JSON.stringify({ model: 'x', env: { ANT_API_KEY: `  ${SECRET}\n`, OTHER: '1' } }),
    'no-env.json': JSON.stringify({ permissions: {} }),
    'blank.json': JSON.stringify({ env: { ANT_API_KEY: '   ' } }),
    'wrong-type.json': JSON.stringify({ env: { ANT_API_KEY: 42 } }),
    'bad.json': `{ "env": { "ANT_API_KEY": "${SECRET}" `,
  });
});
after(() => ws.cleanup());

describe('resolveApiKey', () => {
  it('prefers ANT_API_KEY over ANTHROPIC_API_KEY over settings', () => {
    const settingsPath = ws.path('good.json');
    assert.deepEqual(resolveApiKey({ env: { ANT_API_KEY: 'a', ANTHROPIC_API_KEY: 'b' }, settingsPath }), {
      key: 'a',
      source: 'env:ANT_API_KEY',
    });
    assert.deepEqual(resolveApiKey({ env: { ANTHROPIC_API_KEY: 'b' }, settingsPath }), {
      key: 'b',
      source: 'env:ANTHROPIC_API_KEY',
    });
  });

  it('falls back to env.ANT_API_KEY in the settings file, trimmed', () => {
    assert.deepEqual(resolveApiKey({ env: {}, settingsPath: ws.path('good.json') }), {
      key: SECRET,
      source: 'claude-settings',
    });
  });

  it('treats blank env values as unset', () => {
    const r = resolveApiKey({ env: { ANT_API_KEY: '  ', ANTHROPIC_API_KEY: '' }, settingsPath: ws.path('good.json') });
    assert.equal(r?.source, 'claude-settings');
  });

  it('returns null for missing file, missing env block, blank or non-string value', () => {
    for (const f of ['missing.json', 'no-env.json', 'blank.json', 'wrong-type.json']) {
      assert.equal(resolveApiKey({ env: {}, settingsPath: ws.path(f) }), null, f);
    }
  });

  it('does not touch the settings file when env provides a key', () => {
    // bad.json would throw if read.
    assert.equal(resolveApiKey({ env: { ANT_API_KEY: 'a' }, settingsPath: ws.path('bad.json') })?.key, 'a');
  });

  it('throws on malformed settings without leaking contents', () => {
    assert.throws(
      () => resolveApiKey({ env: {}, settingsPath: ws.path('bad.json') }),
      (err: Error) => err instanceof ApiKeySettingsError && !err.message.includes(SECRET),
    );
  });

  it('throws when the settings path is a directory', () => {
    assert.throws(() => resolveApiKey({ env: {}, settingsPath: ws.dir }), ApiKeySettingsError);
  });
});

describe('requireApiKey', () => {
  it('returns the resolved key', () => {
    assert.equal(requireApiKey({ env: { ANT_API_KEY: 'a' } }).key, 'a');
  });

  it('throws an actionable error naming all three sources', () => {
    assert.throws(
      () => requireApiKey({ env: {}, settingsPath: ws.path('missing.json') }),
      (err: Error) =>
        err instanceof ApiKeyNotFoundError &&
        /ANT_API_KEY/.test(err.message) &&
        /ANTHROPIC_API_KEY/.test(err.message) &&
        err.message.includes(ws.path('missing.json')),
    );
  });
});
