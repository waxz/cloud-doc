// On a page's address the app's page paints with the styles it needs inline and fetches the stylesheets as preloads
// (`data-late`: see pageShell in vite.config.ts), which boot.js applies as each arrives. The app waits for all of them
// before it draws anything, so it never shows unstyled. Elsewhere there are none, and nothing waits.
// Once they have all arrived, a cookie names them: this browser now keeps them, and the Worker sends it index.html as it
// is the next time, without the inline copy (see pageAddress in worker/first-view.ts).
const STYLES_COOKIE = 'cloud-doc-css';

export function lateStyles(): Promise<unknown> {
  const links = [...document.querySelectorAll<HTMLLinkElement>('link[data-late]')];
  const version = document.getElementById('critical-css')?.dataset.version;
  const loaded = Promise.all(
    links.map(
      (link) =>
        new Promise<void>((done) => {
          if (link.rel === 'stylesheet' && link.sheet) return done();
          link.addEventListener('load', () => done(), { once: true });
          // a stylesheet that can't be had is no reason not to start
          link.addEventListener('error', () => done(), { once: true });
          // the browser takes it from the preload, arrived or on its way
          if (link.rel !== 'stylesheet') link.rel = 'stylesheet';
        })
    )
  );
  return loaded.then(() => {
    if (version && /^\w+$/.test(version) && links.every((l) => l.sheet)) {
      document.cookie = `${STYLES_COOKIE}=${version}; path=/; max-age=2592000; samesite=lax${location.protocol === 'https:' ? '; secure' : ''}`;
    }
  });
}
