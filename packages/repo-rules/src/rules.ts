/**
 * The three deploy rules (see CLAUDE.md), as pure functions over file paths
 * and contents. No I/O here: scan.ts feeds files in, tests feed fixtures.
 *
 *   no-secrets     no keys/tokens/private keys in files; no committed .env files;
 *                  .env.example carries names only.
 *   dynamic-port   production code binds to process.env.PORT on 0.0.0.0 —
 *                  no fixed port literals, no localhost-only binding.
 *   no-local-db    no embedded/file databases as runtime dependencies, no
 *                  localhost connection strings, no committed DB files. A DB is
 *                  a separate Railway service reached via an env URL.
 *
 * A line can opt out with a `rules:allow <rule>` comment (for test fixtures);
 * every opt-out is visible in review.
 */

export type RuleId = 'no-secrets' | 'dynamic-port' | 'no-local-db';

export interface Finding {
  rule: RuleId;
  file: string;
  /** 1-based; 0 for whole-file findings. */
  line: number;
  message: string;
}

export interface SourceFile {
  /** Repo-relative POSIX path. */
  path: string;
  content: string;
}

const TEXT_EXT = /\.(c|m)?(t|j)sx?$|\.(json|md|ya?ml|toml|html|css|sh|env|txt|py)$/i;

/** Tests, fixtures and test tooling may use fake keys and loopback ports. */
export function isTestPath(path: string): boolean {
  return /(^|\/)(test|tests|__tests__|fixtures)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /(^|\/)playwright\.config\.[jt]s$/.test(path);
}

function isCode(path: string): boolean {
  return /\.(c|m)?(t|j)sx?$/.test(path);
}

function isEnvFile(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  return base === '.env' || base.startsWith('.env.');
}

function allowed(line: string, rule: RuleId): boolean {
  return line.includes(`rules:allow ${rule}`);
}

// ---------------------------------------------------------------- no-secrets

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{10,}/, 'Anthropic API key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9]{32,}/, 'OpenAI-style API key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:@'"`/]+:[^\s@'"`$]{4,}@/, 'credentials in a connection string'],
  [/(?:api[_-]?key|secret|token|passw(?:or)?d|auth)["']?\s*[:=]\s*["'`][A-Za-z0-9_\-+/=.]{20,}["'`]/i, 'hardcoded credential'],
];

export function checkSecrets(file: SourceFile): Finding[] {
  const out: Finding[] = [];
  const base = file.path.split('/').pop() ?? '';
  if (isEnvFile(file.path) && base !== '.env.example') {
    return [{ rule: 'no-secrets', file: file.path, line: 0, message: `${base} must not be committed; set values as Railway service variables` }];
  }
  if (!TEXT_EXT.test(file.path) && base !== '.env.example') return out;
  if (base === 'package-lock.json') return out;

  file.content.split('\n').forEach((line, i) => {
    if (allowed(line, 'no-secrets')) return;
    if (base === '.env.example') {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(\S.*)$/.exec(line);
      if (m && !m[2]!.startsWith('#')) out.push({ rule: 'no-secrets', file: file.path, line: i + 1, message: `.env.example must list names only; ${m[1]} has a value` });
      return;
    }
    for (const [re, what] of SECRET_PATTERNS) {
      if (re.test(line)) {
        out.push({ rule: 'no-secrets', file: file.path, line: i + 1, message: `${what}; read it from process.env instead` });
        break;
      }
    }
  });
  return out;
}

// ---------------------------------------------------------------- dynamic-port

export function checkPorts(file: SourceFile): Finding[] {
  if (!isCode(file.path) || isTestPath(file.path)) return [];
  const out: Finding[] = [];
  file.content.split('\n').forEach((line, i) => {
    if (allowed(line, 'dynamic-port')) return;
    const usesEnv = /process\.env\.PORT|process\.env\[['"]PORT['"]\]|Bun\.env\.PORT|\$PORT/.test(line);
    const push = (message: string) => out.push({ rule: 'dynamic-port', file: file.path, line: i + 1, message });
    if (/\.listen\(\s*[1-9]\d*/.test(line) && !usesEnv) push('fixed port in listen(); use Number(process.env.PORT)');
    else if (/\bport\s*:\s*[1-9]\d*/.test(line) && !usesEnv) push('fixed port; use Number(process.env.PORT) (a dev default after it is fine)');
    if (/\.listen\([^)]*['"](?:localhost|127\.0\.0\.1)['"]/.test(line) || /\bhost(?:name)?\s*:\s*['"](?:localhost|127\.0\.0\.1)['"]/.test(line)) {
      push('binds to localhost only; bind 0.0.0.0 so Railway can reach it');
    }
  });
  return out;
}

// ---------------------------------------------------------------- no-local-db

/** Embedded / file-backed databases. Fine as devDependencies (tests), never at runtime. */
export const LOCAL_DB_PACKAGES = [
  'sqlite',
  'sqlite3',
  'better-sqlite3',
  'sql.js',
  'lowdb',
  'nedb',
  '@seald-io/nedb',
  'level',
  'classic-level',
  'lmdb',
  'pouchdb',
  'pouchdb-node',
  'duckdb',
  '@duckdb/node-api',
  'node-json-db',
];

const LOCAL_DB_FILE = /\.(sqlite3?|db|duckdb|mdb)$/i;

export function checkLocalDb(file: SourceFile): Finding[] {
  const out: Finding[] = [];
  const base = file.path.split('/').pop() ?? '';
  if (LOCAL_DB_FILE.test(base)) {
    return [{ rule: 'no-local-db', file: file.path, line: 0, message: 'database file committed; use a Railway database service' }];
  }
  if (base === 'package.json') {
    let pkg: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    try {
      pkg = JSON.parse(file.content);
    } catch {
      return out;
    }
    const runtime = { ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const name of LOCAL_DB_PACKAGES) {
      if (name in runtime) out.push({ rule: 'no-local-db', file: file.path, line: 0, message: `runtime dependency "${name}" is a local database; use Postgres/Redis on Railway via an env URL` });
    }
    return out;
  }
  if (!isCode(file.path) || isTestPath(file.path)) return out;
  file.content.split('\n').forEach((line, i) => {
    if (allowed(line, 'no-local-db')) return;
    const push = (message: string) => out.push({ rule: 'no-local-db', file: file.path, line: i + 1, message });
    if (/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s'"`]*(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/.test(line)) {
      push('localhost database URL; read DATABASE_URL (or the service URL) from process.env with no local fallback');
    } else if (/from\s+['"]node:sqlite['"]|require\(['"]node:sqlite['"]\)|bun:sqlite/.test(line)) { // rules:allow no-local-db (the detector itself)
      push('embedded SQLite; use a Railway database service');
    } else if (/['"`][^'"`]*\.(?:sqlite3?|db)['"`]/.test(line) && /Database|open|connect|sqlite/i.test(line)) {
      push('file-backed database path; use a Railway database service');
    }
  });
  return out;
}

export function checkFile(file: SourceFile): Finding[] {
  return [...checkSecrets(file), ...checkPorts(file), ...checkLocalDb(file)];
}
