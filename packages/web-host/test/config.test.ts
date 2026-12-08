import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';

const none = '/nonexistent/settings.json';

describe('web host config', () => {
  it('needs only the access code; agent URL defaults to the local agent server', () => {
    assert.throws(() => loadConfig({}, { settingsPath: none }), /APP_ACCESS_TOKEN/);
    const c = loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef' }, { settingsPath: none });
    assert.deepEqual([c.agentUrl, c.port, c.deepgramApiKey, c.anthropicApiKey, c.clientModel, c.clientEffort], ['ws://localhost:8788', 8787, null, null, 'claude-sonnet-5-5', 'medium']);
    assert.throws(() => loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef', AGENT_URL: 'https://x' }, { settingsPath: none }), /AGENT_URL/);
  });

  it('keys come from env or ~/.claude/settings.json (DEEPGRAM_KEY alias works)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vc-host-cfg-'));
    try {
      const settings = join(dir, 'settings.json');
      writeFileSync(settings, JSON.stringify({ env: { ANT_API_KEY: 'ant', DEEPGRAM_KEY: 'dg' } }));
      const c = loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef', AGENT_URL: 'wss://agent.up.railway.app/' }, { settingsPath: settings });
      assert.deepEqual([c.anthropicApiKey, c.deepgramApiKey, c.agentUrl], ['ant', 'dg', 'wss://agent.up.railway.app']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
