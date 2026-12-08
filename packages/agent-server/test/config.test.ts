import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.ts';

const none = '/nonexistent/settings.json';
const base = { APP_ACCESS_TOKEN: '0123456789abcdef', ANT_API_KEY: 'k' };

describe('agent server config', () => {
  it('requires an access code and an Anthropic key, listing every problem', () => {
    assert.throws(() => loadConfig({}, { settingsPath: none }), (e: unknown) => e instanceof ConfigError && /APP_ACCESS_TOKEN/.test(e.message) && /ANT_API_KEY/.test(e.message));
    assert.throws(() => loadConfig({ ...base, APP_ACCESS_TOKEN: 'short' }, { settingsPath: none }), /at least 16/);
    assert.throws(() => loadConfig({ ...base, AGENT_EFFORT: 'turbo' }, { settingsPath: none }), /AGENT_EFFORT/);
    assert.throws(() => loadConfig({ ...base, MAX_SESSIONS: '0' }, { settingsPath: none }), /MAX_SESSIONS/);
  });

  it('defaults: Sonnet at high effort, per-session workspaces, 20 sessions, 60 min idle, port 8788', () => {
    const c = loadConfig(base, { settingsPath: none });
    assert.equal(c.agentModel, 'claude-sonnet-5-5');
    assert.equal(c.agentEffort, 'high');
    assert.equal(c.workspacePerSession, true);
    assert.match(c.workspaceRoot, /\/workspace$/);
    assert.equal(c.maxSessions, 20);
    assert.equal(c.sessionIdleMs, 3_600_000);
    assert.equal(c.port, 8788);
    const d = loadConfig({ ...base, WORKSPACE_DIR: '/tmp/proj', WORKSPACE_SHARED: '1', PORT: '9000', MAX_SESSIONS: '3', SESSION_IDLE_MINUTES: '5' }, { settingsPath: none });
    assert.deepEqual([d.workspaceRoot, d.workspacePerSession, d.port, d.maxSessions, d.sessionIdleMs], ['/tmp/proj', false, 9000, 3, 300_000]);
  });

  it('takes the Anthropic key from ~/.claude/settings.json when env has none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vc-cfg-'));
    try {
      const settings = join(dir, 'settings.json');
      writeFileSync(settings, JSON.stringify({ env: { ANT_API_KEY: 'from-settings' } }));
      assert.equal(loadConfig({ APP_ACCESS_TOKEN: '0123456789abcdef' }, { settingsPath: settings }).anthropicApiKey, 'from-settings');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
