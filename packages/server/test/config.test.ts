import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadConfig } from '../src/config.ts';

const none = '/nonexistent/settings.json';

describe('loadConfig', () => {
  it('requires an access code (16+ printable chars) and an Anthropic key, listing every problem', () => {
    assert.throws(
      () => loadConfig({}, { settingsPath: none }),
      (e: unknown) => e instanceof ConfigError && /APP_ACCESS_TOKEN/.test(e.message) && /ANT_API_KEY/.test(e.message),
    );
    assert.throws(() => loadConfig({ APP_ACCESS_TOKEN: 'short', ANT_API_KEY: 'k' }, { settingsPath: none }), /at least 16/);
    assert.throws(() => loadConfig({ APP_ACCESS_TOKEN: 'has spaces in it ok', ANT_API_KEY: 'k' }, { settingsPath: none }), /printable/);
  });

  it('reads everything from env with sensible defaults', () => {
    const c = loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef', ANT_API_KEY: 'k', PORT: '9001', WORKSPACE_DIR: '/tmp/proj-x' }, { settingsPath: none });
    assert.equal(c.port, 9001);
    assert.equal(c.anthropicApiKey, 'k');
    assert.equal(c.deepgramApiKey, null);
    assert.equal(c.workspaceDir, '/tmp/proj-x');
    assert.equal(c.workspaceLabel, 'proj-x');
    assert.match(c.webDist, /packages\/web\/dist$/);
    const d = loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef', ANTHROPIC_API_KEY: 'k2', DEEPGRAM_API_KEY: ' dg ', WORKSPACE_LABEL: 'mine' }, { settingsPath: none });
    assert.equal(d.port, 8787);
    assert.equal(d.deepgramApiKey, 'dg');
    assert.equal(d.workspaceLabel, 'mine');
    assert.equal(c.agentModel, 'claude-sonnet-5-5');
    assert.equal(c.agentEffort, 'high', 'the app runs Sonnet at high effort by default');
    assert.equal(loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef', ANT_API_KEY: 'k', AGENT_EFFORT: 'max' }, { settingsPath: none }).agentEffort, 'max');
    assert.throws(() => loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef', ANT_API_KEY: 'k', AGENT_EFFORT: 'turbo' }, { settingsPath: none }), /AGENT_EFFORT/);
    assert.match(d.workspaceDir, /\/workspace$/);
  });
});

describe('keys from ~/.claude/settings.json (local dev)', () => {
  it('takes both the Anthropic and the Deepgram key (either name) from settings when env has none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vc-cfg-'));
    try {
      const settings = join(dir, 'settings.json');
      writeFileSync(settings, JSON.stringify({ env: { ANT_API_KEY: 'from-settings', DEEPGRAM_KEY: 'dg-from-settings' } }));
      const c = loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef' }, { settingsPath: settings });
      assert.equal(c.anthropicApiKey, 'from-settings');
      assert.equal(c.deepgramApiKey, 'dg-from-settings');
      const e = loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef', DEEPGRAM_API_KEY: 'dg-env' }, { settingsPath: settings });
      assert.equal(e.deepgramApiKey, 'dg-env', 'env wins over settings');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
