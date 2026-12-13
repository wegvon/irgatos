/**
 * What every MCP tool module shares. It imports nothing at run time from
 * server.ts, so server.ts and the tool modules load in any order.
 */
import type { JsonObject, WebIrgatWire } from '../../src/contracts';
import type { Context } from '../server';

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

export function str(args: JsonObject, key: string, required = true): string {
  const value = args[key];
  if (typeof value === 'string' && value.trim()) return value;
  if (required) throw new Error(`"${key}" is required.`);
  return '';
}

export function instanceArg(args: JsonObject): string | undefined {
  return typeof args.instance === 'string' && args.instance ? args.instance : undefined;
}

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

/** Irgats matching an id, else an exact name, else a name part; case ignored. */
export function matchIrgats(irgats: WebIrgatWire[], asked: string): WebIrgatWire[] {
  const byId = irgats.filter((irgat) => irgat.id === asked);
  if (byId.length) return byId;
  const want = asked.trim().toLowerCase();
  const name = (irgat: WebIrgatWire) => (irgat.name ?? '').toLowerCase();
  const exact = irgats.filter((irgat) => name(irgat) === want);
  return exact.length ? exact : irgats.filter((irgat) => name(irgat).includes(want));
}
