import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bashTool, editTool, readTool, writeTool } from '../src/tools/index.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { createWorkspace, type Workspace } from './harness/workspace.ts';

let ws: Workspace;
let ctx: ToolContext;

before(async () => {
  ws = await createWorkspace({
    'src/app.ts': 'line1\nline2\nline3\nline4\nline5\n',
    'crlf.txt': 'alpha\r\nbeta\r\ngamma\r\n',
    'dup.txt': 'x = 1\ny = 2\nx = 1\n',
  });
  ctx = { cwd: ws.dir, signal: new AbortController().signal };
});
after(() => ws.cleanup());

describe('read', () => {
  it('pages with offset/limit and tells the model how to continue', async () => {
    const r = await readTool.run({ path: 'src/app.ts', offset: 2, limit: 2 }, ctx);
    assert.equal(r.isError, false);
    assert.match(r.output, /^line2\nline3\n/);
    assert.match(r.output, /Showing lines 2-3 of 5\. Use offset=4 to continue/);
  });

  it('caps huge files at 2000 lines with a continuation hint', async () => {
    await ws.write('big.txt', Array.from({ length: 2500 }, (_, i) => `row ${i + 1}`).join('\n'));
    const r = await readTool.run({ path: 'big.txt' }, ctx);
    assert.match(r.output, /row 2000\n\n\[Showing lines 1-2000 of 2500\. Use offset=2001/);
    assert.doesNotMatch(r.output, /row 2001\b/);
  });

  it('reports missing files, directories, binaries and bad offsets as errors', async () => {
    await ws.write('bin.dat', 'abc\u0000def');
    for (const [input, pattern] of [
      [{ path: 'nope.ts' }, /File not found/],
      [{ path: 'src' }, /is a directory/],
      [{ path: 'bin.dat' }, /binary/],
      [{ path: 'src/app.ts', offset: 99 }, /beyond end of file \(5 lines\)/],
      [{ path: 'src/app.ts', offset: 0 }, /Invalid arguments.*offset/],
      [{}, /Invalid arguments.*path/],
    ] as const) {
      const r = await readTool.run(input, ctx);
      assert.equal(r.isError, true, JSON.stringify(input));
      assert.match(r.output, pattern);
    }
  });
});

describe('write', () => {
  it('creates parent directories and overwrites', async () => {
    const r1 = await writeTool.run({ path: 'deep/nested/new.md', content: 'v1' }, ctx);
    assert.equal(r1.isError, false);
    await writeTool.run({ path: 'deep/nested/new.md', content: 'v2' }, ctx);
    assert.equal(await ws.read('deep/nested/new.md'), 'v2');
  });

  it('allows empty content but requires a path', async () => {
    assert.equal((await writeTool.run({ path: 'empty.txt', content: '' }, ctx)).isError, false);
    assert.equal(await ws.read('empty.txt'), '');
    assert.equal((await writeTool.run({ content: 'x' }, ctx)).isError, true);
  });
});

describe('edit', () => {
  it('replaces a unique snippet and leaves $-patterns literal', async () => {
    await ws.write('e.js', 'const a = 1;\nconst b = 2;\n');
    const r = await editTool.run({ path: 'e.js', oldText: 'const b = 2;', newText: "const b = '$&$1';" }, ctx);
    assert.equal(r.isError, false, r.output);
    assert.equal(await ws.read('e.js'), "const a = 1;\nconst b = '$&$1';\n");
  });

  it('refuses ambiguous and missing matches without touching the file', async () => {
    const before = await ws.read('dup.txt');
    const amb = await editTool.run({ path: 'dup.txt', oldText: 'x = 1', newText: 'x = 9' }, ctx);
    assert.equal(amb.isError, true);
    assert.match(amb.output, /Found 2 occurrences/);
    const miss = await editTool.run({ path: 'dup.txt', oldText: 'z = 3', newText: 'z = 4' }, ctx);
    assert.equal(miss.isError, true);
    assert.match(miss.output, /Could not find oldText/);
    assert.equal(await ws.read('dup.txt'), before);
  });

  it('matches LF oldText against a CRLF file and keeps CRLF endings', async () => {
    const r = await editTool.run({ path: 'crlf.txt', oldText: 'alpha\nbeta', newText: 'alpha\nBETA' }, ctx);
    assert.equal(r.isError, false, r.output);
    assert.equal(await ws.read('crlf.txt'), 'alpha\r\nBETA\r\ngamma\r\n');
  });
});

describe('bash', () => {
  it('does not pass secret env vars to commands', async () => {
    const names = ['ANT_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPGRAM_API_KEY', 'APP_ACCESS_TOKEN', 'GITHUB_TOKEN', 'DB_PASSWORD', 'DATABASE_URL'];
    const saved = names.map((n) => [n, process.env[n]] as const);
    for (const n of names) process.env[n] = `fake-${n}`;
    process.env.VC_PLAIN_SETTING = 'visible';
    try {
      const r = await bashTool.run({ command: 'env' }, ctx);
      assert.equal(r.isError, false);
      for (const n of names) assert.doesNotMatch(r.output, new RegExp(`fake-${n}`), n);
      assert.match(r.output, /VC_PLAIN_SETTING=visible/);
      assert.match(r.output, /PATH=/);
    } finally {
      for (const [n, v] of saved) v === undefined ? delete process.env[n] : (process.env[n] = v);
      delete process.env.VC_PLAIN_SETTING;
    }
  });

  it('runs in cwd and captures stdout and stderr', async () => {
    const r = await bashTool.run({ command: 'pwd; echo out; echo err 1>&2' }, ctx);
    assert.equal(r.isError, false);
    assert.match(r.output, new RegExp(`${ws.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(r.output, /out/);
    assert.match(r.output, /err/);
  });

  it('reports non-zero exit codes as errors with output preserved', async () => {
    const r = await bashTool.run({ command: 'echo failing test; exit 3' }, ctx);
    assert.equal(r.isError, true);
    assert.match(r.output, /failing test\n\nCommand exited with code 3\./);
  });

  it('keeps the tail of long output', async () => {
    const r = await bashTool.run({ command: 'seq 1 5000' }, ctx);
    assert.equal(r.isError, false);
    assert.match(r.output, /^\[Output truncated; showing the last 2000 lines\]\n3001\n/);
    assert.match(r.output, /\n5000$/);
  });

  it('kills the whole process group on timeout', async () => {
    const t0 = Date.now();
    const r = await bashTool.run({ command: 'sleep 20 & sleep 20; echo never', timeout: 0.5 }, ctx);
    assert.ok(Date.now() - t0 < 5000, 'timeout did not kill promptly');
    assert.equal(r.isError, true);
    assert.match(r.output, /timed out after 0\.5s/);
    assert.doesNotMatch(r.output, /never/);
  });

  it('kills the process when the turn is aborted', async () => {
    const controller = new AbortController();
    const t0 = Date.now();
    setTimeout(() => controller.abort(), 150);
    const r = await bashTool.run({ command: 'echo started; sleep 30' }, { cwd: ws.dir, signal: controller.signal });
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(r.isError, true);
    assert.match(r.output, /started[\s\S]*aborted by user/);
  });
});
