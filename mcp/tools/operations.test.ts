import { describe, expect, it } from 'vitest';

// operations.ts first: it must load on its own, not only through server.ts.
import { OPERATIONS_TOOLS } from './operations';
import { type Context, type Fetch, handleMessage, IrgatosClient, TOOLS } from '../server';
import { webActionMethod } from '../../src/contracts';

type Call = { method: string; action: string; query: Record<string, string>; body?: unknown };

function fakeApp(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const action = parsed.pathname.replace('/api/', '');
    // The relay refuses anything outside the contract lists, or with the wrong method.
    if (webActionMethod(action) !== init.method)
      throw new Error(`${init.method} ${action} is not a web-access action.`);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, action, query: Object.fromEntries(parsed.searchParams), body });
    const answer = answers[action];
    if (answer === undefined)
      return new Response(JSON.stringify({ ok: false, error: 'nope' }), { status: 422 });
    return new Response(JSON.stringify({ ok: true, result: answer }), { status: 200 });
  }) as unknown as Fetch;
  const ctx: Context = {
    instances: () => [{ name: 'local', url: 'http://127.0.0.1:47620', token: 't' }],
    client: () => new IrgatosClient({ name: 'local', url: 'http://127.0.0.1:47620', token: 't' }, fetchImpl),
    hostNames: () => ({}),
    sleep: async () => {},
    now: () => 0,
  };
  return { ctx, calls };
}

async function callTool(ctx: Context, name: string, args: Record<string, unknown>) {
  const response = (await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    ctx,
  )) as { result: { content: { text: string }[]; isError?: boolean } };
  const text = response.result.content[0].text;
  return { isError: !!response.result.isError, text, data: response.result.isError ? null : JSON.parse(text) };
}

describe('operations tools', () => {
  it('are listed by the server, each with an action enum', async () => {
    const names = OPERATIONS_TOOLS.map((tool) => tool.name);
    expect(names).toEqual([
      'irgatos_mail',
      'irgatos_inbox',
      'irgatos_automations',
      'irgatos_goals',
      'irgatos_system',
      'irgatos_groups',
      'irgatos_group_delete',
    ]);
    for (const tool of OPERATIONS_TOOLS) expect(TOOLS).toContain(tool);
    const listed = (await handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      fakeApp({}).ctx,
    )) as { result: { tools: { name: string; inputSchema: { required: string[] } }[] } };
    const groups = listed.result.tools.find((tool) => tool.name === 'irgatos_groups');
    expect(groups?.inputSchema.required).toEqual(['action']);
  });

  it('rejects an unknown action with the choices', async () => {
    const { ctx } = fakeApp({});
    const out = await callTool(ctx, 'irgatos_goals', { action: 'explode' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('Use one of: list, done, resume');
  });

  it('mail: lists with only given params, clips threads and marks read', async () => {
    const long = 'x'.repeat(5_000);
    const { ctx, calls } = fakeApp({
      mail: { configured: true, threads: [] },
      mailThread: { id: 't1', messages: [{ body: long, quoted: 'old', from: 'a' }] },
      mailMarkRead: { read: true },
    });
    await callTool(ctx, 'irgatos_mail', { action: 'list', folder: 'unread', search: '' });
    const thread = await callTool(ctx, 'irgatos_mail', { action: 'thread', account: 'me', id: 't1' });
    expect(thread.data.messages[0]).toEqual({ body: 'x'.repeat(4_000), from: 'a', truncated: true });
    await callTool(ctx, 'irgatos_mail', { action: 'mark_read', account: 'me', id: 't1' });
    expect(calls).toEqual([
      { method: 'GET', action: 'mail', query: { folder: 'unread' }, body: undefined },
      { method: 'GET', action: 'mailThread', query: { account: 'me', id: 't1' }, body: undefined },
      { method: 'POST', action: 'mailMarkRead', query: {}, body: { account: 'me', id: 't1' } },
    ]);
    expect((await callTool(ctx, 'irgatos_mail', { action: 'thread', id: 't1' })).text).toContain(
      '"account" is required',
    );
  });

  it('inbox: list fresh, read an item, start a chat on it', async () => {
    const { ctx, calls } = fakeApp({ inbox: { items: [] }, inboxItem: {}, inboxStart: { sessionId: 's9' } });
    await callTool(ctx, 'irgatos_inbox', { action: 'list', fresh: true });
    await callTool(ctx, 'irgatos_inbox', { action: 'read', key: 'k1' });
    const started = await callTool(ctx, 'irgatos_inbox', { action: 'start_chat', key: 'k1', text: 'reply' });
    expect(started.data).toEqual({ sessionId: 's9' });
    expect(calls.map((call) => [call.action, call.query, call.body])).toEqual([
      ['inbox', { fresh: '1' }, undefined],
      ['inboxItem', { key: 'k1' }, undefined],
      ['inboxStart', {}, { key: 'k1', text: 'reply' }],
    ]);
  });

  it('automations: list, runs, run and set_enabled', async () => {
    const { ctx, calls } = fakeApp({
      automations: { automations: [] },
      automationRuns: [],
      automationRun: { started: true },
      automationEnabled: { enabled: false },
    });
    await callTool(ctx, 'irgatos_automations', { action: 'list' });
    await callTool(ctx, 'irgatos_automations', { action: 'runs', id: 'a1' });
    await callTool(ctx, 'irgatos_automations', { action: 'run', id: 'a1' });
    await callTool(ctx, 'irgatos_automations', { action: 'set_enabled', id: 'a1', enabled: false });
    expect(calls.map((call) => [call.method, call.action, call.query, call.body])).toEqual([
      ['GET', 'automations', {}, undefined],
      ['GET', 'automationRuns', { id: 'a1' }, undefined],
      ['POST', 'automationRun', {}, { id: 'a1' }],
      ['POST', 'automationEnabled', {}, { id: 'a1', enabled: false }],
    ]);
    const missing = await callTool(ctx, 'irgatos_automations', { action: 'set_enabled', id: 'a1' });
    expect(missing.text).toContain('"enabled" is required');
  });

  it('goals: list, done (default true) and resume with a cause', async () => {
    const { ctx, calls } = fakeApp({ goals: { goals: [] }, goalDone: { ok: true }, goalResume: { ok: true } });
    await callTool(ctx, 'irgatos_goals', { action: 'list' });
    await callTool(ctx, 'irgatos_goals', { action: 'done', goalId: 'g1' });
    await callTool(ctx, 'irgatos_goals', { action: 'resume', sessionId: 's1', cause: 'limit' });
    expect(calls.map((call) => [call.action, call.body])).toEqual([
      ['goals', undefined],
      ['goalDone', { goalId: 'g1', done: true }],
      ['goalResume', { sessionId: 's1', cause: 'limit' }],
    ]);
  });

  it('system: usage, services and models are reads', async () => {
    const { ctx, calls } = fakeApp({ usage: {}, services: { services: [] }, models: { harnesses: [] } });
    await callTool(ctx, 'irgatos_system', { action: 'usage', fresh: true });
    await callTool(ctx, 'irgatos_system', { action: 'services' });
    await callTool(ctx, 'irgatos_system', { action: 'models', cwd: 'remote://box/app' });
    expect(calls.map((call) => [call.method, call.action, call.query])).toEqual([
      ['GET', 'usage', { fresh: '1' }],
      ['GET', 'services', {}],
      ['GET', 'models', { cwd: 'remote://box/app' }],
    ]);
  });

  it('groups: create resolves member names to ids', async () => {
    const { ctx, calls } = fakeApp({
      irgats: {
        enabled: true,
        irgats: [
          { id: 'i1', name: 'Infra' },
          { id: 'i2', name: 'LocalAI' },
          { id: 'i3', name: 'Local Ops' },
        ],
      },
      irgatGroupCreate: { id: 'g1' },
    });
    const made = await callTool(ctx, 'irgatos_groups', {
      action: 'create',
      name: 'Ops',
      members: ['infra', 'i2'],
    });
    expect(made.data).toEqual({ id: 'g1' });
    expect(calls[1]).toMatchObject({
      action: 'irgatGroupCreate',
      body: { memberIds: ['i1', 'i2'], name: 'Ops' },
    });
    const vague = await callTool(ctx, 'irgatos_groups', { action: 'create', members: ['infra', 'local'] });
    expect(vague.text).toContain('"local" matches several Irgats');
    const one = await callTool(ctx, 'irgatos_groups', { action: 'create', members: ['infra'] });
    expect(one.text).toContain('at least two');
  });

  it('groups: list, read, send, stop and delete hit their actions', async () => {
    const { ctx, calls } = fakeApp({
      irgatGroups: { groups: [] },
      irgatGroup: { messages: [] },
      irgatGroupSend: {},
      irgatGroupStop: { stopped: true },
    });
    await callTool(ctx, 'irgatos_groups', { action: 'list' });
    await callTool(ctx, 'irgatos_groups', { action: 'read', id: 'g1', limit: 5 });
    await callTool(ctx, 'irgatos_groups', { action: 'send', id: 'g1', text: '@Infra check disk' });
    await callTool(ctx, 'irgatos_groups', { action: 'stop', id: 'g1' });
    expect(calls.map((call) => [call.method, call.action, call.query, call.body])).toEqual([
      ['GET', 'irgatGroups', {}, undefined],
      ['GET', 'irgatGroup', { id: 'g1', limit: '5' }, undefined],
      ['POST', 'irgatGroupSend', {}, { id: 'g1', text: '@Infra check disk' }],
      ['POST', 'irgatGroupStop', {}, { id: 'g1' }],
    ]);
    const gone = await callTool(ctx, 'irgatos_groups', { action: 'delete', id: 'g1' });
    expect(gone.text).toContain('Unknown action "delete"');
    expect((await callTool(ctx, 'irgatos_groups', { action: 'read' })).text).toContain('"id" is required');
  });

  it('group_delete is its own destructive tool', async () => {
    const tool = OPERATIONS_TOOLS.find((entry) => entry.name === 'irgatos_group_delete');
    expect(tool?.annotations?.destructiveHint).toBe(true);
    const { ctx, calls } = fakeApp({ irgatGroupDelete: { deleted: true } });
    const out = await callTool(ctx, 'irgatos_group_delete', { id: 'g1' });
    expect(out.data).toEqual({ deleted: true });
    expect(calls).toEqual([{ method: 'POST', action: 'irgatGroupDelete', query: {}, body: { id: 'g1' } }]);
  });

  it('the fake app refuses actions outside the contract', async () => {
    const { ctx } = fakeApp({});
    await expect(ctx.client().read('nope' as never)).rejects.toThrow('not a web-access action');
  });
});
