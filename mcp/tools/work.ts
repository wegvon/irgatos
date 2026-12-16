/**
 * Tools around a chat's work: what it changed (read from git on this Mac),
 * projects to work in, deploys a remote agent asks for, and files to attach.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { isJsonObject, type JsonObject, type WebSessionWire } from '../../src/contracts';
import type { IrgatosClient } from '../server';
import {
  DESTRUCTIVE_ANNOTATIONS,
  instanceArg,
  instanceProp,
  READ_ONLY_ANNOTATIONS,
  str,
  type Tool,
  WRITE_ANNOTATIONS,
} from './shared';

/** Base64 characters per upload call; the app takes up to 400,000. */
const UPLOAD_CHUNK = 300_000;
const MAX_FILES = 20;
const PATCH_LIMIT = 20_000;
const PATCH_MAX = 100_000;

export const filesProp = {
  files: {
    type: 'array',
    maxItems: MAX_FILES,
    description:
      'Files to attach (up to 20, 20 MB each): a "path" on the machine running this server, or a ' +
      '"name" with base64 "data".',
    items: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        name: { type: 'string' },
        data: { type: 'string', description: 'Base64 file content.' },
      },
      additionalProperties: false,
    },
  },
};

/** Uploads the files a tool call names; their ids go in the message's `files`. */
export async function uploadFiles(
  client: IrgatosClient,
  files: unknown,
  read: (path: string) => Promise<Buffer> = readFile,
): Promise<string[]> {
  if (files === undefined) return [];
  if (!Array.isArray(files)) throw new Error('"files" must be a list.');
  if (files.length > MAX_FILES) throw new Error(`Attach up to ${MAX_FILES} files at a time.`);
  const ids: string[] = [];
  for (const file of files) {
    const item: JsonObject = isJsonObject(file) ? file : {};
    let name = typeof item.name === 'string' ? item.name.trim() : '';
    let data: string;
    if (typeof item.path === 'string' && item.path) {
      data = (await read(item.path)).toString('base64');
      name ||= basename(item.path);
    } else if (typeof item.data === 'string' && name) {
      data = item.data.replace(/\s+/g, '');
    } else {
      throw new Error('Each file needs a "path", or a "name" and base64 "data".');
    }
    let uploadId = '';
    for (let at = 0; at === 0 || at < data.length; at += UPLOAD_CHUNK) {
      const last = at + UPLOAD_CHUNK >= data.length;
      const reply = await client.write<{ uploadId: string }>('upload', {
        ...(uploadId ? { uploadId } : { name }),
        chunk: data.slice(at, at + UPLOAD_CHUNK),
        ...(last ? { last: true } : {}),
      });
      uploadId = reply.uploadId;
    }
    ids.push(uploadId);
  }
  return ids;
}

// --------------------------------------------------------------- changes --

export type Git = (dir: string, args: string[]) => Promise<string>;

const runGit: Git = (dir, args) =>
  new Promise((resolve, reject) =>
    execFile(
      'git',
      ['-C', dir, ...args],
      { maxBuffer: 64 * 1024 * 1024, timeout: 20_000 },
      (error, stdout, stderr) =>
        error ? reject(new Error(String(stderr || error.message).trim())) : resolve(stdout),
    ),
  );

const isLoopback = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(url);
const lines = (text: string) => text.split('\n').filter((line) => line.trim());

export function changesTool(git: Git = runGit): Tool {
  return {
    name: 'irgatos_changes',
    description:
      'What a chat changed in code, read from git in the folder it works in (its worktree): branch, ' +
      'commits since it left the project checkout, uncommitted files, a diffstat and the patch ' +
      '(clipped; narrow it with "path"). Use it to judge delegated work before you report it. To ' +
      'keep the work, tell the chat with irgatos_send (e.g. "commit, then merge into main" or "open ' +
      'a PR"); to throw it away, irgatos_remove_worktree with force. Only for projects on the Mac ' +
      'this server runs on; for a remote host ask the chat itself.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        sessionId: { type: 'string', description: 'The chat id.' },
        path: { type: 'string', description: 'Only this file or folder (relative to the project).' },
        maxChars: { type: 'number', description: `Patch size limit, default ${PATCH_LIMIT} (max ${PATCH_MAX}).` },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const sessionId = str(args, 'sessionId');
      const ask = 'Ask the chat instead: irgatos_send "show git status, log and diff".';
      if (!isLoopback(client.instance.url))
        throw new Error(`Irgatos "${client.instance.name}" runs on another machine. ${ask}`);
      const session = await client.read<WebSessionWire>('session', { id: sessionId, limit: '1' });
      const project = String(session.cwd ?? '');
      const folder = session.workCwd || project;
      if (!folder.startsWith('/')) throw new Error(`This chat works on another machine. ${ask}`);
      const branch = (await git(folder, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      // A worktree is measured from where it left the project's own checkout.
      const base =
        folder === project
          ? 'HEAD'
          : (await git(folder, ['merge-base', 'HEAD', (await git(project, ['rev-parse', 'HEAD'])).trim()])).trim();
      const only = str(args, 'path', false) ? ['--', str(args, 'path')] : [];
      const [log, status, stat, patch] = await Promise.all([
        base === 'HEAD' ? '' : git(folder, ['log', '--oneline', '-n', '50', `${base}..HEAD`, ...only]),
        git(folder, ['status', '--porcelain=v1', ...only]),
        git(folder, ['diff', '--stat', base, ...only]),
        git(folder, ['diff', base, ...only]),
      ]);
      const limit = Math.min(PATCH_MAX, Math.max(1_000, Math.floor(Number(args.maxChars) || PATCH_LIMIT)));
      return {
        sessionId,
        folder,
        branch,
        base: base === 'HEAD' ? 'HEAD (works in the project checkout: uncommitted changes only)' : base.slice(0, 12),
        commits: lines(log),
        uncommitted: lines(status),
        stat: stat.trim(),
        patch: patch.length > limit ? `${patch.slice(0, limit)}… [${patch.length - limit} more chars]` : patch,
      };
    },
  };
}

// -------------------------------------------------------------- projects --

const projectsTool: Tool = {
  name: 'irgatos_project_manage',
  description:
    'Choose where Irgatos works. browse: folders on this Mac (or a connected machine: "machine" ' +
    'from the reply) starting at "path" or home. add: put a folder on the project list so ' +
    'irgatos_delegate can work there. remove: take a project off the list (its files stay; add ' +
    'brings it back).',
  inputSchema: {
    type: 'object',
    properties: {
      ...instanceProp,
      action: { type: 'string', enum: ['browse', 'add', 'remove'] },
      path: { type: 'string', description: 'Full folder path (add, remove; browse from here).' },
      machine: { type: 'string', description: 'A connected machine id from browse (browse, add).' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: WRITE_ANNOTATIONS,
  run: async (args, ctx) => {
    const client = ctx.client(instanceArg(args));
    const path = str(args, 'path', false);
    const machine = str(args, 'machine', false);
    const where = { ...(path ? { path } : {}), ...(machine ? { machine } : {}) };
    switch (str(args, 'action')) {
      case 'browse':
        return client.read('projectBrowse', where);
      case 'add':
        return client.write('projectAdd', { ...where, path: str(args, 'path') });
      case 'remove':
        return client.write('projectRemove', { path: str(args, 'path') });
      default:
        throw new Error('Use action browse, add or remove.');
    }
  },
};

// ---------------------------------------------------------------- deploy --

const deployTool: Tool = {
  name: 'irgatos_deploy',
  description:
    'Answer a deploy a chat on a remote host asked this Mac to run (waitingOn kind "deploy"). ' +
    'deploy runs it (progress and result show in the chat; follow with irgatos_wait); deny ' +
    'refuses. Only deploy when the user asked for it.',
  inputSchema: {
    type: 'object',
    properties: {
      ...instanceProp,
      sessionId: { type: 'string', description: 'The chat id.' },
      requestId: { type: 'string', description: 'The deploy requestId from waitingOn.' },
      decision: { type: 'string', enum: ['deploy', 'deny'] },
    },
    required: ['sessionId', 'requestId', 'decision'],
    additionalProperties: false,
  },
  annotations: DESTRUCTIVE_ANNOTATIONS,
  run: async (args, ctx) =>
    ctx.client(instanceArg(args)).write('deploy', {
      sessionId: str(args, 'sessionId'),
      requestId: str(args, 'requestId'),
      decision: str(args, 'decision'),
    }),
};

export const WORK_TOOLS: Tool[] = [changesTool(), projectsTool, deployTool];
