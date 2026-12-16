/**
 * Full control over Irgats for an outside orchestrator: their profile and
 * identity files, habits, task ledger, and chat lifecycle. Each tool is one
 * domain dispatched by `action`, over the same browser-access API the phone
 * page uses (`irgat`, `irgatUpdate`, `irgatHabit`, `irgatTask`, ...).
 */
import type { JsonObject } from '../../src/contracts';
import type { Context, Tool } from '../server';
import {
  DESTRUCTIVE_ANNOTATIONS,
  instanceArg,
  instanceProp,
  resolveIrgat,
  str,
  WRITE_ANNOTATIONS,
} from './shared';

const irgatArg = {
  irgat: {
    type: 'string',
    description: 'Irgat id or name from irgatos_irgats (e.g. LocalAI); case is ignored.',
  },
};

function action<T extends string>(args: JsonObject, allowed: readonly T[]): T {
  const value = args.action;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`"action" must be one of: ${allowed.join(', ')}.`);
}

/** Only the listed arguments that were given, renamed where the app calls them otherwise. */
function pick(args: JsonObject, keys: readonly string[], rename: Record<string, string> = {}): JsonObject {
  const out: JsonObject = {};
  for (const key of keys) if (args[key] !== undefined) out[rename[key] ?? key] = args[key];
  return out;
}

async function irgatId(ctx: Context, args: JsonObject): Promise<string> {
  return (await resolveIrgat(ctx.client(instanceArg(args)), str(args, 'irgat'))).id;
}

async function irgatDetail(ctx: Context, args: JsonObject): Promise<JsonObject> {
  const id = await irgatId(ctx, args);
  return ctx.client(instanceArg(args)).read<JsonObject>('irgat', { irgatId: id });
}

// ------------------------------------------------------------- profile --

const MANAGE_ACTIONS = [
  'get',
  'options',
  'create',
  'update',
  'save_soul',
  'save_state',
  'save_playbook',
  'forget_memory',
] as const;

/** irgatUpdate's own fields; `projects` is turned into one addProject each. */
const UPDATE_KEYS = [
  'name',
  'mascot',
  'color',
  'addProject',
  'removeProject',
  'showSessions',
  'groupInFolder',
  'paused',
  'harness',
  'model',
  'mode',
] as const;

async function updateIrgat(ctx: Context, args: JsonObject, id: string): Promise<boolean> {
  const client = ctx.client(instanceArg(args));
  // The app reads model only alongside harness; alone it would be ignored.
  if (args.model !== undefined && args.harness === undefined) throw new Error('"model" needs "harness".');
  const fields = pick(args, UPDATE_KEYS);
  const projects = Array.isArray(args.projects) ? args.projects.filter((p) => typeof p === 'string') : [];
  if (!Object.keys(fields).length && !projects.length) return false;
  if (Object.keys(fields).length) await client.write('irgatUpdate', { irgatId: id, ...fields });
  for (const path of projects) await client.write('irgatUpdate', { irgatId: id, addProject: path });
  return true;
}

const manageTool: Tool = {
  name: 'irgatos_irgat_manage',
  description:
    'Manage an Irgat (a named, persistent agent): get its profile, model, projects, habits, tasks, ' +
    'SOUL.md, MEMORY.md, STATE.md and PLAYBOOK.md; list the options (projects, mascots, colors, ' +
    'providers, models, permission modes); create one; update its settings; overwrite its soul, ' +
    'state or playbook file; or forget one memory line. Save actions replace the whole file: ' +
    'read it with "get" first and pass the old text as "was" to refuse a save over a newer edit.',
  inputSchema: {
    type: 'object',
    properties: {
      ...instanceProp,
      action: { type: 'string', enum: [...MANAGE_ACTIONS] },
      ...irgatArg,
      name: { type: 'string', description: 'create/update: display name (max 80).' },
      mascot: { type: 'string', description: 'create/update: a mascot name from "options".' },
      color: { type: 'string', description: 'create/update: a color from "options".' },
      projects: {
        type: 'array',
        items: { type: 'string' },
        description: 'create/update: project paths from "options" to add.',
      },
      addProject: { type: 'string', description: 'update: one project path to add.' },
      removeProject: { type: 'string', description: 'update: one project path to remove.' },
      showSessions: { type: 'boolean', description: 'update: list chats it starts in the sidebar.' },
      groupInFolder: { type: 'boolean', description: 'update: group its chats in a sidebar folder.' },
      paused: { type: 'boolean', description: 'update: pause or resume it (habits and wake-ups wait).' },
      harness: { type: 'string', description: 'create/update: provider id from "options" (needed to change model).' },
      model: { type: 'string', description: 'create/update: model id for that harness.' },
      mode: { type: 'string', description: 'create/update: permission mode id from "options".' },
      text: {
        type: 'string',
        description: 'save_soul/save_state/save_playbook: the whole new file (state and playbook max 24 KB); ' +
          'forget_memory: the memory line text exactly as "get" listed it.',
      },
      was: { type: 'string', description: 'save_*: the file text you read; refused if it changed since.' },
      index: { type: 'number', description: 'forget_memory: the memory line index from "get".' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: DESTRUCTIVE_ANNOTATIONS,
  run: async (args, ctx) => {
    const client = ctx.client(instanceArg(args));
    const act = action(args, MANAGE_ACTIONS);
    if (act === 'options') return client.read('irgatOptions');
    if (act === 'create') {
      const created = await client.write<{ irgatId: string; sessionId: string | null }>('irgatCreate', {});
      await updateIrgat(ctx, args, created.irgatId);
      if (typeof args.text === 'string')
        await client.write('irgatSoul', { irgatId: created.irgatId, soul: args.text });
      return created;
    }
    const id = await irgatId(ctx, args);
    switch (act) {
      case 'get':
        return client.read('irgat', { irgatId: id });
      case 'update':
        if (!(await updateIrgat(ctx, args, id))) throw new Error('Nothing to update: give at least one field.');
        return { updated: true };
      case 'save_soul':
        return client.write('irgatSoul', { irgatId: id, soul: str(args, 'text'), ...pick(args, ['was']) });
      case 'save_state':
      case 'save_playbook':
        return client.write('irgatSoul', {
          irgatId: id,
          file: act === 'save_state' ? 'state' : 'playbook',
          text: str(args, 'text'),
          ...pick(args, ['was']),
        });
      case 'forget_memory':
        if (typeof args.index !== 'number') throw new Error('"index" is required.');
        return client.write('irgatForget', { irgatId: id, index: args.index, text: str(args, 'text') });
    }
  },
};

// -------------------------------------------------------------- habits --

const HABIT_ACTIONS = [
  'list',
  'create',
  'run',
  'pause',
  'resume',
  'stop',
  'approve',
  'skip',
  'set_free_hand',
  'delete',
] as const;

const habitsTool: Tool = {
  name: 'irgatos_irgat_habits',
  description:
    "Manage an Irgat's habits (scheduled routines it runs on its own). list shows each with its " +
    'state and last run; create adds one; run/pause/resume/stop act on one now; approve/skip answer ' +
    'a run waiting for approval; set_free_hand lets it push, open PRs and send without asking; ' +
    'delete removes it.',
  inputSchema: {
    type: 'object',
    properties: {
      ...instanceProp,
      action: { type: 'string', enum: [...HABIT_ACTIONS] },
      ...irgatArg,
      habitId: { type: 'string', description: 'The habit id from "list" (all actions but list/create).' },
      name: { type: 'string', description: 'create: short name (max 80).' },
      instructions: {
        type: 'string',
        description: 'create: what to do and when it is worth telling the user (max 4000).',
      },
      schedule: {
        type: 'object',
        description:
          'create: {"kind":"hourly|daily|weekdays|weekly|once|event", "time":"HH:MM", "minute":0-59 ' +
          '(hourly), "dayOfWeek":0-6 (weekly, 0 = Sunday), "date":"YYYY-MM-DD" (once), ' +
          '"events":["card_added","card_done","work_finished","work_failed"] and "match":"text" (event)}.',
      },
      freeHand: { type: 'boolean', description: 'create/set_free_hand: run costly steps without asking.' },
      readOnly: { type: 'boolean', description: 'create: it may only look and report.' },
      enabled: { type: 'boolean', description: 'create: false to add it paused.' },
    },
    required: ['action', 'irgat'],
    additionalProperties: false,
  },
  annotations: DESTRUCTIVE_ANNOTATIONS,
  run: async (args, ctx) => {
    const act = action(args, HABIT_ACTIONS);
    if (act === 'list') {
      const detail = await irgatDetail(ctx, args);
      return { irgatId: detail.id, habits: detail.habits ?? [] };
    }
    const id = await irgatId(ctx, args);
    const command = act === 'set_free_hand' ? 'setFreeHand' : act;
    const fields =
      act === 'create'
        ? pick(args, ['name', 'instructions', 'schedule', 'freeHand', 'readOnly', 'enabled'])
        : { habitId: str(args, 'habitId'), ...(act === 'set_free_hand' ? pick(args, ['freeHand']) : {}) };
    return ctx.client(instanceArg(args)).write('irgatHabit', { irgatId: id, command, ...fields });
  },
};

// --------------------------------------------------------------- tasks --

const TASK_ACTIONS = ['list', 'add', 'done', 'snooze', 'cancel'] as const;

const tasksTool: Tool = {
  name: 'irgatos_irgat_tasks',
  description:
    "Manage an Irgat's follow-up task ledger (tasks.json): list its tasks, add one, mark one done, " +
    'snooze it (it wakes the Irgat again at wakeAt, default 1 hour) or cancel it.',
  inputSchema: {
    type: 'object',
    properties: {
      ...instanceProp,
      action: { type: 'string', enum: [...TASK_ACTIONS] },
      ...irgatArg,
      taskId: { type: 'string', description: 'done/snooze/cancel: the task id from "list".' },
      title: { type: 'string', description: 'add: short title (max 160).' },
      target: { type: 'string', description: 'add: what it is about (a repo, a host, a person).' },
      nextStep: { type: 'string', description: 'add: the next concrete step.' },
      priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
      wakeAt: {
        type: 'string',
        description: 'add/snooze: when to wake the Irgat, a span ("20m", "2h", "1d") or ISO time.',
      },
      note: { type: 'string', description: 'done/cancel/snooze: what came of it.' },
    },
    required: ['action', 'irgat'],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
  run: async (args, ctx) => {
    const act = action(args, TASK_ACTIONS);
    if (act === 'list') {
      const detail = await irgatDetail(ctx, args);
      return { irgatId: detail.id, tasks: detail.tasks ?? [] };
    }
    const id = await irgatId(ctx, args);
    const fields =
      act === 'add'
        ? { title: str(args, 'title'), ...pick(args, ['target', 'nextStep', 'priority', 'wakeAt']) }
        : { taskId: str(args, 'taskId'), ...pick(args, act === 'snooze' ? ['wakeAt', 'note'] : ['note']) };
    return ctx.client(instanceArg(args)).write('irgatTask', { irgatId: id, command: act, ...fields });
  },
};

// --------------------------------------------------------------- chats --

const CHAT_ACTIONS = ['history', 'search', 'rename', 'fork', 'review_mark', 'branches'] as const;

const chatTool: Tool = {
  name: 'irgatos_chat_manage',
  description:
    'Chat lifecycle across Irgatos, including closed chats: history lists past chats not open now ' +
    '(open any by its sessionId with irgatos_status/irgatos_send); search finds chats, notes and ' +
    "more by text; rename, fork (from a message's blockId or the whole chat), review_mark (mark a " +
    "turn reviewed or later); branches lists a project's local git branches. Permission changes " +
    'are in irgatos_chat_permissions.',
  inputSchema: {
    type: 'object',
    properties: {
      ...instanceProp,
      action: { type: 'string', enum: [...CHAT_ACTIONS] },
      sessionId: { type: 'string', description: 'The chat id (rename, fork, set_mode, secret_approval, review_mark).' },
      query: { type: 'string', description: 'search: the text to find (max 500).' },
      title: { type: 'string', description: 'rename: the new name (max 200).' },
      blockId: { type: 'string', description: 'fork: fork up to this message (a transcript id from irgatos_status).' },
      turnAt: { type: 'number', description: 'review_mark: the turnAt of the chat\'s review row in irgatos_overview.' },
      state: {
        type: ['string', 'null'],
        enum: ['reviewed', 'later', null],
        description: 'review_mark: reviewed, later, or null to clear.',
      },
      project: { type: 'string', description: 'branches: a project path from irgatos_projects.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
  run: async (args, ctx) => {
    const client = ctx.client(instanceArg(args));
    const act = action(args, CHAT_ACTIONS);
    switch (act) {
      case 'history':
        return client.read('history');
      case 'search':
        return client.read('search', { q: str(args, 'query') });
      case 'branches':
        return client.read('branches', { cwd: str(args, 'project') });
    }
    const sessionId = str(args, 'sessionId');
    switch (act) {
      case 'rename':
        return client.write('renameChat', { sessionId, title: str(args, 'title') });
      case 'fork':
        return client.write('forkChat', { sessionId, ...pick(args, ['blockId']) });
      case 'review_mark':
        if (typeof args.turnAt !== 'number') throw new Error('"turnAt" is required.');
        if (args.state === undefined) throw new Error('"state" is required (reviewed, later or null).');
        return client.write('reviewMark', { sessionId, turnAt: args.turnAt, state: args.state });
    }
  },
};

const PERMISSION_ACTIONS = ['set_mode', 'secret_approval'] as const;

/** Kept apart from chat_manage: these lift the user's own limits on a chat. */
const chatPermissionsTool: Tool = {
  name: 'irgatos_chat_permissions',
  description:
    "Change what a chat may do without asking the user. set_mode sets the chat's permission mode, " +
    'including full-access (no approval for any command or edit); secret_approval answers a ' +
    'pending request to use one of the user\'s secrets (once, for the whole chat, or deny; ' +
    '"always" also lists the program for the secret when the card asks for one). Both ' +
    'grant power the user normally grants themselves: only use them when the user asked you to.',
  inputSchema: {
    type: 'object',
    properties: {
      ...instanceProp,
      action: { type: 'string', enum: [...PERMISSION_ACTIONS] },
      sessionId: { type: 'string', description: 'The chat id.' },
      mode: { type: 'string', description: 'set_mode: a permission mode id (see irgatos_irgat_manage options).' },
      blockId: { type: 'string', description: 'secret_approval: the blockId waitingOn lists for it.' },
      answer: {
        type: 'string',
        enum: ['once', 'chat', 'always', 'deny'],
        description: 'secret_approval. "always" only for a card asking to give a value to a program (not a shell).',
      },
    },
    required: ['action', 'sessionId'],
    additionalProperties: false,
  },
  annotations: DESTRUCTIVE_ANNOTATIONS,
  run: async (args, ctx) => {
    const client = ctx.client(instanceArg(args));
    const act = action(args, PERMISSION_ACTIONS);
    const sessionId = str(args, 'sessionId');
    if (act === 'set_mode') return client.write('setMode', { sessionId, mode: str(args, 'mode') });
    return client.write('secretApproval', {
      sessionId,
      blockId: str(args, 'blockId'),
      answer: str(args, 'answer'),
    });
  },
};

export const IRGAT_MANAGEMENT_TOOLS: Tool[] = [
  manageTool,
  habitsTool,
  tasksTool,
  chatTool,
  chatPermissionsTool,
];
