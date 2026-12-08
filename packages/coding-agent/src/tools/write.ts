import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { asObject, defineTool, requireString } from './types.ts';
import { resolvePath } from './util.ts';

export const writeTool = defineTool({
  name: 'write',
  description:
    'Write content to a file. Creates the file and any parent directories; overwrites if it exists. ' +
    'Prefer edit for changing existing files.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path (relative or absolute)' },
      content: { type: 'string', description: 'Full file content' },
    },
    required: ['path', 'content'],
  },
  parse(input) {
    const o = asObject(input);
    return { path: requireString(o, 'path'), content: requireString(o, 'content', { allowEmpty: true }) };
  },
  async execute({ path, content }, ctx) {
    const abs = resolvePath(ctx.cwd, path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
    return { output: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${path}`, isError: false };
  },
});
