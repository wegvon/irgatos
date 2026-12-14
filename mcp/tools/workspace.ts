/**
 * Workspace tools: the Kanban board, Notes, Ideas, Feed and Artifacts, each
 * one action-dispatched tool over the app's existing web-access endpoints
 * (`src/features/web-access/model/webAccessWorkspace.ts` and `webAccess.ts`).
 * Field names match those handlers exactly.
 */
import type { JsonObject } from '../../src/contracts';
import type { Context, IrgatosClient } from '../server';
import {
  DESTRUCTIVE_ANNOTATIONS,
  instanceArg,
  instanceProp,
  READ_ONLY_ANNOTATIONS,
  str,
  type Tool,
} from './shared';

type Handler = (args: JsonObject, client: IrgatosClient) => Promise<unknown>;

/** Runs `args.action` from `actions`; unknown actions name the valid ones. */
function dispatch(tool: string, actions: Record<string, Handler>) {
  return async (args: JsonObject, ctx: Context) => {
    const action = str(args, 'action');
    const handler = Object.hasOwn(actions, action) ? actions[action] : undefined;
    if (!handler)
      throw new Error(
        `Unknown action "${action}" for ${tool}. Use one of: ${Object.keys(actions).join(', ')}.`,
      );
    return handler(args, ctx.client(instanceArg(args)));
  };
}

/** The keys of `args` that were given, as the app's handlers check `key in input`. */
function given(args: JsonObject, keys: string[]): JsonObject {
  const out: JsonObject = {};
  for (const key of keys) if (args[key] !== undefined) out[key] = args[key];
  return out;
}

/** String query params for a GET; skips empty values. */
function query(args: JsonObject, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value) out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = String(value);
  }
  return out;
}

/** The app reads its boolean query flags as "1". */
const flag = (args: JsonObject, key: string): Record<string, string> =>
  args[key] === true ? { [key]: '1' } : {};

function stringArray(args: JsonObject, key: string): string[] {
  const value = args[key];
  if (!Array.isArray(value) || !value.length || !value.every((entry) => typeof entry === 'string'))
    throw new Error(`"${key}" must be a non-empty list of ids.`);
  return value as string[];
}

function requireOneOf(args: JsonObject, keys: string[], action: string): void {
  if (!keys.some((key) => args[key] !== undefined))
    throw new Error(`"${action}" needs at least one of: ${keys.join(', ')}.`);
}

const action = (actions: string[], description: string) => ({
  action: { type: 'string', enum: actions, description },
});
const stringList = (description: string) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});
const projectProp = {
  project: {
    type: 'string',
    description:
      'Project folder path (from the "projects" list a board/artifacts read returns). ' +
      'Defaults to the most recent project.',
  },
};
const indexProp = {
  index: { type: 'integer', minimum: 0, description: 'Position in the target column (0 = top).' },
};

/**
 * Tool objects whose schema and annotations are read on demand: `server.ts`
 * imports this module, so its constants are not set yet while this one loads.
 */
function tool(
  name: string,
  description: string,
  schema: () => { properties: JsonObject; required?: string[] },
  annotations: () => JsonObject,
  run: Tool['run'],
): Tool {
  return {
    name,
    description,
    get inputSchema() {
      const { properties, required = [] } = schema();
      return {
        type: 'object',
        properties: { ...instanceProp, ...properties },
        required: ['action', ...required],
        additionalProperties: false,
      };
    },
    get annotations() {
      return annotations();
    },
    run,
  };
}

const BOARD_ACTIONS: Record<string, Handler> = {
  list: (args, client) => client.read('board', query(args, ['project'])),
  add: (args, client) =>
    client.write('boardAdd', {
      ...given(args, ['project']),
      columnId: str(args, 'columnId'),
      text: str(args, 'text'),
    }),
  update: (args, client) => {
    const id = str(args, 'id');
    requireOneOf(args, ['title', 'notes', 'labels'], 'update');
    return client.write('boardUpdate', {
      ...given(args, ['project']),
      id,
      ...given(args, ['title', 'notes', 'labels']),
    });
  },
  move: (args, client) =>
    client.write('boardMove', {
      ...given(args, ['project']),
      id: str(args, 'id'),
      columnId: str(args, 'columnId'),
      ...given(args, ['index']),
    }),
  delete: (args, client) =>
    client.write('boardDelete', { ...given(args, ['project']), id: str(args, 'id') }),
  open_chat: (args, client) =>
    client.write('boardOpenChat', { ...given(args, ['project']), id: str(args, 'id') }),
};

const NOTES_ACTIONS: Record<string, Handler> = {
  list: (_args, client) => client.read('notes'),
  read: (args, client) => client.read('note', { id: str(args, 'id') }),
  save: (args, client) => {
    if (!str(args, 'id', false)) requireOneOf(args, ['title', 'body'], 'save');
    return client.write('noteSave', given(args, ['id', 'title', 'body', 'tags']));
  },
  delete: (args, client) => client.write('noteDelete', { id: str(args, 'id') }),
  open_chat: (args, client) =>
    client.write('noteChat', { id: str(args, 'id'), ...given(args, ['text', 'cwd']) }),
};

const IDEAS_ACTIONS: Record<string, Handler> = {
  list: (_args, client) => client.read('ideas'),
  add: (args, client) =>
    client.write('ideaAdd', { listId: str(args, 'listId'), text: str(args, 'text') }),
  update: (args, client) => {
    const id = str(args, 'id');
    requireOneOf(args, ['title', 'description', 'tasks'], 'update');
    return client.write('ideaUpdate', { id, ...given(args, ['title', 'description', 'tasks']) });
  },
  move: (args, client) =>
    client.write('ideaMove', {
      id: str(args, 'id'),
      listId: str(args, 'listId'),
      ...given(args, ['index']),
    }),
  delete: (args, client) => client.write('ideaDelete', { id: str(args, 'id') }),
};

const FEED_ACTIONS: Record<string, Handler> = {
  list: (args, client) =>
    client.read('feed', {
      ...query(args, ['view', 'interestId', 'offset']),
      ...flag(args, 'unread'),
    }),
  trending: (args, client) =>
    client.read('feedTrending', {
      ...query(args, ['since', 'language']),
      ...flag(args, 'refresh'),
    }),
  mark: (args, client) => {
    const ids = stringArray(args, 'ids');
    requireOneOf(args, ['read', 'saved', 'hidden'], 'mark');
    return client.write('feedMark', { ids, ...given(args, ['read', 'saved', 'hidden']) });
  },
  mark_all: (args, client) => client.write('feedMarkAll', given(args, ['view', 'interestId'])),
  add_interest: (args, client) =>
    client.write('feedInterest', {
      title: str(args, 'title'),
      ...given(args, ['id', 'description', 'enabled']),
    }),
  delete_interest: (args, client) => client.write('feedInterestDelete', { id: str(args, 'id') }),
  collect: (_args, client) => client.write('feedCollect', {}),
};

const ARTIFACT_ACTIONS: Record<string, Handler> = {
  list: (args, client) => client.read('artifacts', query(args, ['project'])),
  read: (args, client) =>
    client.read('artifact', { ...query(args, ['project']), id: str(args, 'id') }),
};

const FEED_VIEW = {
  type: 'string',
  enum: ['feed', 'filtered', 'saved'],
  description: 'Feed tab. Defaults to "feed".',
};

export const WORKSPACE_TOOLS: Tool[] = [
  tool(
    'irgatos_board',
    'Read and change the Kanban board of a project in Irgatos. list: columns and cards ' +
      '(also lists the projects that have a board). add: new card in columnId from text ' +
      '("#label" words become labels). update: change title/notes/labels of card id. ' +
      'move: card id to columnId (optional index). delete: remove card id. open_chat: open ' +
      'the chat linked to card id and return its sessionId.',
    () => ({
      properties: {
        ...action(Object.keys(BOARD_ACTIONS), 'What to do.'),
        ...projectProp,
        id: { type: 'string', description: 'Card id (update, move, delete, open_chat).' },
        columnId: { type: 'string', description: 'Column id (add, move).' },
        text: { type: 'string', description: 'Card text for add; "#tag" words become labels.' },
        title: { type: 'string', description: 'New card title (update).' },
        notes: { type: 'string', description: 'New card notes (update).' },
        labels: stringList('New card labels (update).'),
        ...indexProp,
      },
    }),
    () => DESTRUCTIVE_ANNOTATIONS,
    dispatch('irgatos_board', BOARD_ACTIONS),
  ),
  tool(
    'irgatos_notes',
    'Read and change the shared Notes in Irgatos. list: all notes, newest first. read: ' +
      'one note with its body. save: create a note (no id; needs title or body) or update ' +
      'note id (only the given fields change). delete: remove note id. open_chat: start a ' +
      'new chat about note id, optionally with a question (text) in a folder (cwd).',
    () => ({
      properties: {
        ...action(Object.keys(NOTES_ACTIONS), 'What to do.'),
        id: { type: 'string', description: 'Note id (read, delete, open_chat; save to update).' },
        title: { type: 'string', description: 'Note title (save).' },
        body: { type: 'string', description: 'Note body in Markdown (save).' },
        tags: stringList('Note tags (save).'),
        text: { type: 'string', description: 'Question to ask about the note (open_chat).' },
        cwd: { type: 'string', description: 'Folder for the new chat (open_chat).' },
      },
    }),
    () => DESTRUCTIVE_ANNOTATIONS,
    dispatch('irgatos_notes', NOTES_ACTIONS),
  ),
  tool(
    'irgatos_ideas',
    'Read and change the Ideas boards in Irgatos. list: every board with its lists, ' +
      'labels and idea cards. add: new idea in listId from text ("#label" words pick ' +
      'labels). update: title/description/tasks of idea id. move: idea id to listId ' +
      '(optional index). delete: remove idea id.',
    () => ({
      properties: {
        ...action(Object.keys(IDEAS_ACTIONS), 'What to do.'),
        id: { type: 'string', description: 'Idea id (update, move, delete).' },
        listId: { type: 'string', description: 'List id (add, move).' },
        text: { type: 'string', description: 'Idea text for add.' },
        title: { type: 'string', description: 'New title (update).' },
        description: { type: 'string', description: 'New description (update).' },
        tasks: {
          type: 'array',
          description: 'Full replacement task list (update).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: { type: 'string' },
              done: { type: 'boolean' },
            },
            required: ['id', 'text'],
          },
        },
        ...indexProp,
      },
    }),
    () => DESTRUCTIVE_ANNOTATIONS,
    dispatch('irgatos_ideas', IDEAS_ACTIONS),
  ),
  tool(
    'irgatos_feed',
    'Read and manage the Irgatos Feed (collected social/news posts). list: posts of a ' +
      'tab (view, interestId, unread, offset) with interests and counts. trending: GitHub ' +
      'trending repos (since, language, refresh). mark: set read/saved/hidden on ids. ' +
      'mark_all: mark a tab read. add_interest: add an interest (title) or edit one (id). ' +
      'delete_interest: remove interest id. collect: ask the chosen Irgat to collect now.',
    () => ({
      properties: {
        ...action(Object.keys(FEED_ACTIONS), 'What to do.'),
        view: FEED_VIEW,
        interestId: {
          type: 'string',
          description: 'Only posts of this interest (list, mark_all).',
        },
        unread: { type: 'boolean', description: 'Only unread posts (list).' },
        offset: {
          type: 'integer',
          minimum: 0,
          description:
            'How many posts are already loaded (list). The result grows from the newest ' +
            '(0 = first 30, 30 = first 60); it does not skip posts.',
        },
        since: {
          type: 'string',
          enum: ['daily', 'weekly', 'monthly'],
          description: 'Trending period.',
        },
        language: { type: 'string', description: 'Trending language filter, e.g. "rust".' },
        refresh: { type: 'boolean', description: 'Fetch trending again instead of the cache.' },
        ids: stringList('Post ids (mark).'),
        read: { type: 'boolean', description: 'Mark read/unread (mark).' },
        saved: { type: 'boolean', description: 'Save/unsave (mark).' },
        hidden: { type: 'boolean', description: 'Hide/unhide (mark).' },
        id: { type: 'string', description: 'Interest id (delete_interest; add_interest to edit).' },
        title: { type: 'string', description: 'Interest name (add_interest).' },
        description: { type: 'string', description: 'What the interest covers (add_interest).' },
        enabled: { type: 'boolean', description: 'Whether the interest is on (add_interest).' },
      },
    }),
    () => DESTRUCTIVE_ANNOTATIONS,
    dispatch('irgatos_feed', FEED_ACTIONS),
  ),
  tool(
    'irgatos_artifacts',
    'Read the artifacts (reports, documents, pages, images) chats produced in a project. ' +
      'list: the artifacts of a project. read: one artifact id with its text, or an image ' +
      'as a data URL.',
    () => ({
      properties: {
        ...action(Object.keys(ARTIFACT_ACTIONS), 'What to do.'),
        ...projectProp,
        id: { type: 'string', description: 'Artifact id (read).' },
      },
    }),
    () => READ_ONLY_ANNOTATIONS,
    dispatch('irgatos_artifacts', ARTIFACT_ACTIONS),
  ),
];
