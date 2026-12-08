/**
 * Agent server entry point: `npm start -w @voice-coder/agent-server` (or
 * `npm run app` at the repo root, which also starts the web host). Listens on
 * $PORT, 0.0.0.0.
 */
import { Checkpoints } from './checkpoints.ts';
import { turnLogLine } from './turn-log.ts';
import { seedDemoWorkspace } from './demo-seed.ts';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { type Message, AgentSession, createAnthropicClient } from '@voice-coder/coding-agent';
import { ConfigError, loadConfig } from './config.ts';
import { createAgentServer } from './server.ts';
import { SessionRegistry } from './sessions.ts';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}
const cfg = config;
const model = createAnthropicClient({ apiKey: cfg.anthropicApiKey, model: cfg.agentModel, effort: cfg.agentEffort });

const sessions = new SessionRegistry({
  maxSessions: cfg.maxSessions,
  idleMs: cfg.sessionIdleMs,
  create: (id) => {
    const cwd = cfg.workspacePerSession ? join(cfg.workspaceRoot, id) : cfg.workspaceRoot;
    mkdirSync(cwd, { recursive: true });
    const demoNote = cfg.workspacePerSession ? seedDemoWorkspace(id, cwd) : null; // demo-… sessions start from the F1 starter
    const agent = (seed?: { messages: Message[]; turnIdPrefix: string }) => {
      const s = new AgentSession({
        cwd,
        model,
        ...(demoNote ? { systemPromptExtra: demoNote } : {}),
        ...(seed ? { initialMessages: seed.messages, turnIdPrefix: seed.turnIdPrefix } : {}),
      });
      s.subscribe((e) => e.type === 'turn_end' && console.log(turnLogLine(id, e.result)));
      return s;
    };
    const session = agent();
    const checkpoints = new Checkpoints({ workspace: cwd, storeDir: join(cfg.workspaceRoot, '.checkpoints', id) });
    return {
      session,
      workspaceLabel: cfg.workspaceLabel ?? basename(cfg.workspacePerSession ? cfg.workspaceRoot : cwd),
      dispose: () => session.abort(),
      rewind: { checkpoints, reseed: (messages, turnIdPrefix) => agent({ messages, turnIdPrefix }) },
    };
  },
});

const app = createAgentServer({ accessToken: cfg.accessToken, sessions });
app.server.listen(Number(process.env.PORT) || cfg.port, '0.0.0.0', () => {
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : cfg.port;
  console.log(`[agent] listening on :${port}  ${cfg.agentModel} (effort ${cfg.agentEffort})`);
  console.log(`[agent] workspaces: ${cfg.workspacePerSession ? `${cfg.workspaceRoot}/<session>` : cfg.workspaceRoot}, max ${cfg.maxSessions} sessions`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void app.close().then(() => process.exit(0)));
