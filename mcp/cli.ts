import { DEFAULT_HTTP_PORT, serveHttp } from './http';
import { Watcher } from './notify';
import { createContext, serve } from './server';

// `--http [port] [--host <address>]` serves Streamable HTTP; otherwise stdio.
const args = process.argv.slice(2);
const at = args.indexOf('--http');
if (at >= 0) {
  const host = args.includes('--host') ? args[args.indexOf('--host') + 1] : undefined;
  serveHttp({ port: Number(args[at + 1]) || DEFAULT_HTTP_PORT, ...(host ? { host } : {}) });
} else {
  const ctx = createContext();
  const watcher = new Watcher(ctx, serve(ctx).notify);
  ctx.watch = (instance, sessionId) => watcher.watch(instance, sessionId);
}
