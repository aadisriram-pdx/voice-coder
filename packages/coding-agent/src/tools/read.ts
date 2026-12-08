import { readFile, stat } from 'node:fs/promises';
import { asObject, defineTool, optionalPositiveInt, requireString } from './types.ts';
import { MAX_BYTES, MAX_LINES, clipLine, resolvePath, splitLines, truncateHead } from './util.ts';

export const readTool = defineTool({
  name: 'read',
  description:
    `Read a text file. Output is capped at ${MAX_LINES} lines or ${MAX_BYTES / 1024}KB; ` +
    'use offset/limit to page through larger files. Paths are relative to the working directory.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path (relative or absolute)' },
      offset: { type: 'integer', minimum: 1, description: 'Line number to start from (1-indexed)' },
      limit: { type: 'integer', minimum: 1, description: 'Maximum number of lines to read' },
    },
    required: ['path'],
  },
  parse(input) {
    const o = asObject(input);
    return { path: requireString(o, 'path'), offset: optionalPositiveInt(o, 'offset'), limit: optionalPositiveInt(o, 'limit') };
  },
  async execute({ path, offset, limit }, ctx) {
    const abs = resolvePath(ctx.cwd, path);
    const info = await stat(abs).catch(() => null);
    if (!info) return { output: `File not found: ${path}`, isError: true };
    if (info.isDirectory()) return { output: `${path} is a directory. Use bash (ls) to list it.`, isError: true };

    const buf = await readFile(abs);
    if (buf.subarray(0, 8000).includes(0)) return { output: `${path} looks like a binary file; not shown.`, isError: true };

    const all = splitLines(buf.toString('utf8'));
    if (all.length === 0) return { output: '(empty file)', isError: false };

    const start = (offset ?? 1) - 1;
    if (start >= all.length) {
      return { output: `offset ${offset} is beyond end of file (${all.length} lines)`, isError: true };
    }
    const end = limit ? Math.min(start + limit, all.length) : all.length;
    const { lines } = truncateHead(all.slice(start, end).map((l) => clipLine(l)));
    const lastShown = start + lines.length;

    let output = lines.join('\n');
    if (lastShown < all.length) {
      output += `\n\n[Showing lines ${start + 1}-${lastShown} of ${all.length}. Use offset=${lastShown + 1} to continue.]`;
    }
    return { output, isError: false };
  },
});
