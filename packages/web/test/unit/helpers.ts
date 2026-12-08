import type { AgentGateway, GatewayEvent } from '../../src/gateway/types.ts';

export function record(gw: AgentGateway) {
  const events: GatewayEvent[] = [];
  const stateAt: Array<{ type: string; state: string }> = [];
  gw.subscribe((e) => {
    events.push(e);
    stateAt.push({ type: e.type, state: gw.sessionState });
  });
  return { events, stateAt, types: () => events.map((e) => e.type) };
}

export function nextEvent<T extends GatewayEvent['type']>(gw: AgentGateway, type: T): Promise<Extract<GatewayEvent, { type: T }>> {
  return new Promise((resolve) => {
    const off = gw.subscribe((e) => {
      if (e.type === type) {
        off();
        resolve(e as Extract<GatewayEvent, { type: T }>);
      }
    });
  });
}

export async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}
