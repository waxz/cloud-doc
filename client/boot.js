// Runs before the app's code has arrived: a small blocking script at the top of <head> (see bootScript in
// vite.config.ts, which fills in the reader's file names and links it from index.html).
// - Marks the theme, so the first paint already has the right colours.
// - Starts the requests the first screen makes, so they travel alongside the app's code instead of after it has run.
//   The app takes each answer once, while it is fresh (takeBoot in api.ts); an answer nobody takes is ignored.
// - On a page's address, fetches the reader's code too, which the app would otherwise only ask for once it runs.
// Plain ES5: it must run on every browser that opens the app.
(function () {
  var root = document.documentElement;
  try {
    var theme = localStorage.getItem('cloud-doc-theme') || localStorage.getItem('mantine-color-scheme-value') || 'auto';
    if (theme === 'paper' || theme === 'newsletter' || theme === 'hacker') root.setAttribute('data-theme', theme);
    var scheme = { light: 'light', paper: 'light', newsletter: 'light', dark: 'dark', hacker: 'dark' }[theme];
    root.setAttribute('data-mantine-color-scheme', scheme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  } catch (e) {
    /* the app sets it once it runs */
  }
  if (!window.fetch || !window.Promise) return;
  var boot = { at: Date.now(), got: {} };
  window.__cloudDocBoot = boot;
  var get = function (path) {
    var request = fetch(path, { credentials: 'same-origin' });
    request['catch'](function () {});
    boot.got[path] = request;
  };
  get('/api/me');

  var page = /^\/w\/[^\/]+\/p\/([^\/]+)\/?$/.exec(location.pathname);
  if (!page) return;
  var id = page[1];
  get('/api/pages/' + id);
  var chunks = __READER_CHUNKS__;
  for (var i = 0; i < chunks.length; i++) {
    var link = document.createElement('link');
    link.rel = 'modulepreload';
    link.crossOrigin = '';
    link.href = chunks[i];
    document.head.appendChild(link);
  }
  // The page's content, unless this browser keeps a copy (the reader then shows that: see previewData.ts).
  // Same database, version and store as cache.ts.
  var fetchSnapshot = function () {
    get('/api/pages/' + id + '/snapshot');
  };
  try {
    var open = indexedDB.open('cloud-doc-cache', 1);
    open.onupgradeneeded = function () {
      if (!open.result.objectStoreNames.contains('pages')) open.result.createObjectStore('pages', { keyPath: 'id' });
    };
    open.onerror = fetchSnapshot;
    open.onsuccess = function () {
      var db = open.result;
      try {
        var read = db.transaction('pages', 'readonly').objectStore('pages').get(id);
        read.onsuccess = function () {
          var cached = read.result;
          if (!(cached && cached.snapshot && cached.snapshot.byteLength)) fetchSnapshot();
          db.close();
        };
        read.onerror = function () {
          fetchSnapshot();
          db.close();
        };
      } catch (e) {
        fetchSnapshot();
        db.close();
      }
    };
  } catch (e) {
    fetchSnapshot();
  }
})();
