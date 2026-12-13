import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  root: resolve(import.meta.dirname),
  base: './',
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, 'extension/vendor/editor'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 2500,
    target: ['es2022', 'chrome120'],
    rollupOptions: {
      input: resolve(import.meta.dirname, 'extension-src/note-editor.tsx'),
      output: {
        format: 'es',
        entryFileNames: 'note-editor.mjs',
        chunkFileNames: 'chunks/[name]-[hash].mjs',
        assetFileNames: (assetInfo) => {
          if (assetInfo.names?.some((n) => n.endsWith('.css'))) return 'note-editor.css';
          return 'assets/[name]-[hash][extname]';
        },
      },
    },
  },
});
