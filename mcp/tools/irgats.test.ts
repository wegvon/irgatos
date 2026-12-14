import { describe, expect, it } from 'vitest';

import { IRGAT_MANAGEMENT_TOOLS } from './irgats';
import { type Context, type Fetch, handleMessage, IrgatosClient, TOOLS } from '../server';

type Call = { method: string; action: string; query: string; body?: Record<string, unknown> };

function fakeApp(answers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const action = parsed.pathname.replace('/api/', '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, action, query: parsed.search, body });
    const result = action in answers ? answers[action] : { ok: true };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as unknown as Fetch;
  const ctx: Context = {
    instances: () => [{ name: 'local', url: 'http://127.0.0.1:47620', token: 't' }],
    client: (name = 'local') =>
      new IrgatosClient({ name, url: 'http://127.0.0.1:47620', token: 't' }, fetchImpl),
    hostNames: () => ({}),
    sleep: async () => {},
    now: () => 0,
  };
  // Only the calls the tool made, not the irgats lookup behind "irgat".
  const made = () => calls.filter((call) => call.action !== 'irgats');
  return { ctx, made };
}

const IRGATS = {
  enabled: true,
  irgats: [
    { id: 'i1', name: 'Infra', projects: [], chats: [] },
    { id: 'i2', name: 'LocalAI', projects: [], chats: [] },
  ],
};

async function call(ctx: Context, name: string, args: Record<string, unknown>) {
  const response = (await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    ctx,
  )) as { result: { content: { text: string }[]; isError?: boolean } };
  const text = response.result.content[0].text;
  return { isError: !!response.result.isError, text, data: response.result.isError ? null : JSON.parse(text) };
}

describe('registration', () => {
  it('adds the five tools to the server, each with an action enum and the instance argument', () => {
    const names = IRGAT_MANAGEMENT_TOOLS.map((tool) => tool.name);
    expect(names).toEqual([
      'irgatos_irgat_manage',
      'irgatos_irgat_habits',
      'irgatos_irgat_tasks',
      'irgatos_chat_manage',
      'irgatos_chat_permissions',
    ]);
    for (const tool of IRGAT_MANAGEMENT_TOOLS) {
      expect(TOOLS).toContain(tool);
      const props = tool.inputSchema.properties as Record<string, { enum?: unknown[] }>;
      expect(props.action.enum?.length).toBeGreaterThan(1);
      expect(props.instance).toBeDefined();
      expect(tool.annotations).toBeDefined();
    }
  });

  it('refuses an unknown action with the choices', async () => {
    const { ctx } = fakeApp({ irgats: IRGATS });
    const result = await call(ctx, 'irgatos_irgat_tasks', { action: 'explode', irgat: 'infra' });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain('list, add, done, snooze, cancel');
  });
});

describe('irgatos_irgat_manage', () => {
  it('gets an Irgat by name and lists the options', async () => {
    const { ctx, made } = fakeApp({ irgats: IRGATS, irgat: { id: 'i2', soul: '# s' }, irgatOptions: { mascots: [] } });
    expect((await call(ctx, 'irgatos_irgat_manage', { action: 'get', irgat: 'localai' })).data).toEqual({
      id: 'i2',
      soul: '# s',
    });
    await call(ctx, 'irgatos_irgat_manage', { action: 'options' });
    expect(made().map((entry) => [entry.method, entry.action, entry.query])).toEqual([
      ['GET', 'irgat', '?irgatId=i2'],
      ['GET', 'irgatOptions', ''],
    ]);
  });

  it('creates one, then applies its settings, projects and soul', async () => {
    const { ctx, made } = fakeApp({ irgatCreate: { irgatId: 'new', sessionId: 's9' } });
    const result = await call(ctx, 'irgatos_irgat_manage', {
      action: 'create',
      name: 'Ops',
      harness: 'claude',
      model: 'claude:sonnet',
      projects: ['/a', '/b'],
      text: '# Soul',
    });
    expect(result.data).toEqual({ irgatId: 'new', sessionId: 's9' });
    expect(made().map((entry) => [entry.action, entry.body])).toEqual([
      ['irgatCreate', {}],
      ['irgatUpdate', { irgatId: 'new', name: 'Ops', harness: 'claude', model: 'claude:sonnet' }],
      ['irgatUpdate', { irgatId: 'new', addProject: '/a' }],
      ['irgatUpdate', { irgatId: 'new', addProject: '/b' }],
      ['irgatSoul', { irgatId: 'new', soul: '# Soul' }],
    ]);
  });

  it('updates settings and refuses an empty update', async () => {
    const { ctx, made } = fakeApp({ irgats: IRGATS });
    await call(ctx, 'irgatos_irgat_manage', { action: 'update', irgat: 'i1', paused: true, mode: 'auto' });
    expect(made()[0].body).toEqual({ irgatId: 'i1', paused: true, mode: 'auto' });
    const modelOnly = await call(ctx, 'irgatos_irgat_manage', { action: 'update', irgat: 'i1', model: 'opus' });
    expect(modelOnly).toMatchObject({ isError: true, text: '"model" needs "harness".' });
    expect(made()).toHaveLength(1);
    const empty = await call(ctx, 'irgatos_irgat_manage', { action: 'update', irgat: 'i1' });
    expect(empty).toMatchObject({ isError: true, text: 'Nothing to update: give at least one field.' });
  });

  it('saves soul, state and playbook and forgets one memory line', async () => {
    const { ctx, made } = fakeApp({ irgats: IRGATS });
    await call(ctx, 'irgatos_irgat_manage', { action: 'save_soul', irgat: 'infra', text: 'S', was: 'old' });
    await call(ctx, 'irgatos_irgat_manage', { action: 'save_state', irgat: 'infra', text: 'T' });
    await call(ctx, 'irgatos_irgat_manage', { action: 'save_playbook', irgat: 'infra', text: 'P' });
    await call(ctx, 'irgatos_irgat_manage', { action: 'forget_memory', irgat: 'infra', index: 3, text: 'fact' });
    expect(made().map((entry) => [entry.action, entry.body])).toEqual([
      ['irgatSoul', { irgatId: 'i1', soul: 'S', was: 'old' }],
      ['irgatSoul', { irgatId: 'i1', file: 'state', text: 'T' }],
      ['irgatSoul', { irgatId: 'i1', file: 'playbook', text: 'P' }],
      ['irgatForget', { irgatId: 'i1', index: 3, text: 'fact' }],
    ]);
    const missing = await call(ctx, 'irgatos_irgat_manage', { action: 'forget_memory', irgat: 'infra', text: 'x' });
    expect(missing).toMatchObject({ isError: true, text: '"index" is required.' });
  });

  it('names the choices when the Irgat is ambiguous or unknown', async () => {
    const { ctx } = fakeApp({ irgats: IRGATS });
    const none = await call(ctx, 'irgatos_irgat_manage', { action: 'get', irgat: 'nobody' });
    expect(none.text).toContain('Infra (i1), LocalAI (i2)');
  });
});

describe('irgatos_irgat_habits', () => {
  it('lists habits from the Irgat detail', async () => {
    const habits = [{ id: 'h1', name: 'CI', state: 'scheduled' }];
    const { ctx } = fakeApp({ irgats: IRGATS, irgat: { id: 'i1', habits } });
    expect((await call(ctx, 'irgatos_irgat_habits', { action: 'list', irgat: 'infra' })).data).toEqual({
      irgatId: 'i1',
      habits,
    });
  });

  it('creates, commands, frees and deletes habits through irgatHabit', async () => {
    const { ctx, made } = fakeApp({ irgats: IRGATS, irgatHabit: { done: true } });
    const schedule = { kind: 'daily', time: '09:00' };
    await call(ctx, 'irgatos_irgat_habits', {
      action: 'create',
      irgat: 'infra',
      name: 'CI',
      instructions: 'Check CI',
      schedule,
      readOnly: true,
    });
    await call(ctx, 'irgatos_irgat_habits', { action: 'pause', irgat: 'infra', habitId: 'h1' });
    await call(ctx, 'irgatos_irgat_habits', { action: 'set_free_hand', irgat: 'infra', habitId: 'h1', freeHand: false });
    await call(ctx, 'irgatos_irgat_habits', { action: 'delete', irgat: 'infra', habitId: 'h1' });
    expect(made().map((entry) => entry.body)).toEqual([
      { irgatId: 'i1', command: 'create', name: 'CI', instructions: 'Check CI', schedule, readOnly: true },
      { irgatId: 'i1', command: 'pause', habitId: 'h1' },
      { irgatId: 'i1', command: 'setFreeHand', habitId: 'h1', freeHand: false },
      { irgatId: 'i1', command: 'delete', habitId: 'h1' },
    ]);
    const noId = await call(ctx, 'irgatos_irgat_habits', { action: 'run', irgat: 'infra' });
    expect(noId).toMatchObject({ isError: true, text: '"habitId" is required.' });
  });
});

describe('irgatos_irgat_tasks', () => {
  it('lists, adds and settles tasks through irgatTask', async () => {
    const tasks = [{ id: 't1', title: 'Deploy', status: 'active' }];
    const { ctx, made } = fakeApp({ irgats: IRGATS, irgat: { id: 'i2', tasks } });
    expect((await call(ctx, 'irgatos_irgat_tasks', { action: 'list', irgat: 'localai' })).data.tasks).toEqual(tasks);
    await call(ctx, 'irgatos_irgat_tasks', {
      action: 'add',
      irgat: 'localai',
      title: 'Watch',
      priority: 'high',
      wakeAt: '2h',
    });
    await call(ctx, 'irgatos_irgat_tasks', { action: 'done', irgat: 'localai', taskId: 't1', note: 'ok' });
    await call(ctx, 'irgatos_irgat_tasks', { action: 'snooze', irgat: 'localai', taskId: 't1' });
    await call(ctx, 'irgatos_irgat_tasks', { action: 'cancel', irgat: 'localai', taskId: 't1', wakeAt: '1h' });
    expect(made().slice(1).map((entry) => [entry.action, entry.body])).toEqual([
      ['irgatTask', { irgatId: 'i2', command: 'add', title: 'Watch', priority: 'high', wakeAt: '2h' }],
      ['irgatTask', { irgatId: 'i2', command: 'done', taskId: 't1', note: 'ok' }],
      ['irgatTask', { irgatId: 'i2', command: 'snooze', taskId: 't1' }],
      // wakeAt only means something to snooze.
      ['irgatTask', { irgatId: 'i2', command: 'cancel', taskId: 't1' }],
    ]);
  });
});

describe('irgatos_chat_manage', () => {
  it('maps each action onto the app call with its exact fields', async () => {
    const { ctx, made } = fakeApp({ history: { chats: [] }, search: { results: [] }, branches: { current: 'main' } });
    const s = 'c1';
    await call(ctx, 'irgatos_chat_manage', { action: 'history' });
    await call(ctx, 'irgatos_chat_manage', { action: 'search', query: 'login bug' });
    await call(ctx, 'irgatos_chat_manage', { action: 'branches', project: '/Users/me/app' });
    await call(ctx, 'irgatos_chat_manage', { action: 'rename', sessionId: s, title: 'Login' });
    await call(ctx, 'irgatos_chat_manage', { action: 'fork', sessionId: s, blockId: 'b7' });
    await call(ctx, 'irgatos_chat_permissions', { action: 'set_mode', sessionId: s, mode: 'auto' });
    await call(ctx, 'irgatos_chat_permissions', { action: 'secret_approval', sessionId: s, blockId: 'b9', answer: 'once' });
    await call(ctx, 'irgatos_chat_permissions', { action: 'secret_approval', sessionId: s, blockId: 'b10', answer: 'always' });
    await call(ctx, 'irgatos_chat_manage', { action: 'review_mark', sessionId: s, turnAt: 42, state: null });
    expect(made().map((entry) => [entry.method, entry.action, entry.query, entry.body])).toEqual([
      ['GET', 'history', '', undefined],
      ['GET', 'search', '?q=login+bug', undefined],
      ['GET', 'branches', '?cwd=%2FUsers%2Fme%2Fapp', undefined],
      ['POST', 'renameChat', '', { sessionId: s, title: 'Login' }],
      ['POST', 'forkChat', '', { sessionId: s, blockId: 'b7' }],
      ['POST', 'setMode', '', { sessionId: s, mode: 'auto' }],
      ['POST', 'secretApproval', '', { sessionId: s, blockId: 'b9', answer: 'once' }],
      ['POST', 'secretApproval', '', { sessionId: s, blockId: 'b10', answer: 'always' }],
      ['POST', 'reviewMark', '', { sessionId: s, turnAt: 42, state: null }],
    ]);
  });

  it('keeps permission changes out of chat_manage, in a destructive tool', async () => {
    const { ctx } = fakeApp();
    const moved = await call(ctx, 'irgatos_chat_manage', { action: 'set_mode', sessionId: 'c1', mode: 'full-access' });
    expect(moved.isError).toBe(true);
    const tool = IRGAT_MANAGEMENT_TOOLS.find((entry) => entry.name === 'irgatos_chat_permissions');
    expect(tool?.annotations).toMatchObject({ destructiveHint: true });
    expect(tool?.description).toContain('full-access');
  });

  it('asks for the fields an action needs', async () => {
    const { ctx } = fakeApp();
    expect(await call(ctx, 'irgatos_chat_manage', { action: 'rename', title: 'x' })).toMatchObject({
      isError: true,
      text: '"sessionId" is required.',
    });
    expect(await call(ctx, 'irgatos_chat_manage', { action: 'review_mark', sessionId: 'c1', turnAt: 1 })).toMatchObject({
      isError: true,
      text: '"state" is required (reviewed, later or null).',
    });
  });
});
