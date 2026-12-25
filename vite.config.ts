import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin, type Rollup } from 'vite';

type OutputChunk = Rollup.OutputChunk;

/**
 * Adds client/boot.js to the built index.html, as the first script in <head>: it starts the first screen's requests
 * and, on a page's address, fetches the reader's code (PageReader and what it imports that the app's entry doesn't),
 * whose file names this fills in. Built only: `vite` in development runs without it.
 */
function bootScript(): Plugin {
  return {
    name: 'cloud-doc-boot',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((c): c is OutputChunk => c.type === 'chunk');
      const entry = chunks.find((c) => c.isEntry && c.facadeModuleId?.endsWith('index.html'));
      const reader = chunks.find((c) => c.facadeModuleId?.endsWith('/client/src/PageReader.tsx'));
      const html = bundle['index.html'];
      if (!entry || !reader || html?.type !== 'asset') this.error('boot script: entry, PageReader chunk or index.html not found');
      const closure = (start: string) => {
        const seen = new Set<string>();
        const visit = (f: string) => {
          if (seen.has(f)) return;
          seen.add(f);
          for (const i of (bundle[f] as OutputChunk | undefined)?.imports ?? []) visit(i);
        };
        visit(start);
        return seen;
      };
      const loaded = closure(entry!.fileName);
      const wanted = [...closure(reader!.fileName)].filter((f) => !loaded.has(f)).map((f) => `/${f}`);
      const source = readFileSync(new URL('./client/boot.js', import.meta.url), 'utf8').replace('__READER_CHUNKS__', JSON.stringify(wanted));
      const file = this.getFileName(this.emitFile({ type: 'asset', name: 'boot.js', source }));
      const page = String(html!.source);
      if (!page.includes('<title>')) this.error('boot script: no <title> in index.html');
      html!.source = page.replace('<title>', `<script src="/${file}"></script>\n    <title>`);
    },
  };
}

export default defineConfig({
  root: 'client',
  plugins: [react(), bootScript()],
  worker: { format: 'es' },
  // BlockNote is ~400 kB gzipped; translations load separately on demand.
  // `target`: syntax is written down to what Safari 15 can read (iPhones that stopped at iOS 15 or 16 still open the app).
  // One syntax error in a file makes the browser reject the whole file, which is how a page can fail to render on an older iPhone.
  build: { outDir: '../dist/client', emptyOutDir: true, chunkSizeWarningLimit: 1500, target: ['es2020', 'safari15'] },
});
