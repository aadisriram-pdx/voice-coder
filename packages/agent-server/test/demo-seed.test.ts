import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { DEMO_AGENT_NOTE, DEMO_SEED_DIR, seedDemoWorkspace } from '../src/demo-seed.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'demo-seed-'));

test('a demo session starts from the F1 starter and gets the demo note', () => {
  const cwd = join(tmp(), 'demo-abc123');
  mkdirSync(cwd);
  assert.equal(seedDemoWorkspace('demo-abc123', cwd), DEMO_AGENT_NOTE);
  assert.match(DEMO_AGENT_NOTE, /ask the user which driver to follow with ask_user/);
  assert.deepEqual(readdirSync(cwd).sort(), ['README.md', 'app.js', 'data.js', 'index.html', 'styles.css']);
});

test('a resumed demo session keeps its files (no reseed over work)', () => {
  const cwd = tmp();
  seedDemoWorkspace('demo-x1234567', cwd);
  writeFileSync(join(cwd, 'index.html'), 'edited');
  seedDemoWorkspace('demo-x1234567', cwd);
  assert.equal(readFileSync(join(cwd, 'index.html'), 'utf8'), 'edited');
});

test('other sessions are untouched', () => {
  const cwd = tmp();
  assert.equal(seedDemoWorkspace('a1b2c3d4e5f6', cwd), null);
  assert.deepEqual(readdirSync(cwd), []);
});

test('the starter data has everything the demo steps need, and no network calls', () => {
  const window: { F1_DATA?: Record<string, unknown> } = {};
  runInNewContext(readFileSync(join(DEMO_SEED_DIR, 'data.js'), 'utf8'), { window });
  const d = window.F1_DATA!;
  for (const k of ['drivers', 'calendar', 'lastRace', 'nextRace', 'news', 'favoriteDriverId']) assert.ok(k in d, k);
  assert.ok((d.drivers as unknown[]).length >= 3, 'driver choices');
  assert.equal((d.calendar as unknown[]).length, 24);
  assert.equal(d.favoriteDriverId, null, 'the driver is the user\'s choice (the demo asks)');
  for (const f of ['app.js', 'data.js', 'index.html']) assert.doesNotMatch(readFileSync(join(DEMO_SEED_DIR, f), 'utf8'), /fetch\(|XMLHttpRequest|https?:\/\/(?!www\.w3)/);
});
