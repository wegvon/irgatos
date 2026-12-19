import { describe, expect, it } from 'vitest';

import {
  type Context,
  type Fetch,
  handleMessage,
  hostOf,
  IrgatosClient,
  loadInstances,
  readHostNames,
  shapeOverview,
  shapeSession,
} from './server';

type Call = { method: string; url: string; headers: Record<string, string>; body?: unknown };

function fakeApp(answers: Record<string, unknown | ((body: unknown) => unknown)>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const action = new URL(url).pathname.replace('/api/', '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, url, headers: init.headers as Record<string, string>, body });
    const answer = answers[action];
    if (answer === undefined)
      return new Response(JSON.stringify({ ok: false, error: 'nope' }), { status: 422 });
    const result = await (typeof answer === 'function' ? answer(body) : answer);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as unknown as Fetch;
  let clock = 0;
  const ctx: Context = {
    instances: () => [{ name: 'local', url: 'http://127.0.0.1:47620', token: 't0k' }],
    client: (name = 'local') => {
      if (name !== 'local') throw new Error(`Unknown Irgatos instance "${name}".`);
      return new IrgatosClient({ name, url: 'http://127.0.0.1:47620', token: 't0k' }, fetchImpl);
    },
    hostNames: () => ({ box: 'claude-box' }),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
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

const session = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  title: 'Fix login',
  harness: 'claude',
  model: 'Opus',
  cwd: 'remote://box/home/me/app',
  projectLabel: 'app',
  busy: false,
  requests: [],
  omitted: 0,
  blocks: [
    { id: 'b1', role: 'user', text: 'fix it' },
    { id: 'b2', role: 'tool', text: '', tool: { label: 'Run tests', output: 'x'.repeat(2000) } },
    { id: 'b3', role: 'assistant', text: 'Done.' },
  ],
  ...over,
});

describe('protocol', () => {
  it('negotiates the protocol and lists tools', async () => {
    const { ctx } = fakeApp({});
    const init = (await handleMessage(
      { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      ctx,
    )) as { result: { protocolVersion: string; capabilities: unknown } };
    expect(init.result.protocolVersion).toBe('2025-03-26');
    const list = (await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx)) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[] };
    };
    expect(list.result.tools.map((tool) => tool.name)).toContain('irgatos_delegate');
    for (const tool of list.result.tools) {
      expect(typeof tool.annotations?.destructiveHint).toBe('boolean');
    }
    const destructive = list.result.tools
      .filter((tool) => tool.annotations?.destructiveHint)
      .map((tool) => tool.name)
      .sort();
    expect(destructive).toEqual([
      'irgatos_board',
      'irgatos_chat_permissions',
      'irgatos_delete',
      'irgatos_deploy',
      'irgatos_feed',
      'irgatos_group_delete',
      'irgatos_ideas',
      'irgatos_irgat_habits',
      'irgatos_irgat_manage',
      'irgatos_notes',
      'irgatos_remove_worktree',
    ]);
    expect(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx)).toBeNull();
  });

  it('reports app errors as tool errors, not protocol errors', async () => {
    const { ctx } = fakeApp({});
    const result = await callTool(ctx, 'irgatos_status', { sessionId: 'gone' });
    expect(result).toMatchObject({ isError: true, text: 'nope' });
    const unknown = await callTool(ctx, 'irgatos_status', { sessionId: 's', instance: 'mars' });
    expect(unknown.isError).toBe(true);
  });

  it('reads any reply that is not an envelope as an HTTP error', async () => {
    const client = (body: string, status = 200) =>
      new IrgatosClient(
        { name: 'local', url: 'http://127.0.0.1:47620', token: 't0k' },
        (async () => new Response(body, { status })) as unknown as Fetch,
      );
    await expect(client('null', 502).read('overview')).rejects.toThrow('HTTP 502');
    await expect(client('{"ok":false,"error":"Busy, try again"}', 503).read('overview')).rejects.toThrow(
      'Busy, try again',
    );
    await expect(client('not json', 500).read('overview')).rejects.toThrow('answered HTTP 500');
    await expect(client('{"ok":true,"result":{"a":1}}').read('overview')).resolves.toEqual({ a: 1 });
  });
});

describe('tools', () => {
  it('delegates to a remote project with auth and the write header, then names it', async () => {
    const { ctx, calls } = fakeApp({ newChat: { sessionId: 'new1' }, renameChat: { renamed: true } });
    const result = await callTool(ctx, 'irgatos_delegate', {
      prompt: 'Add tests',
      project: 'remote://box/home/me/app',
      harness: 'codex',
      mode: 'auto',
      title: 'Tests',
    });
    expect(result.data).toEqual({ sessionId: 'new1', instance: 'local', host: 'claude-box' });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      body: { text: 'Add tests', cwd: 'remote://box/home/me/app', harness: 'codex', mode: 'auto' },
      headers: { Authorization: 'Bearer t0k', 'X-Irgatos-Web': '1' },
    });
    expect(calls[1].body).toEqual({ id: 'new1', title: 'Tests' });
  });

  it('waits until the chat stops running', async () => {
    let reads = 0;
    const { ctx } = fakeApp({
      session: () => session({ busy: ++reads < 3, activity: reads < 3 ? 'Editing' : undefined }),
    });
    const result = await callTool(ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 30 });
    expect(reads).toBe(3);
    expect(result.data).toMatchObject({ state: 'idle', lastReply: 'Done.', timedOut: false, host: 'claude-box' });
  });

  it('returns at once when the chat needs input, and times out while running', async () => {
    const approval = { kind: 'approval', requestId: 7, label: 'Run rm' };
    const blocked = fakeApp({ session: session({ busy: true, requests: [approval] }) });
    const waiting = await callTool(blocked.ctx, 'irgatos_wait', { sessionId: 's1' });
    expect(waiting.data).toMatchObject({ state: 'needsInput', waitingOn: [approval], timedOut: false });

    const busy = fakeApp({ session: session({ busy: true }) });
    const timedOut = await callTool(busy.ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 5 });
    expect(timedOut.data).toMatchObject({ state: 'running', timedOut: true });
  });

  it('wakes on the change stream instead of polling', async () => {
    let busy = true;
    let reads = 0;
    let push: (text: string) => void = () => {};
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const action = new URL(url).pathname.replace('/api/', '');
      seen.push({ url, headers: init.headers as Record<string, string> });
      if (action === 'events') {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            push = (text) => controller.enqueue(encoder.encode(text));
            init.signal?.addEventListener('abort', () => controller.close());
            push('retry: 3000\n: connected\n\n');
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      reads++;
      return new Response(JSON.stringify({ ok: true, result: session({ busy }) }), { status: 200 });
    }) as unknown as Fetch;
    const ctx: Context = {
      instances: () => [],
      client: () => new IrgatosClient({ name: 'local', url: 'http://127.0.0.1:47620', token: 't0k' }, fetchImpl),
      hostNames: () => ({}),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    };
    const started = Date.now();
    const waiting = callTool(ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 30 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reads).toBe(1);
    // A note for another chat, and a keepalive, do not wake it.
    push('data: {"type":"session","sessionId":"other"}\n\n: keepalive\n\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).toBe(1);
    busy = false;
    push('data: {"type":"session",');
    push('"sessionId":"s1"}\r\n\r\n');
    const result = await waiting;
    expect(result.data).toMatchObject({ state: 'idle', timedOut: false });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(reads).toBe(2);
    expect(seen[0].url).toBe('http://127.0.0.1:47620/api/events');
    expect(seen[0].headers.Authorization).toBe('Bearer t0k');
  });

  it('does not wait for a change stream that never answers', async () => {
    const approval = { kind: 'approval', requestId: 7, label: 'Run rm' };
    const { ctx } = fakeApp({
      events: () => new Promise(() => {}),
      session: session({ busy: true, requests: [approval] }),
    });
    const waiting = await callTool(ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 5 });
    expect(waiting.data).toMatchObject({ state: 'needsInput', timedOut: false });

    const busy = fakeApp({ events: () => new Promise(() => {}), session: session({ busy: true }) });
    const timedOut = await callTool(busy.ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 5 });
    expect(timedOut.data).toMatchObject({ state: 'running', timedOut: true });
  });

  it('polls when the app has no change stream', async () => {
    let reads = 0;
    const slept: number[] = [];
    const { ctx, calls } = fakeApp({
      events: () => new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404 }),
      session: () => session({ busy: ++reads < 3 }),
    });
    const sleep = ctx.sleep;
    ctx.sleep = async (ms) => {
      slept.push(ms);
      await sleep(ms);
    };
    const result = await callTool(ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 30 });
    expect(result.data).toMatchObject({ state: 'idle', timedOut: false });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/api/events',
      '/api/session',
      '/api/session',
      '/api/session',
    ]);
    expect(slept).toEqual([1_500, 1_500]);
  });

  it('answers approvals in the app’s shape', async () => {
    const { ctx, calls } = fakeApp({ approval: { decided: 'allow' } });
    await callTool(ctx, 'irgatos_respond', { sessionId: 's1', requestId: 7, decision: 'allow' });
    expect(calls[0].body).toEqual({ id: 's1', requestId: 7, decision: 'allow' });
  });

  // Claude Code uses the whole question and option text as ids.
  const question = {
    kind: 'question',
    requestId: 9,
    prompt: {
      title: 'Home on reset',
      questions: [
        {
          id: 'What should reset do with the home?',
          header: 'Home on reset',
          prompt: 'What should reset do with the home?',
          multiSelect: false,
          allowCustom: true,
          options: [
            { id: 'Wipe the whole home (Recommended)', label: 'Wipe the whole home', recommended: true },
            { id: 'Keep files, clear sign-ins', label: 'Keep files, clear sign-ins' },
          ],
        },
      ],
    },
  };
  const realId = 'What should reset do with the home?';

  it('shows questions with short keys', async () => {
    const { ctx } = fakeApp({ session: session({ requests: [question] }) });
    const status = await callTool(ctx, 'irgatos_status', { sessionId: 's1' });
    expect(status.data.waitingOn[0].questions[0]).toMatchObject({
      key: 'q1',
      question: realId,
      allowsFreeText: true,
      options: [
        { key: '1', label: 'Wipe the whole home', recommended: true },
        { key: '2', label: 'Keep files, clear sign-ins' },
      ],
    });
  });

  it('delegates project work into its own worktree unless told otherwise', async () => {
    const { ctx, calls } = fakeApp({ newChat: { sessionId: 's9' } });
    await callTool(ctx, 'irgatos_delegate', { prompt: 'go', project: '/p' });
    await callTool(ctx, 'irgatos_delegate', { prompt: 'go', project: '/p', worktree: 'current' });
    await callTool(ctx, 'irgatos_delegate', { prompt: 'go' });
    expect(calls.filter((call) => call.url.includes('/api/newChat')).map((call) => (call.body as { worktree?: string }).worktree)).toEqual([
      'auto',
      'current',
      undefined,
    ]);
  });

  it('picks a remote project\'s model from that machine\'s catalog', async () => {
    const project = 'remote://box/home/me/app';
    const hostModels = {
      harnesses: [{ harness: 'vibe', title: 'Mistral Vibe', models: [{ id: 'vibe:devstral', name: 'Devstral' }] }],
    };
    const { ctx, calls } = fakeApp({ models: hostModels, newChat: { sessionId: 's9' } });
    await callTool(ctx, 'irgatos_delegate', { prompt: 'go', project, model: 'devstral' });
    expect(calls[0]).toMatchObject({ method: 'GET' });
    expect(new URL(calls[0].url).searchParams.get('cwd')).toBe(project);
    expect(calls[1].body).toMatchObject({ cwd: project, harness: 'vibe', model: 'vibe:devstral' });

    // A model only the local Mac has is refused before anything starts.
    const missing = await callTool(ctx, 'irgatos_delegate', { prompt: 'go', project, model: 'opus' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('No model "opus". Use one of: vibe:devstral (Devstral).');
    expect(calls.filter((call) => call.url.includes('/api/newChat'))).toHaveLength(1);

    // A local project keeps reading the local catalog.
    await callTool(ctx, 'irgatos_delegate', { prompt: 'go', project: '/p', model: 'devstral' });
    expect(calls.at(-2)!.url).not.toContain('cwd=');
  });

  it('switches a remote chat\'s model from that machine\'s catalog', async () => {
    const hostModels = {
      harnesses: [
        { harness: 'vibe', title: 'Mistral Vibe', models: [{ id: 'vibe:devstral', name: 'Devstral' }] },
        { harness: 'antigravity', title: 'Antigravity', models: [{ id: 'antigravity:devstral', name: 'Devstral' }] },
      ],
    };
    const { ctx, calls } = fakeApp({
      session: session({ harness: 'vibe', cwd: 'remote://box/home/me/app' }),
      models: hostModels,
      setModel: { model: 'vibe:devstral' },
    });
    const done = await callTool(ctx, 'irgatos_set_model', { sessionId: 's1', model: 'devstral' });
    expect(done.isError).toBe(false);
    expect(new URL(calls[0].url).searchParams.get('limit')).toBe('1');
    expect(new URL(calls[1].url).pathname).toBe('/api/models');
    expect(new URL(calls[1].url).searchParams.get('cwd')).toBe('remote://box/home/me/app');
    // The chat's own provider settles a name both of the host's providers list.
    expect(calls[2].body).toEqual({ id: 's1', harness: 'vibe', model: 'vibe:devstral' });

    // A model only the local Mac has is refused before anything changes.
    const missing = await callTool(ctx, 'irgatos_set_model', { sessionId: 's1', model: 'opus' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('No model "opus" for vibe. Use one of: vibe:devstral (Devstral).');
    expect(calls.filter((call) => call.url.includes('/api/setModel'))).toHaveLength(1);
  });

  it('lists and deletes worktrees on a host', async () => {
    const project = 'remote://box/home/me/app';
    const { ctx, calls } = fakeApp({
      worktrees: { worktrees: [{ path: `${project}`, branch: 'main', isMain: true }] },
      removeWorktree: { removed: true },
    });
    const listed = (await callTool(ctx, 'irgatos_worktrees', { project })).data;
    expect(listed).toMatchObject({ host: 'claude-box', worktrees: [{ branch: 'main' }] });
    expect(calls[0]).toMatchObject({ method: 'GET' });
    expect(calls[0].url).toContain('cwd=remote');
    await callTool(ctx, 'irgatos_remove_worktree', { project, path: `${project}-worktrees/wt-x` });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      body: { cwd: project, path: `${project}-worktrees/wt-x`, force: false },
    });
  });

  it('deletes a chat through the app', async () => {
    const { ctx, calls } = fakeApp({ deleteChat: { deleted: true } });
    const result = await callTool(ctx, 'irgatos_delete', { sessionId: 's1' });
    expect(result.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({ method: 'POST', body: { id: 's1' } });
    expect(calls[0].url).toContain('/api/deleteChat');
  });

  it.each([
    [{ q1: ['1'] }, 'Wipe the whole home (Recommended)'],
    [{ q1: ['Wipe the whole home'] }, 'Wipe the whole home (Recommended)'],
    [{ 'Home on reset': ['keep files, clear sign-ins'] }, 'Keep files, clear sign-ins'],
    [{ [realId]: ['Wipe the whole home (Recommended)'] }, 'Wipe the whole home (Recommended)'],
  ])('maps %j to the harness ids', async (answers, option) => {
    const { ctx, calls } = fakeApp({ session: session({ requests: [question] }), answer: { answered: 'answered' } });
    const result = await callTool(ctx, 'irgatos_answer', { sessionId: 's1', requestId: 9, answers });
    expect(result.isError).toBe(false);
    expect(calls.at(-1)!.body).toEqual({ id: 's1', requestId: 9, answers: { [realId]: [option] }, custom: {} });
  });

  it('refuses answers that match nothing instead of skipping', async () => {
    const { ctx, calls } = fakeApp({ session: session({ requests: [question] }), answer: { answered: 'answered' } });
    const wrong = await callTool(ctx, 'irgatos_answer', { sessionId: 's1', requestId: 9, answers: { q1: ['7'] } });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain('1=Wipe the whole home');
    const empty = await callTool(ctx, 'irgatos_answer', { sessionId: 's1', requestId: 9 });
    expect(empty).toMatchObject({ isError: true, text: expect.stringContaining('skip:true') });
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('sends free text and explicit skips', async () => {
    const { ctx, calls } = fakeApp({ session: session({ requests: [question] }), answer: { answered: 'answered' } });
    await callTool(ctx, 'irgatos_answer', { sessionId: 's1', requestId: 9, custom: { q1: 'Wipe, but keep ~/notes' } });
    expect(calls.at(-1)!.body).toEqual({
      id: 's1',
      requestId: 9,
      answers: {},
      custom: { [realId]: 'Wipe, but keep ~/notes' },
    });
    await callTool(ctx, 'irgatos_answer', { sessionId: 's1', requestId: 9, skip: true });
    expect(calls.at(-1)!.body).toEqual({ id: 's1', requestId: 9, skip: true });
  });

  it('shows and answers a numbered question parsed from the last reply', async () => {
    const TEXT_QUESTION_ID = -2147483647;
    const textQuestion = {
      kind: 'question',
      requestId: TEXT_QUESTION_ID,
      prompt: {
        requestId: TEXT_QUESTION_ID,
        questions: [
          {
            id: 'r1',
            prompt: 'Which database?',
            multiSelect: false,
            allowCustom: true,
            options: [
              { id: '1', label: 'SQLite', wireLabel: 'SQLite (Recommended)', recommended: true },
              { id: '2', label: 'Postgres' },
            ],
          },
        ],
      },
    };
    const { ctx, calls } = fakeApp({
      session: session({ requests: [textQuestion] }),
      answer: { answered: 'answered' },
    });
    const waited = await callTool(ctx, 'irgatos_wait', { sessionId: 's1' });
    expect(waited.data).toMatchObject({
      state: 'needsInput',
      waitingOn: [
        {
          kind: 'question',
          requestId: TEXT_QUESTION_ID,
          questions: [{ key: 'q1', question: 'Which database?', options: [{ recommended: true }, {}] }],
          howToAnswer: expect.stringContaining('irgatos_answer'),
        },
      ],
    });
    const status = await callTool(ctx, 'irgatos_status', { sessionId: 's1' });
    expect(status.data).toMatchObject({ state: 'needsInput', waitingOn: [{ requestId: TEXT_QUESTION_ID }] });

    const chosen = await callTool(ctx, 'irgatos_answer', {
      sessionId: 's1',
      requestId: TEXT_QUESTION_ID,
      answers: { q1: ['2'] },
    });
    expect(chosen.isError).toBe(false);
    expect(calls.at(-1)!.body).toEqual({
      id: 's1',
      requestId: TEXT_QUESTION_ID,
      answers: { r1: ['2'] },
      custom: {},
    });
    await callTool(ctx, 'irgatos_answer', { sessionId: 's1', requestId: TEXT_QUESTION_ID, custom: { q1: 'MySQL' } });
    expect(calls.at(-1)!.body).toEqual({
      id: 's1',
      requestId: TEXT_QUESTION_ID,
      answers: {},
      custom: { r1: 'MySQL' },
    });
    await callTool(ctx, 'irgatos_answer', { sessionId: 's1', requestId: TEXT_QUESTION_ID, skip: true });
    expect(calls.at(-1)!.body).toEqual({ id: 's1', requestId: TEXT_QUESTION_ID, skip: true });
  });

  it('groups projects by host', async () => {
    const choice = { harness: 'claude', model: 'opus' };
    const { ctx } = fakeApp({
      projects: {
        projects: [
          { path: '', label: 'Chat', choice },
          { path: '/Users/me/app', label: 'app', choice },
          { path: 'remote://box/srv/api', label: 'api', choice },
        ],
        harnesses: [],
      },
      models: {
        harnesses: [
          {
            harness: 'claude',
            title: 'Claude',
            models: [
              { id: 'opus', name: 'Opus', effort: { default: 'high', options: ['low', 'high'] } },
              { id: 'haiku', name: 'Haiku' },
            ],
          },
        ],
      },
    });
    const result = await callTool(ctx, 'irgatos_projects', {});
    expect(Object.keys(result.data.hosts)).toEqual(['local', 'claude-box']);
    expect(result.data.hosts['claude-box'][0].project).toBe('remote://box/srv/api');
    expect(result.data.harnesses).toEqual([
      {
        harness: 'claude',
        title: 'Claude',
        models: [
          { id: 'opus', name: 'Opus', efforts: ['low', 'high'], defaultEffort: 'high' },
          { id: 'haiku', name: 'Haiku' },
        ],
      },
    ]);
  });

  const models = {
    harnesses: [
      {
        harness: 'claude',
        title: 'Claude Code',
        models: [
          { id: 'claude:opus', name: 'Opus 5.5' },
          { id: 'claude:sonnet', name: 'Sonnet 5.5' },
          { id: 'claude:sonnet-5', name: 'Sonnet 5' },
        ],
      },
      { harness: 'codex', title: 'Codex', models: [{ id: 'codex:gpt-6', name: 'GPT-6' }] },
    ],
  };

  it.each([
    ['claude:sonnet', 'claude', 'claude:sonnet'],
    ['sonnet', 'claude', 'claude:sonnet'],
    ['Sonnet 5.5', 'claude', 'claude:sonnet'],
    ['claude-sonnet-5-5', 'claude', 'claude:sonnet'],
    ['sonnet-5', 'claude', 'claude:sonnet-5'],
    ['gpt-6', 'codex', 'codex:gpt-6'],
  ])('delegates with model %s', async (model, harness, id) => {
    const { ctx, calls } = fakeApp({ models, newChat: { sessionId: 's9' } });
    const result = await callTool(ctx, 'irgatos_delegate', { prompt: 'go', model, effort: 'high' });
    expect(result.isError).toBe(false);
    expect(calls.at(-1)!.body).toEqual({ text: 'go', mode: 'auto', harness, model: id, effort: 'high' });
  });

  it('delegates on the latest Opus at medium effort unless told otherwise', async () => {
    const withEffort = {
      harnesses: [
        {
          ...models.harnesses[0],
          models: [
            { id: 'claude:opus', name: 'Opus 5.5', effort: { options: ['low', 'medium', 'high'] } },
            ...models.harnesses[0].models.slice(1),
          ],
        },
        models.harnesses[1],
      ],
    };
    const { ctx, calls } = fakeApp({ models: withEffort, newChat: { sessionId: 's9' } });
    const bodies = async (args: Record<string, unknown>) => {
      await callTool(ctx, 'irgatos_delegate', { prompt: 'go', project: '/p', ...args });
      return calls.at(-1)!.body;
    };
    expect(await bodies({})).toMatchObject({ harness: 'claude', model: 'claude:opus', effort: 'medium' });
    expect(await bodies({ effort: 'high' })).toMatchObject({ model: 'claude:opus', effort: 'high' });
    expect(await bodies({ model: 'opus' })).toMatchObject({ model: 'claude:opus', effort: 'medium' });
    const sonnet = await bodies({ model: 'sonnet' });
    expect(sonnet).toMatchObject({ harness: 'claude', model: 'claude:sonnet' });
    expect(sonnet).not.toHaveProperty('effort');
    const before = calls.length;
    const codex = await bodies({ harness: 'codex' });
    expect(calls.length - before).toBe(1); // a named harness needs no catalog read
    expect(codex).toMatchObject({ harness: 'codex' });
    expect(codex).not.toHaveProperty('model');
    expect(codex).not.toHaveProperty('effort');
  });

  it('keeps the app default when the catalog does not offer the default model or effort', async () => {
    const send = async (catalog: unknown, project = '/p') => {
      const { ctx, calls } = fakeApp({ models: catalog, newChat: { sessionId: 's9' } });
      await callTool(ctx, 'irgatos_delegate', { prompt: 'go', project });
      return calls;
    };
    // No effort levels on the model: the default model goes without an effort.
    const noEffort = (await send(models)).at(-1)!.body;
    expect(noEffort).toMatchObject({ harness: 'claude', model: 'claude:opus' });
    expect(noEffort).not.toHaveProperty('effort');
    // A remote host without the alias reads its own catalog and sends no model.
    const remote = 'remote://box/home/me/app';
    const aliasless = { harnesses: [{ harness: 'claude', models: [{ id: 'claude:claude-opus-5-5' }] }] };
    const hostCalls = await send(aliasless, remote);
    expect(new URL(hostCalls[0].url).searchParams.get('cwd')).toBe(remote);
    expect(hostCalls.at(-1)!.body).not.toHaveProperty('model');
    expect(hostCalls.at(-1)!.body).not.toHaveProperty('harness');
    // No Claude harness at all, or no catalog: same fallback.
    expect((await send({ harnesses: [models.harnesses[1]] })).at(-1)!.body).not.toHaveProperty('model');
    expect((await send({})).at(-1)!.body).not.toHaveProperty('model');
  });

  it('defaults delegate access mode to auto unless specified', async () => {
    const { ctx, calls } = fakeApp({ newChat: { sessionId: 's9' } });
    await callTool(ctx, 'irgatos_delegate', { prompt: 'go' });
    await callTool(ctx, 'irgatos_delegate', { prompt: 'go', mode: 'supervised' });
    expect(calls.filter((call) => call.url.includes('/api/newChat')).map((call) => (call.body as { mode?: string }).mode)).toEqual(['auto', 'supervised']);
  });

  it('refuses a model it cannot find instead of starting on another', async () => {
    const { ctx, calls } = fakeApp({ models, newChat: { sessionId: 's9' } });
    const result = await callTool(ctx, 'irgatos_delegate', { prompt: 'go', model: 'gpt-7' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('claude:sonnet (Sonnet 5.5)');
    const wrongHarness = await callTool(ctx, 'irgatos_delegate', { prompt: 'go', model: 'sonnet', harness: 'codex' });
    expect(wrongHarness).toMatchObject({ isError: true, text: expect.stringContaining('for codex') });
    expect(calls.some((call) => call.url.includes('newChat'))).toBe(false);
  });

  it('changes the model and effort of a chat', async () => {
    const { ctx, calls } = fakeApp({
      session: session({ cwd: '/Users/me/app' }),
      models,
      setModel: { model: 'claude:sonnet' },
      setEffort: { effort: 'low' },
    });
    await callTool(ctx, 'irgatos_set_model', { sessionId: 's1', model: 'Sonnet 5.5', effort: 'max' });
    // A chat on this Mac keeps reading the local catalog.
    expect(calls.find((call) => call.url.includes('/api/models'))!.url).not.toContain('cwd=');
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      body: { id: 's1', harness: 'claude', model: 'claude:sonnet', effort: 'max' },
    });
    await callTool(ctx, 'irgatos_set_model', { sessionId: 's1', effort: 'low' });
    expect(calls.at(-1)!.url).toContain('/api/setEffort');
    expect(calls.at(-1)!.body).toEqual({ id: 's1', value: 'low' });
    const nothing = await callTool(ctx, 'irgatos_set_model', { sessionId: 's1' });
    expect(nothing.isError).toBe(true);
  });

  it('surfaces Auto Review in status, overview, projects, delegate, wait and dedicated tools', async () => {
    let poll = 0;
    const { ctx, calls } = fakeApp({
      projects: {
        projects: [
          { path: '/Users/me/app', label: 'app', choice: { harness: 'claude', model: 'opus' }, autoReview: true },
        ],
        mode: 'full-access',
      },
      models,
      newChat: { sessionId: 's-new' },
      overview: {
        running: [
          {
            sessionId: 's1',
            bucket: 'running',
            title: 'Feature',
            harness: 'claude',
            project: '/Users/me/app',
            projectLabel: 'app',
            workCwd: '/Users/me/app',
            requests: [],
            editedPaths: [],
            autoReview: {
              state: 'reviewing',
              round: 1,
              maxRounds: 3,
              reviewerHarness: 'vibe',
              reviewerModel: 'deepseek-v4',
              reviewerSessionId: 'rev-1',
            },
          },
        ],
        idle: [],
      },
      session: () => {
        poll += 1;
        if (poll === 1) {
          // Builder turn finished, Auto Review is actively reviewing.
          return session({
            busy: false,
            activity: undefined,
            autoReview: {
              enabled: true,
              mode: 'on',
              projectEnabled: true,
              globalEnabled: true,
              status: {
                state: 'reviewing',
                round: 1,
                maxRounds: 3,
                reviewerHarness: 'vibe',
                reviewerModel: 'deepseek-v4',
                reviewerSessionId: 'rev-1',
              },
            },
          });
        }
        return session({
          busy: false,
          activity: undefined,
          autoReview: {
            enabled: true,
            mode: 'on',
            projectEnabled: true,
            globalEnabled: true,
            status: {
              state: 'approved',
              round: 1,
              score: 9.2,
              summary: 'Clean change',
              reviewerHarness: 'vibe',
              reviewerModel: 'deepseek-v4',
              reviewerSessionId: 'rev-1',
            },
          },
        });
      },
      autoReview: {
        settings: { enabled: true, reviewerHarness: 'vibe', reviewerModel: 'deepseek-v4', maxPatchRounds: 2, targetScore: 8.5 },
        projects: [{ path: '/Users/me/app', label: 'app', autoReview: true }],
        sessions: [
          {
            sessionId: 's1',
            title: 'Feature',
            project: '/Users/me/app',
            mode: 'on',
            enabled: true,
            status: { state: 'approved', round: 1, score: 9.2, summary: 'Clean change', reviewerSessionId: 'rev-1' },
          },
        ],
        pipelines: [],
      },
      setAutoReview: { sessionId: 's1', autoReview: { enabled: false, mode: 'off', projectEnabled: true, globalEnabled: true } },
    });

    const projects = (await callTool(ctx, 'irgatos_projects', {})).data as { hosts: { local: { autoReview?: boolean }[] } };
    expect(projects.hosts.local[0].autoReview).toBe(true);

    const overview = (await callTool(ctx, 'irgatos_overview', {})).data as {
      running: { autoReview?: { state: string; reviewerSessionId?: string } }[];
    };
    expect(overview.running[0].autoReview).toMatchObject({ state: 'reviewing', reviewerSessionId: 'rev-1' });

    await callTool(ctx, 'irgatos_delegate', { prompt: 'Ship it', project: '/Users/me/app', autoReview: 'off' });
    expect(calls.find((call) => call.url.includes('/api/newChat'))?.body).toMatchObject({ autoReview: 'off' });

    // irgatos_wait waits through Auto Review's reviewing state until approved.
    const waited = (await callTool(ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 10 })).data as {
      state: string;
      timedOut: boolean;
      autoReview?: { status?: { state: string; score?: number; reviewerSessionId?: string } };
    };
    expect(poll).toBe(2);
    expect(waited).toMatchObject({
      state: 'idle',
      timedOut: false,
      autoReview: { status: { state: 'approved', score: 9.2, reviewerSessionId: 'rev-1' } },
    });

    // waitForAutoReview: false settles immediately when the builder is not busy.
    poll = 0;
    const fast = (
      await callTool(ctx, 'irgatos_wait', { sessionId: 's1', timeoutSeconds: 0, waitForAutoReview: false })
    ).data as { state: string; autoReview?: { status?: { state: string } } };
    expect(fast.state).toBe('idle');
    expect(fast.autoReview?.status?.state).toBe('reviewing');

    const ar = (await callTool(ctx, 'irgatos_auto_review', { sessionId: 's1' })).data as {
      settings: { targetScore: number };
      sessions: { sessionId: string; host: string }[];
    };
    expect(ar.settings.targetScore).toBe(8.5);
    expect(ar.sessions[0]).toMatchObject({ sessionId: 's1', host: 'local' });

    await callTool(ctx, 'irgatos_set_auto_review', { sessionId: 's1', mode: 'off' });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { id: 's1', mode: 'off' } });
    await callTool(ctx, 'irgatos_set_auto_review', { sessionId: 's1', action: 'stop' });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { id: 's1', action: 'stop' } });
    await callTool(ctx, 'irgatos_set_auto_review', { project: '/Users/me/app', enabled: false });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { cwd: '/Users/me/app', enabled: false } });
  });

  const irgats = {
    enabled: true,
    irgats: [
      {
        id: 'i1',
        name: 'LocalAI',
        mascot: { name: 'crab', color: 'red' },
        projects: ['models'],
        status: 'idle',
        mainChat: { sessionId: 'm1', title: 'LocalAI', status: 'idle' },
        chats: [{ sessionId: 'c1', title: 'Rerank', status: 'idle' }],
      },
      // As builds before 2.14 send it: no main chat.
      { id: 'i2', name: 'Infra', paused: true, projects: [], status: 'working', activity: 'Deploying', chats: [] },
      { id: 'i3', name: 'Infra Backup', projects: [], status: 'idle', chats: [] },
    ],
  };

  it('lists Irgats with their main and topic chats, all or filtered', async () => {
    const { ctx } = fakeApp({ irgats });
    const all = await callTool(ctx, 'irgatos_irgats', {});
    expect(all.data.enabled).toBe(true);
    expect(all.data.irgats[0]).toEqual({
      id: 'i1',
      name: 'LocalAI',
      projects: ['models'],
      status: 'idle',
      mainChat: { sessionId: 'm1', title: 'LocalAI', status: 'idle' },
      chats: [{ sessionId: 'c1', title: 'Rerank', status: 'idle' }],
    });
    expect(all.data.irgats[1]).toEqual({
      id: 'i2', name: 'Infra', paused: true, projects: [], status: 'working', activity: 'Deploying', chats: [],
    });
    const byName = await callTool(ctx, 'irgatos_irgats', { irgat: 'localai' });
    expect(byName.data.irgats.map((irgat: { id: string }) => irgat.id)).toEqual(['i1']);
    // An exact name wins over names that only contain it.
    const exact = await callTool(ctx, 'irgatos_irgats', { irgat: 'infra' });
    expect(exact.data.irgats.map((irgat: { id: string }) => irgat.id)).toEqual(['i2']);
    const byId = await callTool(ctx, 'irgatos_irgats', { irgat: 'i3' });
    expect(byId.data.irgats.map((irgat: { id: string }) => irgat.id)).toEqual(['i3']);
  });

  it('opens an Irgat chat by name, main or topic, and refuses unclear names', async () => {
    const { ctx, calls } = fakeApp({ irgats, irgatOpen: (body: { sessionId?: string }) => ({ sessionId: body.sessionId ?? 'm1' }) });
    const main = await callTool(ctx, 'irgatos_irgat_open', { irgat: 'LocalAI' });
    expect(main.data).toEqual({ sessionId: 'm1', irgatId: 'i1', irgatName: 'LocalAI' });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { irgatId: 'i1' } });
    const topic = await callTool(ctx, 'irgatos_irgat_open', { irgat: 'local', sessionId: 'c1' });
    expect(topic.data.sessionId).toBe('c1');
    expect(calls.at(-1)!.body).toEqual({ irgatId: 'i1', sessionId: 'c1' });

    const unknown = await callTool(ctx, 'irgatos_irgat_open', { irgat: 'Asistan' });
    expect(unknown).toMatchObject({ isError: true, text: expect.stringContaining('No Irgat "Asistan"') });
    const ambiguous = await callTool(ctx, 'irgatos_irgat_open', { irgat: 'inf' });
    expect(ambiguous).toMatchObject({ isError: true, text: expect.stringContaining('matches several Irgats') });
    expect(calls.filter((call) => call.url.includes('irgatOpen'))).toHaveLength(2);
  });

  it('starts a titled topic chat, then sets its model and sends its prompt', async () => {
    const { ctx, calls } = fakeApp({
      irgats,
      models,
      irgatNewChat: (body: { title?: string }) => ({ sessionId: 'n1', title: body.title ?? 'Chat 2' }),
      setModel: {},
      setEffort: {},
      send: {},
    });
    const titled = await callTool(ctx, 'irgatos_irgat_new_chat', { irgat: 'LocalAI', title: 'Rerank v2' });
    expect(titled.data).toEqual({ sessionId: 'n1', irgatId: 'i1', irgatName: 'LocalAI', title: 'Rerank v2', sent: false });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { irgatId: 'i1', title: 'Rerank v2' } });

    calls.length = 0;
    const sent = await callTool(ctx, 'irgatos_irgat_new_chat', { irgat: 'i1', title: 'Evals', prompt: 'Run them' });
    expect(sent.data.sent).toBe(true);
    expect(calls.at(-1)).toMatchObject({ url: expect.stringContaining('/api/send'), body: { id: 'n1', text: 'Run them' } });

    calls.length = 0;
    await callTool(ctx, 'irgatos_irgat_new_chat', { irgat: 'i1', prompt: 'go', model: 'sonnet', effort: 'high' });
    const posted = calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname);
    expect(posted).toEqual(['/api/irgatNewChat', '/api/setModel', '/api/send']);
    expect(calls.find((call) => call.url.includes('setModel'))!.body).toEqual({
      id: 'n1', harness: 'claude', model: 'claude:sonnet', effort: 'high',
    });

    calls.length = 0;
    await callTool(ctx, 'irgatos_irgat_new_chat', { irgat: 'i1', effort: 'low' });
    expect(calls.at(-1)).toMatchObject({ url: expect.stringContaining('/api/setEffort'), body: { id: 'n1', value: 'low' } });
  });

  it('renames the new chat when an older app ignores its title', async () => {
    const { ctx, calls } = fakeApp({ irgats, irgatNewChat: { sessionId: 'n1' }, renameChat: {} });
    const result = await callTool(ctx, 'irgatos_irgat_new_chat', { irgat: 'LocalAI', title: 'Rerank v2' });
    expect(result.data.title).toBe('Rerank v2');
    expect(calls.at(-1)).toMatchObject({ url: expect.stringContaining('/api/renameChat'), body: { id: 'n1', title: 'Rerank v2' } });
  });
});

describe('waits the app keeps outside requests', () => {
  it('counts secret cards and deploys as needing input, with the ids to answer them', () => {
    const shaped = shapeSession(
      session({
        secrets: [
          { kind: 'secretApproval', blockId: 'b7', approval: { label: 'Stripe key', action: 'run', program: 'gh' } },
          { kind: 'secretRequest', blockId: 'b8', request: { name: 'API_KEY', label: 'API key', description: 'For deploys' } },
        ],
        deploys: [{ id: 'd1', target: 'prod', branch: 'main', commit: 'abcdef1234567890', dirty: false }],
        workCwd: '/Users/me/app-wt/x',
      }),
    );
    expect(shaped.state).toBe('needsInput');
    expect(shaped.workCwd).toBe('/Users/me/app-wt/x');
    expect(shaped.waitingOn).toMatchObject([
      { kind: 'secretApproval', blockId: 'b7', secret: 'Stripe key', detail: 'run: gh' },
      { kind: 'secretRequest', blockId: 'b8', secret: 'API key', detail: 'For deploys' },
      { kind: 'deploy', requestId: 'd1', target: 'prod', detail: 'branch main, commit abcdef123456' },
    ]);
    expect(shaped.waitingOn?.[0].howToAnswer).toContain('always');
    expect(shaped.waitingOn?.[1].howToAnswer).toContain('Only the user');
  });

  it('keeps message ids and times, and a long last reply whole', () => {
    const reply = 'r'.repeat(15_000);
    const shaped = shapeSession(
      session({ blocks: [{ id: 'b1', at: 5, role: 'user', text: 'go', files: ['spec.md'] }, { id: 'b2', role: 'assistant', text: reply }] }),
    );
    expect(shaped.transcript[0]).toMatchObject({ id: 'b1', at: 5, files: ['spec.md'] });
    expect(shaped.lastReply).toBe(reply);
  });

  it('shows waits, review turns and Irgat tasks waiting on the user in the overview', () => {
    const overview = shapeOverview({
      needsYou: [{ sessionId: 'a', bucket: 'needsYou', deploys: [{ id: 'd1', target: 'staging' }] }],
      review: [{ sessionId: 'b', bucket: 'review', turnAt: 42 }],
      waitingTasks: [{ irgatName: 'Infra', sessionId: 'c', task: { id: 't1', title: 'Renew cert', nextStep: 'Ask user' } }],
    });
    expect(overview.needsYou?.[0].waitingOn).toMatchObject([{ kind: 'deploy', requestId: 'd1' }]);
    expect(overview.review?.[0].turnAt).toBe(42);
    expect(overview.irgatTasksWaitingOnUser).toEqual([
      { irgat: 'Infra', sessionId: 'c', taskId: 't1', title: 'Renew cert', nextStep: 'Ask user' },
    ]);
  });
});

describe('waiting for several chats', () => {
  it('returns the first chat that settles, with the state of the others', async () => {
    let reads = 0;
    const { ctx } = fakeApp({
      session: () => {
        reads++;
        return undefined;
      },
    });
    const states: Record<string, boolean[]> = { s1: [true, true, true], s2: [true, false, false] };
    const seen: Record<string, number> = { s1: 0, s2: 0 };
    const real = ctx.client;
    ctx.client = (name) => {
      const client = real(name);
      client.read = (async (_action: string, params: Record<string, string> = {}) => {
        const id = params.id;
        const busy = states[id][Math.min(seen[id]++, 2)];
        return session({ id, title: id, busy, activity: busy ? 'Working' : undefined });
      }) as typeof client.read;
      return client;
    };
    const result = await callTool(ctx, 'irgatos_wait', { sessionIds: ['s1', 's2'], timeoutSeconds: 30 });
    expect(reads).toBe(0);
    expect(result.data).toMatchObject({ sessionId: 's2', state: 'idle', timedOut: false });
    expect(result.data.others).toEqual([{ sessionId: 's1', title: 's1', state: 'running', doing: 'Working' }]);

    states.s2 = [true, true, true];
    seen.s1 = seen.s2 = 0;
    const timedOut = await callTool(ctx, 'irgatos_wait', { sessionIds: ['s1', 's2'], timeoutSeconds: 3 });
    expect(timedOut.data).toMatchObject({ timedOut: true, sessions: [{ sessionId: 's1' }, { sessionId: 's2' }] });
    expect(timedOut.data.transcript).toBeUndefined();
  });
});

describe('shaping', () => {
  it('reads hosts from remote paths', () => {
    expect(hostOf('remote://box/home/me')).toBe('box');
    expect(hostOf('/Users/me/app')).toBe('local');
    expect(hostOf('remote://box/home/me', { box: 'claude-box' })).toBe('claude-box');
    const read = () => JSON.stringify([{ environmentId: 'box', name: 'claude-box', token: 'secret' }]);
    expect(readHostNames('/data', read)).toEqual({ box: 'claude-box' });
    expect(readHostNames('/data', () => 'not json')).toEqual({});
  });

  it('clips long tool output', () => {
    const shaped = shapeSession(session()) as { transcript: { tool?: { output: string } }[] };
    expect(shaped.transcript[1].tool!.output.length).toBeLessThan(700);
  });

  it('filters the overview by host', () => {
    const row = (sessionId: string, project: string) => ({
      sessionId,
      bucket: 'running',
      title: sessionId,
      harness: 'claude',
      project,
      projectLabel: 'x',
      workCwd: project,
      requests: [],
      editedPaths: [],
    });
    const overview = { running: [row('a', '/Users/me/x'), row('b', 'remote://box/x')], idle: [row('c', '/x')] };
    expect(shapeOverview(overview)).toMatchObject({ idleCount: 1 });
    expect(shapeOverview(overview, undefined, true).idle).toHaveLength(1);
    expect((shapeOverview(overview, 'box').running as { sessionId: string }[]).map((r) => r.sessionId)).toEqual([
      'b',
    ]);
  });
});

describe('config', () => {
  it('adds configured instances after local and lets config override local', () => {
    const env = { IRGATOS_MCP_CONFIG: '/cfg.json' } as NodeJS.ProcessEnv;
    const read = () =>
      JSON.stringify({
        instances: [
          { name: 'studio', url: 'http://100.1.2.3:47620/', token: 'abc' },
          { name: 'bad', url: 'ftp://x' },
        ],
      });
    const instances = loadInstances(read, env);
    expect(instances.map((entry) => entry.name)).toEqual(['local', 'studio']);
    expect(instances[1].url).toBe('http://100.1.2.3:47620');
    const none = loadInstances(() => {
      throw new Error('ENOENT');
    }, env);
    expect(none).toHaveLength(1);
    expect(none[0].tokenFile).toMatch(/web-access\.token$/);
  });
});
