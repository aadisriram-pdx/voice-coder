/**
 * Collects the repo's files and runs every rule. In a git repo the file set is
 * tracked + untracked-but-not-ignored (`git ls-files -co --exclude-standard`),
 * so ignored .env files and node_modules are never read. Outside git it walks
 * the tree, skipping node_modules, dist and VCS dirs.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { checkFile, type Finding } from './rules.ts';

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', 'test-results', 'playwright-report']);
const MAX_BYTES = 1_000_000;

export function listFiles(root: string): string[] {
  if (existsSync(join(root, '.git'))) {
    const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' });
    return out.split('\0').filter((p) => p && existsSync(join(root, p)));
  }
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) files.push(relative(root, abs).split(sep).join('/'));
    }
  };
  walk(root);
  return files.sort();
}

export function scanRepo(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const path of listFiles(root)) {
    const abs = join(root, path);
    if (statSync(abs).size > MAX_BYTES) continue;
    findings.push(...checkFile({ path, content: readFileSync(abs, 'utf8') }));
  }
  return findings;
}

export function formatFindings(findings: readonly Finding[]): string {
  return findings.map((f) => `${f.file}${f.line ? `:${f.line}` : ''}  [${f.rule}]  ${f.message}`).join('\n');
}
