/**
 * Operations tools: Mail, Inbox, Automations, Goals, system health and Irgat
 * group chats. Each tool takes an `action` and wraps the app's own web-access
 * calls, so it sees and does what the phone page does.
 */
import type { JsonObject, WebIrgatsWire, WebReadAction } from '../../src/contracts';
import type { Context } from '../server';
import {
  instanceArg,
  instanceProp,
  matchIrgats,
  DESTRUCTIVE_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
  str,
  type Tool,
  WRITE_ANNOTATIONS,
} from './shared';

const BODY_LIMIT = 4_000;

type Handler = (args: JsonObject, ctx: Context) => Promise<unknown>;

/** Runs the handler `args.action` names, or says which actions exist. */
function dispatch(handlers: Record<string, Handler>): Tool['run'] {
  return async (args, ctx) => {
    const action = str(args, 'action');
    const handler = handlers[action];
    if (!handler)
      throw new Error(`Unknown action "${action}". Use one of: ${Object.keys(handlers).join(', ')}.`);
    return handler(args, ctx);
  };
}

function schema(actions: string[], properties: JsonObject, required: string[] = []): JsonObject {
  return {
    type: 'object',
    properties: { ...instanceProp, action: { type: 'string', enum: actions }, ...properties },
    required: ['action', ...required],
    additionalProperties: false,
  };
}

const client = (args: JsonObject, ctx: Context) => ctx.client(instanceArg(args));

/** A GET with only the string params the agent gave. */
function read(args: JsonObject, ctx: Context, action: WebReadAction, keys: string[] = []) {
  const params: Record<string, string> = {};
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value) params[key] = value;
    else if (typeof value === 'number') params[key] = String(value);
  }
  if (args.fresh === true) params.fresh = '1';
  return client(args, ctx).read(action, params);
}

const fresh = {
  fresh: { type: 'boolean', description: 'Skip the app\'s short cache and check again now.' },
};

// ------------------------------------------------------------------ mail --

type MailThread = { messages?: { body?: string; quoted?: string }[] } & JsonObject;

const mail: Tool = {
  name: 'irgatos_mail',
  description:
    'Gmail as Irgatos Mail sees it (read only, plus mark read). list: threads of a folder ' +
    '(unread, inbox, sent, drafts, all), optional search and account, page with "more". ' +
    'thread: one thread\'s messages (account + id from list). mark_read: mark a thread read.',
  inputSchema: schema(['list', 'thread', 'mark_read'], {
    folder: { type: 'string', enum: ['unread', 'inbox', 'sent', 'drafts', 'all'] },
    search: { type: 'string', description: 'Gmail search, e.g. from:stripe.com.' },
    account: { type: 'string', description: 'Account id from list; all accounts when left out.' },
    more: { type: 'string', description: 'The "more" value of the previous list page.' },
    id: { type: 'string', description: 'Thread id (thread, mark_read).' },
  }),
  annotations: WRITE_ANNOTATIONS,
  run: dispatch({
    list: (args, ctx) => read(args, ctx, 'mail', ['folder', 'search', 'account', 'more']),
    thread: async (args, ctx) => {
      const thread = await client(args, ctx).read<MailThread>('mailThread', {
        account: str(args, 'account'),
        id: str(args, 'id'),
      });
      return {
        ...thread,
        messages: (thread.messages ?? []).map(({ quoted: _quoted, ...message }) => {
          const body = message.body ?? '';
          return body.length > BODY_LIMIT
            ? { ...message, body: body.slice(0, BODY_LIMIT), truncated: true }
            : { ...message, body };
        }),
      };
    },
    mark_read: (args, ctx) =>
      client(args, ctx).write('mailMarkRead', { account: str(args, 'account'), id: str(args, 'id') }),
  }),
};

// ----------------------------------------------------------------- inbox --

const inbox: Tool = {
  name: 'irgatos_inbox',
  description:
    'The Irgatos Inbox: what waits on the user across mail, chats and services. list: the ' +
    'items. read: one item by its key. start_chat: start a new chat working on an item, with ' +
    'optional extra instructions in "text"; returns its sessionId.',
  inputSchema: schema(['list', 'read', 'start_chat'], {
    ...fresh,
    key: { type: 'string', description: 'Item key from list (read, start_chat).' },
    text: { type: 'string', description: 'Extra instructions for start_chat.' },
  }),
  annotations: WRITE_ANNOTATIONS,
  run: dispatch({
    list: (args, ctx) => read(args, ctx, 'inbox'),
    read: (args, ctx) => client(args, ctx).read('inboxItem', { key: str(args, 'key') }),
    start_chat: (args, ctx) =>
      client(args, ctx).write('inboxStart', {
        key: str(args, 'key'),
        text: str(args, 'text', false),
      }),
  }),
};

// ----------------------------------------------------------- automations --

const automations: Tool = {
  name: 'irgatos_automations',
  description:
    'Irgatos Automations (scheduled and triggered agent runs). list: every automation. runs: ' +
    'its 20 latest runs. run: start it now. set_enabled: turn it on or off ("enabled").',
  inputSchema: schema(['list', 'runs', 'run', 'set_enabled'], {
    id: { type: 'string', description: 'Automation id from list.' },
    enabled: { type: 'boolean', description: 'For set_enabled.' },
  }),
  annotations: WRITE_ANNOTATIONS,
  run: dispatch({
    list: (args, ctx) => read(args, ctx, 'automations'),
    runs: (args, ctx) => client(args, ctx).read('automationRuns', { id: str(args, 'id') }),
    run: (args, ctx) => client(args, ctx).write('automationRun', { id: str(args, 'id') }),
    set_enabled: (args, ctx) => {
      if (typeof args.enabled !== 'boolean') throw new Error('"enabled" is required.');
      return client(args, ctx).write('automationEnabled', {
        id: str(args, 'id'),
        enabled: args.enabled,
      });
    },
  }),
};

// ----------------------------------------------------------------- goals --

const goals: Tool = {
  name: 'irgatos_goals',
  description:
    'Irgatos Goals: each request with its state, progress, blockers and result. list: all ' +
    'goals. done: mark a goal finished (done=false reopens it). resume: pick a stopped chat ' +
    'back up (sessionId from a goal\'s recovery; cause "limit" after a usage limit).',
  inputSchema: schema(['list', 'done', 'resume'], {
    goalId: { type: 'string', description: 'Goal id (done).' },
    done: { type: 'boolean', description: 'For done; defaults to true.' },
    sessionId: { type: 'string', description: 'Chat to resume (resume).' },
    cause: { type: 'string', enum: ['interrupted', 'limit'] },
  }),
  annotations: WRITE_ANNOTATIONS,
  run: dispatch({
    list: (args, ctx) => read(args, ctx, 'goals'),
    done: (args, ctx) =>
      client(args, ctx).write('goalDone', { goalId: str(args, 'goalId'), done: args.done !== false }),
    resume: (args, ctx) =>
      client(args, ctx).write('goalResume', {
        sessionId: str(args, 'sessionId'),
        cause: args.cause === 'limit' ? 'limit' : 'interrupted',
      }),
  }),
};

// ---------------------------------------------------------------- system --

const system: Tool = {
  name: 'irgatos_system',
  description:
    'Irgatos health. usage: live provider quotas and limits. services: MemoryBear, the Local ' +
    'Engine and remote machines, each with its state. models: the full model catalog per ' +
    'harness (pass a remote:// cwd for a connected machine\'s).',
  inputSchema: schema(['usage', 'services', 'models'], {
    ...fresh,
    cwd: { type: 'string', description: 'For models: a project path, remote:// for another host.' },
  }),
  annotations: READ_ONLY_ANNOTATIONS,
  run: dispatch({
    usage: (args, ctx) => read(args, ctx, 'usage'),
    services: (args, ctx) => read(args, ctx, 'services'),
    models: (args, ctx) => read(args, ctx, 'models', ['cwd']),
  }),
};

// ---------------------------------------------------------------- groups --

/** Each asked member as one Irgat id; throws with the choices rather than guess. */
async function memberIds(args: JsonObject, ctx: Context): Promise<string[]> {
  const asked = Array.isArray(args.members)
    ? args.members.filter((entry): entry is string => typeof entry === 'string' && !!entry.trim())
    : [];
  if (asked.length < 2) throw new Error('"members" needs at least two Irgat names or ids.');
  const listed = await client(args, ctx).read<WebIrgatsWire>('irgats');
  if (listed.enabled === false) throw new Error('Irgats are turned off in this Irgatos app.');
  const irgats = listed.irgats ?? [];
  return asked.map((name) => {
    const hits = matchIrgats(irgats, name);
    if (hits.length === 1) return hits[0].id;
    const names = (hits.length ? hits : irgats).map((irgat) => `${irgat.name} (${irgat.id})`);
    throw new Error(
      hits.length
        ? `"${name}" matches several Irgats: ${names.join(', ')}. Give its id.`
        : `No Irgat "${name}". Use one of: ${names.join(', ')}.`,
    );
  });
}

const groups: Tool = {
  name: 'irgatos_groups',
  description:
    'Irgat group chats: rooms where several Irgats talk with the user. list: rooms with ' +
    'members, whether a turn runs and message counts. read: a room\'s latest messages ' +
    '("limit", default 40). create: a room of two or more Irgats ("members": names or ids, ' +
    'optional "name"). send: post "text" and let the members reply, as the app does. stop: ' +
    'stop the reply in progress. Delete a room with irgatos_group_delete.',
  inputSchema: schema(['list', 'read', 'create', 'send', 'stop'], {
    id: { type: 'string', description: 'Room id from list.' },
    limit: { type: 'number', description: 'For read: how many latest messages (max 500).' },
    name: { type: 'string', description: 'For create: the room name.' },
    members: {
      type: 'array',
      items: { type: 'string' },
      description: 'For create: Irgat names or ids (see irgatos_irgats).',
    },
    text: { type: 'string', description: 'For send: the message; @Name addresses one member.' },
  }),
  annotations: WRITE_ANNOTATIONS,
  run: dispatch({
    list: (args, ctx) => read(args, ctx, 'irgatGroups'),
    read: (args, ctx) => {
      str(args, 'id');
      return read(args, ctx, 'irgatGroup', ['id', 'limit']);
    },
    create: async (args, ctx) =>
      client(args, ctx).write('irgatGroupCreate', {
        memberIds: await memberIds(args, ctx),
        ...(str(args, 'name', false) ? { name: str(args, 'name') } : {}),
      }),
    send: (args, ctx) =>
      client(args, ctx).write('irgatGroupSend', { id: str(args, 'id'), text: str(args, 'text') }),
    stop: (args, ctx) => client(args, ctx).write('irgatGroupStop', { id: str(args, 'id') }),
  }),
};

const groupDelete: Tool = {
  name: 'irgatos_group_delete',
  description:
    'Permanently delete an Irgat group chat room and its transcript, stopping it first. Its ' +
    'Irgats stay. Cannot be undone; only delete rooms you made or were asked to remove.',
  inputSchema: {
    type: 'object',
    properties: { ...instanceProp, id: { type: 'string', description: 'Room id from irgatos_groups.' } },
    required: ['id'],
    additionalProperties: false,
  },
  annotations: DESTRUCTIVE_ANNOTATIONS,
  run: (args, ctx) => client(args, ctx).write('irgatGroupDelete', { id: str(args, 'id') }),
};

export const OPERATIONS_TOOLS: Tool[] = [
  mail,
  inbox,
  automations,
  goals,
  system,
  groups,
  groupDelete,
];
