import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { defineConfig, type Plugin, type Rollup } from 'vite';
import { criticalCss } from './scripts/critical-css.js';

type OutputChunk = Rollup.OutputChunk;

/**
 * Adds client/boot.js to the built index.html, as the first script in <head>: it starts the first screen's requests
 * and fetches the code of the screen that comes first (on a page's address, the reader; signed out, the sign-in screen),
 * whose file names this fills in: the module's chunk and what it imports that the app's entry doesn't.
 * Built only: `vite` in development runs without it.
 */
function bootScript(): Plugin {
  return {
    name: 'cloud-doc-boot',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((c): c is OutputChunk => c.type === 'chunk');
      const entry = chunks.find((c) => c.isEntry && c.facadeModuleId?.endsWith('index.html'));
      const html = bundle['index.html'];
      if (!entry || html?.type !== 'asset') this.error('boot script: entry or index.html not found');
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
      const codeOf = (module: string) => {
        const chunk = chunks.find((c) => c.facadeModuleId?.endsWith(`/client/src/${module}`));
        if (!chunk) this.error(`boot script: no chunk for ${module}`);
        const files = [...closure(chunk!.fileName)].filter((f) => !loaded.has(f));
        // and their stylesheets, which the app's import() waits for before it shows the screen
        const css = files.flatMap((f) => [...((bundle[f] as OutputChunk & { viteMetadata?: { importedCss: Set<string> } }).viteMetadata?.importedCss ?? [])]);
        return JSON.stringify([...files, ...new Set(css)].map((f) => `/${f}`));
      };
      let source = readFileSync(new URL('./client/boot.js', import.meta.url), 'utf8');
      for (const [placeholder, module] of [['__READER_CHUNKS__', 'PageReader.tsx'], ['__AUTH_CHUNKS__', 'AuthScreen.tsx']]) {
        if (!source.includes(placeholder)) this.error(`boot script: ${placeholder} not in boot.js`);
        source = source.split(placeholder).join(codeOf(module!));
      }
      const file = this.getFileName(this.emitFile({ type: 'asset', name: 'boot.js', source }));
      const page = String(html!.source);
      if (!page.includes('<title>')) this.error('boot script: no <title> in index.html');
      html!.source = page.replace('<title>', `<script src="/${file}"></script>\n    <title>`);
    },
  };
}

/**
 * page-shell.html: index.html for a page's address (worker/first-view.ts sends it there), which paints without waiting
 * for the stylesheets: it carries the styles the first paint needs inline (scripts/critical-css.ts) and fetches the
 * stylesheets as preloads instead (`data-late`), applied as each arrives (boot.js) and in any case before the app shows
 * anything (main.tsx). A browser that has had these stylesheets, and so keeps them, gets index.html as it is instead:
 * the stylesheets from its cache, without the inline copy.
 */
function pageShell(): Plugin {
  return {
    name: 'cloud-doc-page-shell',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const html = bundle['index.html'];
      if (html?.type !== 'asset') return this.error('page shell: no index.html');
      const page = String(html.source);
      const LINK = /<link rel="stylesheet" crossorigin href="\/([^"]+\.css)">/g;
      const sheets = [...page.matchAll(LINK)].map((m) => {
        const asset = bundle[m[1]!];
        if (asset?.type !== 'asset') this.error(`page shell: no ${m[1]}`);
        return String((asset as Rollup.OutputAsset).source);
      });
      if (!sheets.length) this.error('page shell: no stylesheets in index.html');
      const css = criticalCss(page, sheets.join('\n'));
      // names these stylesheets: a browser that has them (the cookie lateStyles.ts sets) gets index.html instead
      const version = createHash('sha256').update([...page.matchAll(LINK)].map((m) => m[1]).join(',')).digest('hex').slice(0, 12);
      let first = true;
      const source = page.replace(LINK, (_all, file: string) => {
        const link = `<link rel="preload" as="style" crossorigin href="/${file}" data-late>`;
        if (!first) return link;
        first = false;
        return `<style id="critical-css" data-version="${version}">${css.replace(/<\//g, '<\\/')}</style>\n    ${link}`;
      });
      this.emitFile({ type: 'asset', fileName: 'page-shell.html', source });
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
  plugins: [react(), bootScript(), pageShell(), mantineStylesPerComponent()],
  worker: { format: 'es' },
  // BlockNote is ~400 kB gzipped; translations load separately on demand.
  // `target`: syntax is written down to what Safari 15 can read (iPhones that stopped at iOS 15 or 16 still open the app).
  // One syntax error in a file makes the browser reject the whole file, which is how a page can fail to render on an older iPhone.
  build: { outDir: '../dist/client', emptyOutDir: true, chunkSizeWarningLimit: 1500, target: ['es2020', 'safari15'] },
});
