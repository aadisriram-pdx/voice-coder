/**
 * Rule tests on real temp git repos (so ignore handling is real), plus the
 * monorepo itself. Fake secrets are assembled at runtime so this file never
 * contains a key-shaped literal.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkFile, scanRepo, type Finding } from '../src/index.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(files: Record<string, string>, { git = true } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'vc-rules-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  if (git) execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

const summary = (fs: Finding[]) => fs.map((f) => `${f.rule} ${f.file}:${f.line}`).sort();
const ANT = 'sk-ant-' + 'api03-' + 'x'.repeat(24);
const GH = 'gh' + 'p_' + 'A'.repeat(36);
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const PEM = '-----BEGIN ' + 'RSA PRIVATE KEY-----';

const CLEAN_SERVER = [
  "import http from 'node:http';",
  "const port = Number(process.env.PORT ?? 3000);",
  "const apiKey = process.env.ANT_API_KEY;",
  "const db = process.env.DATABASE_URL;",
  "http.createServer(() => {}).listen(port, '0.0.0.0');",
].join('\n');

describe('repo scan', () => {
  it('passes a clean service', () => {
    const dir = repo({
      'src/server.ts': CLEAN_SERVER,
      'package.json': JSON.stringify({ dependencies: { pg: '^8' }, devDependencies: { 'better-sqlite3': '^11' } }),
      '.env.example': '# copy to .env locally\nANT_API_KEY=\nPORT=\n',
      '.gitignore': '.env\n',
    });
    assert.deepEqual(scanRepo(dir), []);
  });

  it('no-secrets: keys, tokens, private keys, credentialed URLs and generic assignments', () => {
    const dir = repo({
      'src/a.ts': `const key = '${ANT}';\nconst ok = process.env.X;`,
      'src/b.ts': `export const token = "${GH}";`,
      'deploy/aws.yml': `id: ${AWS}`,
      'keys/id.pem.txt': `${PEM}\nabc`,
      'src/c.ts': "const url = 'postgres://app:" + 'hunter2hunter2' + "@db.internal:5432/app';",
      'src/d.ts': "const config = { apiSecret: '" + 'Zq9'.repeat(8) + "' };",
    });
    assert.deepEqual(summary(scanRepo(dir)), [
      'no-secrets deploy/aws.yml:1',
      'no-secrets keys/id.pem.txt:1',
      'no-secrets src/a.ts:1',
      'no-secrets src/b.ts:1',
      'no-secrets src/c.ts:1',
      'no-secrets src/d.ts:1',
    ]);
  });

  it('no-secrets: .env files are flagged unless git-ignored; .env.example lists names only', () => {
    const ignored = repo({ '.gitignore': '.env\n', '.env': `ANT_API_KEY=${ANT}\n` });
    assert.deepEqual(scanRepo(ignored), [], 'an ignored .env is never read');

    const committed = repo({ '.env.production': 'PORT=8080\n', '.env.example': 'ANT_API_KEY=\nPORT=3000\n# PORT=1 comment is fine\n' });
    assert.deepEqual(summary(scanRepo(committed)), ['no-secrets .env.example:2', 'no-secrets .env.production:0']);
  });

  it('dynamic-port: fixed ports and localhost binding in production code only', () => {
    const dir = repo({
      'src/server.ts': "app.listen(8080);\nserver.listen(port, '127.0.0.1');",
      'vite.config.ts': 'export default { preview: { port: 4173, host: "localhost" } };',
      'src/ok.ts': 'Bun.serve({ port: Number(Bun.env.PORT) || 3000, fetch });',
      'test/server.test.ts': "server.listen(0, '127.0.0.1');\napp.listen(9999);",
      'playwright.config.ts': "export default { webServer: { port: 4173 } };",
    });
    assert.deepEqual(summary(scanRepo(dir)), [
      'dynamic-port src/server.ts:1',
      'dynamic-port src/server.ts:2',
      'dynamic-port vite.config.ts:1',
      'dynamic-port vite.config.ts:1',
    ]);
  });

  it('no-local-db: runtime deps, localhost URLs, embedded SQLite, committed DB files', () => {
    const dir = repo({
      'package.json': JSON.stringify({ dependencies: { 'better-sqlite3': '^11', lowdb: '^7', pg: '^8' } }),
      'src/db.ts': [
        "const url = process.env.DATABASE_URL ?? 'postgres://localhost:5432/dev';",
        "import { DatabaseSync } from 'node:sqlite';",
        "const db = new Database('./data/app.db');",
        "const redis = process.env.REDIS_URL;",
      ].join('\n'),
      'data/app.sqlite': 'binary',
      'test/db.test.ts': "const u = 'postgres://localhost/test';",
    });
    assert.deepEqual(summary(scanRepo(dir)), [
      'no-local-db data/app.sqlite:0',
      'no-local-db package.json:0',
      'no-local-db package.json:0',
      'no-local-db src/db.ts:1',
      'no-local-db src/db.ts:2',
      'no-local-db src/db.ts:3',
    ]);
  });

  it('a "rules:allow <rule>" comment opts a single line out, for that rule only', () => {
    const f = (content: string) => checkFile({ path: 'src/x.ts', content });
    assert.deepEqual(f(`const k = '${ANT}'; // rules:allow no-secrets`), []);
    assert.equal(f(`app.listen(80); // rules:allow no-secrets`).length, 1);
  });

  it('works outside git by walking the tree, skipping node_modules', () => {
    const dir = repo({ 'node_modules/x/index.js': `const k = '${ANT}';`, 'src/a.ts': 'app.listen(3000);' }, { git: false });
    assert.deepEqual(summary(scanRepo(dir)), ['dynamic-port src/a.ts:1']);
  });
});

describe('this monorepo', () => {
  it('follows its own deploy rules', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    assert.deepEqual(scanRepo(root), []);
  });
});
