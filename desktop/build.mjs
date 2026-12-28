import { build } from 'esbuild';
await build({
  entryPoints: { main: 'src/main.ts', preload: 'src/preload.ts' }, outdir: 'dist', outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'], logLevel: 'warning', legalComments: 'none',
});
