import react from '@vitejs/plugin-react';
import { readdirSync, readFileSync } from 'node:fs';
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

/**
 * Mantine's styles in pieces: each Mantine component's module imports its own stylesheet, so a component's CSS travels
 * with the code that uses it (the first screen's in the first stylesheet, a dialog's when the dialog's code loads)
 * instead of all 300 kB up front. main.tsx imports `virtual:mantine-styles`, the shared base.
 * The pieces are the `@layer mantine` versions: a piece that arrives late can't override the app's own CSS, which
 * (unlayered) always wins over it. Each piece is imported after the module's other imports, so a component's CSS comes
 * after the CSS of the components it is built from, as in Mantine's own styles.css.
 * `vite` in development pre-bundles Mantine, past this transform: it gets the whole layered stylesheet instead.
 */
function mantineStylesPerComponent(): Plugin {
  const dir = new URL('./node_modules/@mantine/core/styles/', import.meta.url);
  const sheets = new Set(readdirSync(dir).filter((f) => f.endsWith('.layer.css')).map((f) => f.slice(0, -'.layer.css'.length)));
  const BASE = '\0virtual:mantine-styles';
  let build = false;
  return {
    name: 'mantine-styles-per-component',
    configResolved(config) {
      build = config.command === 'build';
    },
    resolveId: (id) => (id === 'virtual:mantine-styles' ? BASE : null),
    load(id) {
      if (id !== BASE) return null;
      return build
        ? ['baseline', 'default-css-variables', 'global'].map((s) => `import '@mantine/core/styles/${s}.layer.css';`).join('\n')
        : `import '@mantine/core/styles.layer.css';`;
    },
    transform(code, id) {
      if (!build) return null;
      const m = /[\\/]@mantine[\\/]core[\\/]esm[\\/](?:.*[\\/])?([^\\/]+)\.mjs$/.exec(id.split('?')[0]!);
      if (!m || !sheets.has(m[1]!)) return null;
      return { code: `${code}\nimport '@mantine/core/styles/${m[1]}.layer.css';\n`, map: null };
    },
  };
}

export default defineConfig({
  root: 'client',
  plugins: [react(), bootScript(), mantineStylesPerComponent()],
  worker: { format: 'es' },
  // BlockNote is ~400 kB gzipped; translations load separately on demand.
  // `target`: syntax is written down to what Safari 15 can read (iPhones that stopped at iOS 15 or 16 still open the app).
  // One syntax error in a file makes the browser reject the whole file, which is how a page can fail to render on an older iPhone.
  build: { outDir: '../dist/client', emptyOutDir: true, chunkSizeWarningLimit: 1500, target: ['es2020', 'safari15'] },
});
