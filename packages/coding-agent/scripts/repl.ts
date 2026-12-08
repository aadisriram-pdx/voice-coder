/**
 * Manual harness: drive the agent from a terminal against a real project.
 *
 *   node scripts/repl.ts [projectDir]
 *   Key: ANT_API_KEY | ANTHROPIC_API_KEY | ~/.claude/settings.json env.ANT_API_KEY
 *
 * While idle, a line is a new prompt. While running, a line is a steer;
 * "/abort" aborts the turn; "/quit" exits.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { AgentSession, createAnthropicClient, isAnthropicEffort, requireApiKey } from '../src/index.ts';

let apiKey: string;
try {
  const resolved = requireApiKey();
  apiKey = resolved.key;
  console.error(`api key: ${resolved.source}`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const cwd = resolve(process.argv[2] ?? process.cwd());
const session = new AgentSession({
  cwd,
  model: createAnthropicClient({ apiKey, ...(process.env.AGENT_MODEL ? { model: process.env.AGENT_MODEL } : {}), ...(isAnthropicEffort(process.env.AGENT_EFFORT) ? { effort: process.env.AGENT_EFFORT } : {}) }),
});

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
session.subscribe((e) => {
  switch (e.type) {
    case 'assistant_text':
      console.log(dim(`· ${e.text}`));
      break;
    case 'tool_start':
      console.log(dim(`→ ${e.name} ${JSON.stringify(e.args).slice(0, 120)}`));
      break;
    case 'tool_end':
      console.log(dim(`${e.isError ? '✗' : '✓'} ${e.name}: ${e.output.split('\n')[0]?.slice(0, 120)}`));
      break;
    case 'tool_skipped':
      console.log(dim(`- ${e.name} skipped (${e.reason})`));
      break;
    case 'steer_applied':
      console.log(dim(`⤷ steering applied: ${e.texts.join(' | ')}`));
      break;
    case 'turn_end':
      console.log(`\n=== TEXT (${e.result.status}) ===\n${e.result.response.text}`);
      console.log(`\n=== VOICE (${e.result.voiceSource}) ===\n${e.result.response.voice}\n`);
      break;
  }
});

console.log(`coding-agent REPL in ${cwd}. Type while running to steer; /abort, /quit.`);
const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
rl.prompt();
rl.on('line', (line) => {
  const text = line.trim();
  if (text === '/quit') return rl.close();
  if (session.state === 'running') {
    if (text === '/abort') session.abort();
    else if (text) session.steer(text);
    return;
  }
  if (!text) return rl.prompt();
  void session.prompt(text).then(() => rl.prompt());
});
rl.on('close', () => {
  session.abort();
  process.exit(0);
});
