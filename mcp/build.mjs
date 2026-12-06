import { build } from 'esbuild';

await build({
  entryPoints: ['mcp/cli.ts'],
  outfile: 'build/mcp/irgatos-mcp.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  banner: { js: '#!/usr/bin/env node' },
});
