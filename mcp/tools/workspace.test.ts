import { describe, expect, it } from 'vitest';

import { type Context, type Fetch, handleMessage, IrgatosClient } from '../server';
import { WORKSPACE_TOOLS } from './workspace';

type Call = { method: string; action: string; query: Record<string, string>; body?: unknown };

function fakeApp() {
  const calls: Call[] = [];
  const instances: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    calls.push({
      method: init.method!,
      action: parsed.pathname.replace('/api/', ''),
      query: Object.fromEntries(parsed.searchParams),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify({ ok: true, result: { done: true } }), { status: 200 });
  }) as unknown as Fetch;
  const ctx: Context = {
    instances: () => [{ name: 'local', url: 'http://127.0.0.1:47620', token: 't' }],
    client: (name = 'local') => {
      instances.push(name);
      return new IrgatosClient({ name, url: 'http://127.0.0.1:47620', token: 't' }, fetchImpl);
    },
    hostNames: () => ({}),
    sleep: async () => {},
    now: () => 0,
  };
  return { ctx, calls, instances };
}

async function call(name: string, args: Record<string, unknown>) {
  const { ctx, calls, instances } = fakeApp();
  const response = (await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    ctx,
  )) as { result: { content: { text: string }[]; isError?: boolean } };
  return {
    isError: !!response.result.isError,
    text: response.result.content[0].text,
    calls,
    instances,
  };
}

const GET = (action: string, query: Record<string, string> = {}) => ({
  method: 'GET',
  action,
  query,
});
const POST = (action: string, body: unknown) => ({ method: 'POST', action, query: {}, body });

const P = '/Users/me/app';

// [tool, args, expected request]
const OK_CASES: [string, Record<string, unknown>, Call][] = [
  ['irgatos_board', { action: 'list' }, GET('board')],
  ['irgatos_board', { action: 'list', project: P }, GET('board', { project: P })],
  [
    'irgatos_board',
    { action: 'add', project: P, columnId: 'todo', text: 'Ship #web' },
    POST('boardAdd', { project: P, columnId: 'todo', text: 'Ship #web' }),
  ],
  [
    'irgatos_board',
    { action: 'update', id: 'c1', title: 'New', labels: ['x'] },
    POST('boardUpdate', { id: 'c1', title: 'New', labels: ['x'] }),
  ],
  [
    'irgatos_board',
    { action: 'move', id: 'c1', columnId: 'done', index: 2 },
    POST('boardMove', { id: 'c1', columnId: 'done', index: 2 }),
  ],
  [
    'irgatos_board',
    { action: 'delete', project: P, id: 'c1' },
    POST('boardDelete', { project: P, id: 'c1' }),
  ],
  ['irgatos_board', { action: 'open_chat', id: 'c1' }, POST('boardOpenChat', { id: 'c1' })],

  ['irgatos_notes', { action: 'list' }, GET('notes')],
  ['irgatos_notes', { action: 'read', id: 'n1' }, GET('note', { id: 'n1' })],
  [
    'irgatos_notes',
    { action: 'save', title: 'T', body: 'B', tags: ['a'] },
    POST('noteSave', { title: 'T', body: 'B', tags: ['a'] }),
  ],
  [
    'irgatos_notes',
    { action: 'save', id: 'n1', body: 'B2' },
    POST('noteSave', { id: 'n1', body: 'B2' }),
  ],
  ['irgatos_notes', { action: 'delete', id: 'n1' }, POST('noteDelete', { id: 'n1' })],
  [
    'irgatos_notes',
    { action: 'open_chat', id: 'n1', text: 'Summarise', cwd: P },
    POST('noteChat', { id: 'n1', text: 'Summarise', cwd: P }),
  ],

  ['irgatos_ideas', { action: 'list' }, GET('ideas')],
  [
    'irgatos_ideas',
    { action: 'add', listId: 'l1', text: 'Idea #x' },
    POST('ideaAdd', { listId: 'l1', text: 'Idea #x' }),
  ],
  [
    'irgatos_ideas',
    { action: 'update', id: 'i1', tasks: [{ id: 't', text: 'do', done: false }] },
    POST('ideaUpdate', { id: 'i1', tasks: [{ id: 't', text: 'do', done: false }] }),
  ],
  [
    'irgatos_ideas',
    { action: 'move', id: 'i1', listId: 'l2' },
    POST('ideaMove', { id: 'i1', listId: 'l2' }),
  ],
  ['irgatos_ideas', { action: 'delete', id: 'i1' }, POST('ideaDelete', { id: 'i1' })],

  [
    'irgatos_feed',
    { action: 'list', view: 'saved', interestId: 'ai', unread: true, offset: 30 },
    GET('feed', { view: 'saved', interestId: 'ai', offset: '30', unread: '1' }),
  ],
  ['irgatos_feed', { action: 'list', unread: false }, GET('feed')],
  [
    'irgatos_feed',
    { action: 'trending', since: 'weekly', language: 'rust', refresh: true },
    GET('feedTrending', { since: 'weekly', language: 'rust', refresh: '1' }),
  ],
  [
    'irgatos_feed',
    { action: 'mark', ids: ['f1', 'f2'], read: true, saved: false },
    POST('feedMark', { ids: ['f1', 'f2'], read: true, saved: false }),
  ],
  [
    'irgatos_feed',
    { action: 'mark_all', view: 'filtered' },
    POST('feedMarkAll', { view: 'filtered' }),
  ],
  [
    'irgatos_feed',
    { action: 'add_interest', title: 'Rust', description: 'compilers', enabled: true },
    POST('feedInterest', { title: 'Rust', description: 'compilers', enabled: true }),
  ],
  [
    'irgatos_feed',
    { action: 'delete_interest', id: 'ai' },
    POST('feedInterestDelete', { id: 'ai' }),
  ],
  ['irgatos_feed', { action: 'collect' }, POST('feedCollect', {})],

  ['irgatos_artifacts', { action: 'list', project: P }, GET('artifacts', { project: P })],
  ['irgatos_artifacts', { action: 'read', id: 'a1' }, GET('artifact', { id: 'a1' })],
];

const ERROR_CASES: [string, Record<string, unknown>, string][] = [
  ['irgatos_board', {}, '"action" is required.'],
  [
    'irgatos_board',
    { action: 'archive' },
    'Unknown action "archive" for irgatos_board. Use one of: list, add, update, move, delete, open_chat.',
  ],
  ['irgatos_board', { action: 'toString' }, 'Unknown action "toString"'],
  ['irgatos_board', { action: 'add', text: 'x' }, '"columnId" is required.'],
  ['irgatos_board', { action: 'add', columnId: 'todo' }, '"text" is required.'],
  ['irgatos_board', { action: 'update', title: 'x' }, '"id" is required.'],
  [
    'irgatos_board',
    { action: 'update', id: 'c1' },
    '"update" needs at least one of: title, notes, labels.',
  ],
  ['irgatos_board', { action: 'move', id: 'c1' }, '"columnId" is required.'],
  ['irgatos_board', { action: 'delete' }, '"id" is required.'],
  ['irgatos_board', { action: 'open_chat' }, '"id" is required.'],
  ['irgatos_notes', { action: 'read' }, '"id" is required.'],
  ['irgatos_notes', { action: 'save', tags: ['a'] }, '"save" needs at least one of: title, body.'],
  ['irgatos_notes', { action: 'delete' }, '"id" is required.'],
  ['irgatos_notes', { action: 'open_chat' }, '"id" is required.'],
  ['irgatos_ideas', { action: 'add', text: 'x' }, '"listId" is required.'],
  [
    'irgatos_ideas',
    { action: 'update', id: 'i1' },
    '"update" needs at least one of: title, description, tasks.',
  ],
  ['irgatos_ideas', { action: 'move', id: 'i1' }, '"listId" is required.'],
  ['irgatos_ideas', { action: 'delete' }, '"id" is required.'],
  [
    'irgatos_feed',
    { action: 'mark', ids: [], read: true },
    '"ids" must be a non-empty list of ids.',
  ],
  [
    'irgatos_feed',
    { action: 'mark', ids: ['f1'] },
    '"mark" needs at least one of: read, saved, hidden.',
  ],
  ['irgatos_feed', { action: 'add_interest' }, '"title" is required.'],
  ['irgatos_feed', { action: 'delete_interest' }, '"id" is required.'],
  ['irgatos_artifacts', { action: 'read' }, '"id" is required.'],
  [
    'irgatos_artifacts',
    { action: 'delete', id: 'a1' },
    'Unknown action "delete" for irgatos_artifacts',
  ],
];

describe('workspace tools', () => {
  it.each(OK_CASES)('%s %j', async (name, args, expected) => {
    const { isError, text, calls } = await call(name, args);
    expect(isError, text).toBe(false);
    expect(JSON.parse(text)).toEqual({ done: true });
    expect(calls).toEqual([expected]);
  });

  it.each(ERROR_CASES)('%s %j fails before calling the app', async (name, args, message) => {
    const { isError, text, calls } = await call(name, args);
    expect(isError).toBe(true);
    expect(text).toContain(message);
    expect(calls).toEqual([]);
  });

  it('sends each call to the instance the agent names', async () => {
    expect((await call('irgatos_notes', { action: 'list' })).instances).toEqual(['local']);
    const studio = await call('irgatos_notes', { action: 'list', instance: 'studio' });
    expect(studio.instances).toEqual(['studio']);
    expect(studio.calls).toEqual([GET('notes')]);
  });

  it('covers every action of every tool', () => {
    const tested = new Set(OK_CASES.map(([name, args]) => `${name}:${String(args.action)}`));
    for (const tool of WORKSPACE_TOOLS) {
      const actions = (tool.inputSchema.properties as Record<string, { enum?: string[] }>).action
        .enum!;
      for (const action of actions)
        expect(tested, `${tool.name} ${action}`).toContain(`${tool.name}:${action}`);
    }
  });

  it('lists the tools with schemas and annotations', async () => {
    const { ctx } = fakeApp();
    const listed = (await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx)) as {
      result: {
        tools: {
          name: string;
          inputSchema: Record<string, unknown>;
          annotations: Record<string, unknown>;
        }[];
      };
    };
    const byName = new Map(listed.result.tools.map((tool) => [tool.name, tool]));
    for (const name of [
      'irgatos_board',
      'irgatos_notes',
      'irgatos_ideas',
      'irgatos_feed',
      'irgatos_artifacts',
    ]) {
      const tool = byName.get(name)!;
      expect(tool.inputSchema).toMatchObject({ type: 'object', required: ['action'] });
      expect(tool.inputSchema.properties).toHaveProperty('instance');
    }
    expect(byName.get('irgatos_artifacts')!.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.get('irgatos_board')!.annotations).toMatchObject({ destructiveHint: true });
  });
});
