// Loads the built extension (npm run build:extension) into Chromium and opens each of its pages: the background service
// worker must start and no page may throw or log an error. Usage: node scripts/check-extension.cjs [extension dir]
const { chromium } = require('playwright');
const path = require('node:path');

(async () => {
  const dir = path.resolve(process.argv[2] ?? 'extension');
  // the full Chromium build: the headless shell doesn't load extensions
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  let failed = false;
  try {
    const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 20000 }));
    const id = new URL(worker.url()).host;
    console.log(`✓ background service worker started (${worker.url()})`);
    for (const page of ['popup.html', 'popup.html?settings=1', 'viewer.html', 'note-editor.html']) {
      const p = await ctx.newPage();
      const errors = [];
      p.on('pageerror', (e) => errors.push(e.message));
      p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      await p.goto(`chrome-extension://${id}/${page}`);
      await p.waitForLoadState('load');
      await p.waitForTimeout(1500);
      if (errors.length) {
        failed = true;
        console.log(`✗ ${page}: ${errors.join(' | ')}`);
      } else console.log(`✓ ${page} opens without errors ("${await p.title()}")`);
      await p.close();
    }
  } finally {
    await ctx.close();
  }
  if (failed) process.exit(1);
})().catch((e) => {
  console.error(`✗ ${e.message}`);
  process.exit(1);
});
