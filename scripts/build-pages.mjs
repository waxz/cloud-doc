// Builds the Cloudflare Pages output directory (`pages/dist`):
//   - Copies the built SPA client (`dist/client`, running `vite build` if needed)
//   - Bundles `worker/pages-entry.ts` (including `.sql` migrations) into `pages/dist/_worker.js`
//   - Writes `pages/dist/_routes.json` so static assets bypass `_worker.js`
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const args = new Set(process.argv.slice(2));
const skipClient = args.has('--skip-client');
const minify = !args.has('--no-minify');
const outDir = 'pages/dist';
const clientDir = 'dist/client';

if (!skipClient || !existsSync(clientDir)) {
  const res = spawnSync('npx', ['--no-install', 'vite', 'build'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
cpSync(clientDir, outDir, { recursive: true });

await build({
  entryPoints: ['worker/pages-entry.ts'],
  outfile: `${outDir}/_worker.js`,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  conditions: ['workerd', 'worker', 'browser'],
  loader: { '.sql': 'text' },
  external: ['cloudflare:*', 'node:*'],
  define: {
    'process.env.NODE_ENV': '"production"',
    'global.process.env.NODE_ENV': '"production"',
    'globalThis.process.env.NODE_ENV': '"production"',
  },
  minify,
});

writeFileSync(
  `${outDir}/_routes.json`,
  JSON.stringify(
    {
      version: 1,
      // /w/*: a page's address opens with the page's text (worker/first-view.ts); /s/*: a share link with its
      // ready-made page (worker/share-html.ts)
      include: ['/api/*', '/parties/*', '/mcp', '/w/*', '/s/*'],
      exclude: [],
    },
    null,
    2
  ) + '\n'
);

console.log(`Built Cloudflare Pages output in ${outDir}/ (_worker.js + _routes.json + static assets).`);
