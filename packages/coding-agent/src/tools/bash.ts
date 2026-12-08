import { spawn } from 'node:child_process';
import { asObject, defineTool, optionalPositiveNumber, requireString } from './types.ts';
import { MAX_BYTES, MAX_LINES, splitLines, truncateTail } from './util.ts';

export const DEFAULT_BASH_TIMEOUT_SEC = 120;

/** Env names that hold secrets of the host process; never passed to agent commands. */
const SECRET_ENV_NAME = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|DATABASE_URL|REDIS_URL|AUTH)($|_)/i;

/**
 * The child env for agent commands: the host env minus anything that looks
 * like a secret (ANT_API_KEY, DEEPGRAM_API_KEY, APP_ACCESS_TOKEN, …). The agent
 * runs user-directed shell commands, so a plain `env` must not leak keys.
 */
export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!SECRET_ENV_NAME.test(k)) out[k] = v;
  return out;
}
/** Bound memory for chatty commands; tail truncation only needs the end anyway. */
const MAX_BUFFERED_BYTES = MAX_BYTES * 20;

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL'); // whole process group (spawned detached)
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

export const bashTool = defineTool({
  name: 'bash',
  description:
    'Run a bash command in the working directory. Returns combined stdout/stderr, truncated to the last ' +
    `${MAX_LINES} lines or ${MAX_BYTES / 1024}KB. Non-zero exit codes are reported as errors. ` +
    `Default timeout ${DEFAULT_BASH_TIMEOUT_SEC}s.`,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Bash command to execute' },
      timeout: { type: 'number', description: `Timeout in seconds (default ${DEFAULT_BASH_TIMEOUT_SEC})` },
    },
    required: ['command'],
  },
  parse(input) {
    const o = asObject(input);
    return { command: requireString(o, 'command'), timeout: optionalPositiveNumber(o, 'timeout') };
  },
  execute({ command, timeout }, ctx) {
    if (ctx.signal.aborted) return Promise.resolve({ output: 'Command aborted before start.', isError: true });

    return new Promise((resolveResult) => {
      const child = spawn('bash', ['-c', command], {
        cwd: ctx.cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: scrubEnv(process.env),
      });

      const chunks: Buffer[] = [];
      let buffered = 0;
      let dropped = false;
      const collect = (chunk: Buffer) => {
        chunks.push(chunk);
        buffered += chunk.length;
        while (buffered > MAX_BUFFERED_BYTES && chunks.length > 1) {
          buffered -= (chunks.shift() as Buffer).length;
          dropped = true;
        }
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);

      let aborted = false;
      let timedOut = false;
      const timeoutSec = timeout ?? DEFAULT_BASH_TIMEOUT_SEC;
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid);
      }, timeoutSec * 1000);
      const onAbort = () => {
        aborted = true;
        killGroup(child.pid);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      const finish = (code: number | null, spawnError?: Error) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);

        if (spawnError) {
          resolveResult({ output: `Failed to start bash: ${spawnError.message}`, isError: true });
          return;
        }

        const all = splitLines(Buffer.concat(chunks).toString('utf8'));
        const { lines, truncated } = truncateTail(all);
        let output = lines.join('\n');
        if (truncated || dropped) output = `[Output truncated; showing the last ${lines.length} lines]\n${output}`;
        if (output.length === 0) output = '(no output)';

        if (aborted) resolveResult({ output: `${output}\n\nCommand aborted by user.`, isError: true });
        else if (timedOut) resolveResult({ output: `${output}\n\nCommand timed out after ${timeoutSec}s.`, isError: true });
        else if (code !== 0) resolveResult({ output: `${output}\n\nCommand exited with code ${code}.`, isError: true });
        else resolveResult({ output, isError: false });
      };

      child.once('error', (err) => finish(null, err));
      child.once('close', (code) => finish(code));
    });
  },
});
