// Local run of both services: the agent server (backend) and the web host (front end).
// `npm run app` builds the web app first. Both read the repo-root .env.
// Ports: WEB_PORT (default 8787) and AGENT_PORT (default 8788); the web host is told where the agent is.
import { spawn } from 'node:child_process';

const webPort = Number(process.env.WEB_PORT) || 8787;
const agentPort = Number(process.env.AGENT_PORT) || 8788;
const procs = [
  ['agent', '@voice-coder/agent-server', { PORT: String(agentPort) }],
  ['web', '@voice-coder/web-host', { PORT: String(webPort), AGENT_URL: process.env.AGENT_URL || `ws://localhost:${agentPort}` }],
].map(([name, pkg, env]) => {
  const child = spawn('npm', ['start', '-s', '-w', pkg], { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
  child.on('exit', (code) => {
    if (code) console.error(`[${name}] exited with code ${code}; stopping`);
    stopAll(code ?? 0);
  });
  return child;
});

let stopping = false;
function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) if (p.exitCode === null) p.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
