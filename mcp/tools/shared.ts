/**
 * Plain values the MCP tool modules share with server.ts. They live in this
 * leaf file because tools/*.ts and server.ts import each other: a constant
 * read from server.ts while the cycle loads would still be undefined.
 */
import type { JsonObject } from '../../src/contracts';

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
