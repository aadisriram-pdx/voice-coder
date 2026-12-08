import { bashTool } from './bash.ts';
import { editTool } from './edit.ts';
import { readTool } from './read.ts';
import type { AgentTool } from './types.ts';
import { writeTool } from './write.ts';

export { bashTool, editTool, readTool, writeTool };
export type { AgentTool, ToolContext, ToolResult } from './types.ts';
export { defineTool, ToolInputError } from './types.ts';

/** The pi tool set. Order is stable (it's part of the cached prompt prefix). */
export function defaultTools(): AgentTool[] {
  return [readTool, writeTool, editTool, bashTool];
}
