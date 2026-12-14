/**
 * What every MCP tool module shares with server.ts. It imports nothing at run
 * time from server.ts, so server.ts and the tool modules load in any order.
 */
import type { JsonObject, WebIrgatsWire, WebIrgatWire } from '../../src/contracts';
import type { Context, IrgatosClient } from '../server';

export type Tool = {
  name: string;
  description: string;
  inputSchema: JsonObject;
  annotations?: JsonObject;
  run: (args: JsonObject, ctx: Context) => Promise<unknown>;
};

export const instanceProp = {
  instance: {
    type: 'string',
    description: 'Which Irgatos app to use (see irgatos_instances). Defaults to "local".',
  },
};

export const READ_ONLY_ANNOTATIONS: JsonObject = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
};

export const WRITE_ANNOTATIONS: JsonObject = {
  readOnlyHint: false,
  destructiveHint: false,
};

export const IDEMPOTENT_WRITE_ANNOTATIONS: JsonObject = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
};

export const DESTRUCTIVE_ANNOTATIONS: JsonObject = {
  readOnlyHint: false,
  destructiveHint: true,
};

export function str(args: JsonObject, key: string, required = true): string {
  const value = args[key];
  if (typeof value === 'string' && value.trim()) return value;
  if (required) throw new Error(`"${key}" is required.`);
  return '';
}

export function instanceArg(args: JsonObject): string | undefined {
  return typeof args.instance === 'string' && args.instance ? args.instance : undefined;
}

/** Irgats matching an id, else an exact name, else a name part; case ignored. */
export function matchIrgats(irgats: WebIrgatWire[], asked: string): WebIrgatWire[] {
  const byId = irgats.filter((irgat) => irgat.id === asked);
  if (byId.length) return byId;
  const want = asked.trim().toLowerCase();
  const name = (irgat: WebIrgatWire) => (irgat.name ?? '').toLowerCase();
  const exact = irgats.filter((irgat) => name(irgat) === want);
  return exact.length ? exact : irgats.filter((irgat) => name(irgat).includes(want));
}

async function readIrgats(client: IrgatosClient): Promise<WebIrgatsWire> {
  const listed = await client.read<WebIrgatsWire>('irgats');
  if (listed.enabled === false) throw new Error('Irgats are turned off in this Irgatos app.');
  return listed;
}

/** The one Irgat an agent meant; throws with the choices rather than guess. */
export async function resolveIrgat(client: IrgatosClient, asked: string): Promise<WebIrgatWire> {
  const irgats = (await readIrgats(client)).irgats ?? [];
  const hits = matchIrgats(irgats, asked);
  if (hits.length === 1) return hits[0];
  const names = (hits.length ? hits : irgats).map((irgat) => `${irgat.name} (${irgat.id})`);
  if (hits.length) throw new Error(`"${asked}" matches several Irgats: ${names.join(', ')}. Give its id.`);
  throw new Error(
    irgats.length ? `No Irgat "${asked}". Use one of: ${names.join(', ')}.` : 'There are no Irgats yet.',
  );
}
