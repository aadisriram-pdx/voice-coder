/** `npm run check:rules` — exits 1 and lists findings if any deploy rule is broken. */
import { resolve } from 'node:path';
import { formatFindings, scanRepo } from './scan.ts';

const root = resolve(process.argv[2] ?? '.');
const findings = scanRepo(root);
if (findings.length > 0) {
  console.error(`Deploy rules: ${findings.length} problem(s) (see CLAUDE.md)\n${formatFindings(findings)}`);
  process.exit(1);
}
console.log('Deploy rules: ok (no hardcoded secrets, dynamic ports, no local DBs)');
