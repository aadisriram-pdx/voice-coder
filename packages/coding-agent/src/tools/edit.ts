import { readFile, writeFile } from 'node:fs/promises';
import { asObject, defineTool, requireString } from './types.ts';
import { resolvePath } from './util.ts';

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) count++;
  return count;
}

export const editTool = defineTool({
  name: 'edit',
  description:
    'Replace an exact snippet in a file. oldText must match the file exactly (including whitespace) ' +
    'and appear exactly once; include surrounding lines to make it unique. Read the file first.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path (relative or absolute)' },
      oldText: { type: 'string', description: 'Exact text to find (must be unique in the file)' },
      newText: { type: 'string', description: 'Replacement text' },
    },
    required: ['path', 'oldText', 'newText'],
  },
  parse(input) {
    const o = asObject(input);
    return {
      path: requireString(o, 'path'),
      oldText: requireString(o, 'oldText'),
      newText: requireString(o, 'newText', { allowEmpty: true }),
    };
  },
  async execute({ path, oldText, newText }, ctx) {
    if (oldText === newText) return { output: 'oldText and newText are identical; nothing to do.', isError: true };
    const abs = resolvePath(ctx.cwd, path);
    let content: string;
    try {
      content = await readFile(abs, 'utf8');
    } catch {
      return { output: `File not found: ${path}`, isError: true };
    }

    // Models emit LF; tolerate CRLF files by matching in the file's own line-ending style.
    let find = oldText;
    let replace = newText;
    if (!content.includes(find) && content.includes('\r\n')) {
      find = oldText.replace(/\r?\n/g, '\r\n');
      replace = newText.replace(/\r?\n/g, '\r\n');
    }

    const count = countOccurrences(content, find);
    if (count === 0) {
      return {
        output: `Could not find oldText in ${path}. It must match exactly, including whitespace and indentation. Re-read the file and retry.`,
        isError: true,
      };
    }
    if (count > 1) {
      return {
        output: `Found ${count} occurrences of oldText in ${path}. Include more surrounding context so it matches exactly once.`,
        isError: true,
      };
    }

    const idx = content.indexOf(find);
    // Slice-based replace: avoids String.replace's special $-patterns in newText.
    const updated = content.slice(0, idx) + replace + content.slice(idx + find.length);
    await writeFile(abs, updated, 'utf8');

    const removed = find.split('\n').length;
    const added = replace.length === 0 ? 0 : replace.split('\n').length;
    return { output: `Edited ${path}: replaced ${removed} line(s) with ${added} line(s).`, isError: false };
  },
});
