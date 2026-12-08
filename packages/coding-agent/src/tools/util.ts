import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

export const MAX_LINES = 2000;
export const MAX_BYTES = 50 * 1024;
export const MAX_LINE_CHARS = 2000;

export function resolvePath(cwd: string, p: string): string {
  const expanded = p === '~' ? homedir() : p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines;
}

export interface Truncation {
  lines: string[];
  truncated: boolean;
}

/** Keep lines from the start until the line or byte budget runs out. */
export function truncateHead(lines: string[], maxLines = MAX_LINES, maxBytes = MAX_BYTES): Truncation {
  const out: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (out.length >= maxLines || bytes + size > maxBytes) return { lines: out, truncated: true };
    out.push(line);
    bytes += size;
  }
  return { lines: out, truncated: false };
}

/** Keep lines from the end — command output errors usually live at the bottom. */
export function truncateTail(lines: string[], maxLines = MAX_LINES, maxBytes = MAX_BYTES): Truncation {
  const out: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as string;
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (out.length >= maxLines || bytes + size > maxBytes) return { lines: out.reverse(), truncated: true };
    out.push(line);
    bytes += size;
  }
  return { lines: out.reverse(), truncated: false };
}

export function clipLine(line: string, max = MAX_LINE_CHARS): string {
  return line.length > max ? `${line.slice(0, max)}… [line truncated, ${line.length} chars]` : line;
}
