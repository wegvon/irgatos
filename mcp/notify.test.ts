import { describe, expect, it } from 'vitest';

import { CHANNEL_METHOD, Watcher } from './notify';
import { type Context, type Fetch, handleMessage, IrgatosClient } from './server';

function app(states: Record<string, unknown>[]) {
  let read = 0;
  let clock = 0;
  const fetchImpl = (async () => {
    const result = states[Math.min(read++, states.length - 1)];
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as unknown as Fetch;
  const client = new IrgatosClient({ name: 'local', url: 'http://127.0.0.1:47620', token: 't' }, fetchImpl);
  const ctx: Context = {
    instances: () => [],
    client: () => client,
    hostNames: () => ({}),
    sleep: async () => {},
    now: () => clock,
  };
  return { ctx, tick: (ms: number) => (clock += ms) };
}

describe('watcher', () => {
  it('tells once when a chat it started finishes, then forgets it', async () => {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const { ctx, tick } = app([
      { id: 's1', title: 'Fix', busy: false, blocks: [] },
      { id: 's1', title: 'Fix', busy: true, blocks: [] },
      { id: 's1', title: 'Fix', busy: false, blocks: [{ role: 'assistant', text: 'Done.' }] },
    ]);
    const watcher = new Watcher(ctx, (method, params) => sent.push({ method, params }), 60_000);
    watcher.watch(undefined, 's1');
    await watcher.check(); // idle before it started: not finished yet
    tick(1_000);
    await watcher.check(); // running
    await watcher.check(); // finished
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe(CHANNEL_METHOD);
    expect(sent[0].params).toMatchObject({ meta: { session_id: 's1', state: 'idle' } });
    expect(String(sent[0].params.content)).toContain('Last reply: Done.');
    expect(watcher.size).toBe(0);
  });

  it('tells once per new wait and keeps watching until the chat finishes', async () => {
    const sent: string[] = [];
    const approval = { kind: 'approval', requestId: 7, label: 'Run rm' };
    const { ctx } = app([
      { id: 's1', busy: true, requests: [approval], blocks: [] },
      { id: 's1', busy: true, requests: [approval], blocks: [] },
      { id: 's1', busy: false, blocks: [], secrets: [{ kind: 'secretRequest', blockId: 'b4', request: { name: 'KEY' } }] },
    ]);
    const watcher = new Watcher(ctx, (_method, params) => sent.push(String(params.content)), 60_000);
    watcher.watch('studio', 's1');
    await watcher.check();
    await watcher.check();
    await watcher.check();
    expect(sent).toEqual([
      expect.stringContaining('on studio needs input: approval'),
      expect.stringContaining('needs input: secretRequest'),
    ]);
    expect(watcher.size).toBe(1);
  });

  it('declares the channel and watches chats the orchestrator starts', async () => {
    const watched: string[] = [];
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: true, result: { sessionId: 'new1' } }), { status: 200 })) as unknown as Fetch;
    const ctx: Context = {
      instances: () => [],
      client: () => new IrgatosClient({ name: 'local', url: 'http://127.0.0.1:47620', token: 't' }, fetchImpl),
      hostNames: () => ({}),
      sleep: async () => {},
      now: () => 0,
      watch: (_instance, id) => watched.push(id),
    };
    const init = (await handleMessage({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }, ctx)) as {
      result: { capabilities: Record<string, unknown> };
    };
    expect(init.result.capabilities.experimental).toEqual({ 'claude/channel': {} });
    await handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'irgatos_send', arguments: { sessionId: 's1', text: 'go' } } },
      ctx,
    );
    for (const [name, args] of [
      ['irgatos_status', { sessionId: 's2' }],
      ['irgatos_chat_permissions', { action: 'set_mode', sessionId: 's3', mode: 'auto' }],
    ] as const)
      await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, ctx);
    expect(watched).toEqual(['s1']);
    delete ctx.watch;
    const plain = (await handleMessage({ jsonrpc: '2.0', id: 3, method: 'initialize', params: {} }, ctx)) as {
      result: { capabilities: Record<string, unknown> };
    };
    expect(plain.result.capabilities.experimental).toBeUndefined();
  });
});
