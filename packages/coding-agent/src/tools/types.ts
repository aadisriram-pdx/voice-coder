import type { ToolSchema } from '../model/types.ts';

export interface ToolContext {
  /** Absolute working directory; relative paths resolve against it. */
  cwd: string;
  /** Aborted when the user aborts the turn. Long-running tools must honor it. */
  signal: AbortSignal;
}

export interface ToolResult {
  output: string;
  isError: boolean;
}

/** Non-generic so heterogeneous tools live in one array; typing lives in defineTool. */
export interface AgentTool {
  readonly name: string;
  readonly schema: ToolSchema;
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export interface ToolDefinition<A> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  parse(input: unknown): A;
  execute(args: A, ctx: ToolContext): Promise<ToolResult>;
}

/**
 * Wraps a typed definition into an AgentTool. Input validation and thrown
 * errors are converted to isError results — a tool never throws into the loop.
 */
export function defineTool<A>(def: ToolDefinition<A>): AgentTool {
  return {
    name: def.name,
    schema: { name: def.name, description: def.description, input_schema: def.inputSchema },
    async run(input, ctx) {
      let args: A;
      try {
        args = def.parse(input);
      } catch (err) {
        return { output: `Invalid arguments for ${def.name}: ${errorMessage(err)}`, isError: true };
      }
      try {
        return await def.execute(args, ctx);
      } catch (err) {
        return { output: `${def.name} failed: ${errorMessage(err)}`, isError: true };
      }
    },
  };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- small validators (no schema lib dependency) ----

export function asObject(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ToolInputError('expected an object');
  }
  return input as Record<string, unknown>;
}

export function requireString(obj: Record<string, unknown>, key: string, opts: { allowEmpty?: boolean } = {}): string {
  const v = obj[key];
  if (typeof v !== 'string') throw new ToolInputError(`"${key}" must be a string`);
  if (!opts.allowEmpty && v.length === 0) throw new ToolInputError(`"${key}" must not be empty`);
  return v;
}

export function optionalPositiveInt(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new ToolInputError(`"${key}" must be a positive integer`);
  }
  return v;
}

export function optionalPositiveNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new ToolInputError(`"${key}" must be a positive number`);
  }
  return v;
}
