import { describe, expect, it } from 'vitest';

// work.ts first: it must load on its own, not only through server.ts.
import { changesTool, uploadFiles } from './work';
import { type Context, type Fetch, handleMessage, IrgatosClient } from '../server';
import { webActionMethod } from '../../src/contracts';

type Call = { method: string; action: string; query: Record<string, string>; body?: Record<string, unknown> };

function fakeApp(answers: Record<string, unknown | ((body: Record<string, unknown>) => unknown)>, url = 'http://127.0.0.1:47620') {
  const calls: Call[] = [];
  const fetchImpl = (async (href: string, init: RequestInit) => {
    const parsed = new URL(href);
    const action = parsed.pathname.replace('/api/', '');
    if (webActionMethod(action) !== init.method)
      throw new Error(`${init.method} ${action} is not a web-access action.`);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, action, query: Object.fromEntries(parsed.searchParams), body });
    const answer = answers[action];
    if (answer === undefined) return new Response(JSON.stringify({ ok: false, error: 'nope' }), { status: 422 });
    const result = typeof answer === 'function' ? answer(body) : answer;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as unknown as Fetch;
  const client = new IrgatosClient({ name: 'local', url, token: 't' }, fetchImpl);
  const ctx: Context = {
    instances: () => [{ name: 'local', url, token: 't' }],
    client: () => client,
    hostNames: () => ({}),
    sleep: async () => {},
    now: () => 0,
  };
  return { ctx, calls, client };
}

async function callTool(ctx: Context, name: string, args: Record<string, unknown>) {
  const response = (await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    ctx,
  )) as { result: { content: { text: string }[]; isError?: boolean } };
  const text = response.result.content[0].text;
  return { isError: !!response.result.isError, text, data: response.result.isError ? null : JSON.parse(text) };
}

describe('attachments', () => {
  it('uploads a path or base64 data in pieces and names them on the new chat', async () => {
    let next = 0;
    const { ctx, calls, client } = fakeApp({
      upload: (body: Record<string, unknown>) => ({ uploadId: body.uploadId ?? `u${++next}` }),
      newChat: { sessionId: 's9' },
      models: {},
    });
    const big = 'A'.repeat(650_000);
    const ids = await uploadFiles(client, [{ path: '/tmp/spec.md' }, { name: 'big.bin', data: big }], async (path) =>
      Buffer.from(`file at ${path}`),
    );
    expect(ids).toEqual(['u1', 'u2']);
    const uploads = calls.filter((call) => call.action === 'upload').map((call) => call.body!);
    expect(uploads[0]).toEqual({ name: 'spec.md', chunk: Buffer.from('file at /tmp/spec.md').toString('base64'), last: true });
    expect(uploads.slice(1).map((body) => [body.uploadId ?? body.name, (body.chunk as string).length, !!body.last])).toEqual([
      ['big.bin', 300_000, false],
      ['u2', 300_000, false],
      ['u2', 50_000, true],
    ]);

    calls.length = 0;
    await callTool(ctx, 'irgatos_delegate', { prompt: 'Read it', files: [{ name: 'a.txt', data: 'aGk=' }] });
    expect(calls.find((call) => call.action === 'newChat')?.body?.files).toEqual(['u3']);
    await expect(uploadFiles(client, [{ name: 'x' }])).rejects.toThrow('"path", or a "name"');
  });

  it('attaches files to a follow-up message', async () => {
    const { ctx, calls } = fakeApp({ upload: { uploadId: 'u1' }, send: { sent: true } });
    await callTool(ctx, 'irgatos_send', { sessionId: 's1', text: 'Look', files: [{ name: 'a.png', data: 'aGk=' }] });
    expect(calls.at(-1)?.body).toEqual({ id: 's1', text: 'Look', files: ['u1'] });
  });
});

describe('changes', () => {
  const git = () => {
    const runs: string[] = [];
    const run = async (dir: string, args: string[]) => {
      runs.push(`${dir}: ${args.join(' ')}`);
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'irgat/fix-login\n';
      if (args[0] === 'rev-parse') return 'mainsha\n';
      if (args[0] === 'merge-base') return 'basesha1234567890\n';
      if (args[0] === 'log') return 'abc1 Fix login\n';
      if (args[0] === 'status') return ' M src/login.ts\n?? notes.md\n';
      if (args.includes('--stat')) return ' src/login.ts | 2 +-\n';
      return 'diff --git a/src/login.ts b/src/login.ts\n' + 'x'.repeat(5_000);
    };
    return { runs, run };
  };

  it('reads what a worktree chat changed since it left the project checkout', async () => {
    const { ctx } = fakeApp({ session: { id: 's1', cwd: '/Users/me/app', workCwd: '/Users/me/app-wt/fix' } });
    const { runs, run } = git();
    const out = (await changesTool(run).run({ sessionId: 's1', maxChars: 1_000 }, ctx)) as Record<string, unknown>;
    expect(out).toMatchObject({
      folder: '/Users/me/app-wt/fix',
      branch: 'irgat/fix-login',
      base: 'basesha12345',
      commits: ['abc1 Fix login'],
      uncommitted: [' M src/login.ts', '?? notes.md'],
    });
    expect(String(out.patch)).toContain('more chars]');
    expect(runs).toContain('/Users/me/app: rev-parse HEAD');
    expect(runs).toContain('/Users/me/app-wt/fix: merge-base HEAD mainsha');
    expect(runs).toContain('/Users/me/app-wt/fix: diff basesha1234567890');
  });

  it('shows only uncommitted work in the project checkout, narrowed to a path', async () => {
    const { ctx } = fakeApp({ session: { id: 's1', cwd: '/Users/me/app' } });
    const { runs, run } = git();
    const out = (await changesTool(run).run({ sessionId: 's1', path: 'src' }, ctx)) as Record<string, unknown>;
    expect(out.commits).toEqual([]);
    expect(runs).toContain('/Users/me/app: diff HEAD -- src');
    expect(runs.some((line) => line.includes('merge-base'))).toBe(false);
  });

  it('refuses chats and apps on another machine', async () => {
    const remote = fakeApp({ session: { id: 's1', cwd: 'remote://box/home/me/app' } });
    await expect(changesTool(git().run).run({ sessionId: 's1' }, remote.ctx)).rejects.toThrow('another machine');
    const studio = fakeApp({ session: { id: 's1', cwd: '/Users/me/app' } }, 'http://100.101.1.2:47620');
    await expect(changesTool(git().run).run({ sessionId: 's1' }, studio.ctx)).rejects.toThrow('runs on another machine');
  });
});

describe('projects and deploys', () => {
  it('browses, adds and removes projects, and answers deploys', async () => {
    const { ctx, calls } = fakeApp({
      projectBrowse: { path: '/Users/me', entries: [] },
      projectAdd: { path: '/Users/me/new' },
      projectRemove: { removed: true },
      deploy: { decided: 'deploy' },
    });
    await callTool(ctx, 'irgatos_project_manage', { action: 'browse', machine: 'm1' });
    await callTool(ctx, 'irgatos_project_manage', { action: 'add', path: '/Users/me/new' });
    await callTool(ctx, 'irgatos_project_manage', { action: 'remove', path: '/Users/me/old' });
    await callTool(ctx, 'irgatos_deploy', { sessionId: 's1', requestId: 'd1', decision: 'deploy' });
    expect(calls.map(({ method, action, query, body }) => [method, action, body ?? query])).toEqual([
      ['GET', 'projectBrowse', { machine: 'm1' }],
      ['POST', 'projectAdd', { path: '/Users/me/new' }],
      ['POST', 'projectRemove', { path: '/Users/me/old' }],
      ['POST', 'deploy', { sessionId: 's1', requestId: 'd1', decision: 'deploy' }],
    ]);
  });
});
