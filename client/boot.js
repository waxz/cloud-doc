// Runs before the app's code has arrived: a small blocking script at the top of <head> (see bootScript in
// vite.config.ts, which fills in the reader's file names and links it from index.html).
// - Marks the theme, so the first paint already has the right colours.
// - Starts the requests the first screen makes, so they travel alongside the app's code instead of after it has run.
//   The app takes each answer once, while it is fresh (takeBoot in api.ts); an answer nobody takes is ignored.
// - Fetches the code of the screen that comes first, which the app would otherwise only ask for once it runs: on a
//   page's address the reader's, signed out the sign-in screen's.
// - Run a second time after the page the Worker drew, fits that to this browser's settings (see below).
// Plain ES5: it must run on every browser that opens the app.
(function () {
  // Run again right after the page the Worker drew (worker/first-view.ts): fit it to this browser's settings, which the
  // server can't know, before it is painted. The same reading of them as the app's (readingSettings.ts, Shell.tsx).
  var view = document.getElementById('first-view');
  if (view) {
    try {
      var colors = document.documentElement.getAttribute('data-mantine-color-scheme') || 'light';
      var editor = view.querySelector('.bn-container');
      editor.setAttribute('data-color-scheme', colors);
      editor.setAttribute('data-mantine-color-scheme', colors);
      var phone = matchMedia('(max-width: 48em)').matches;
      var size = phone ? 16 : 19;
      var line = phone ? 1.65 : 1.8;
      var font = 'auto';
      try {
        var saved = JSON.parse(localStorage.getItem('cloud-doc-reading-settings') || 'null');
        if (saved && saved.fontSize % 1 === 0 && saved.fontSize >= 16 && saved.fontSize <= 24 && isFinite(saved.lineHeight) && saved.lineHeight >= 1.5 && saved.lineHeight <= 2.2) {
          size = saved.fontSize;
          line = saved.lineHeight;
          if (saved.fontFamily === 'serif' || saved.fontFamily === 'sans') font = saved.fontFamily;
        }
      } catch (e) {
        /* the defaults */
      }
      var page = view.querySelector('.page');
      page.style.setProperty('--article-font-size', size + 'px');
      page.style.setProperty('--article-line-height', String(line));
      if (font !== 'auto') page.className += ' is-font-' + font;
      var reader = view.querySelector('.page-reader');
      if (localStorage.getItem('cloud-doc-wide') === '1') reader.className += ' is-wide';
      if (localStorage.getItem('cloud-doc-hide-annotations') === '1') reader.className += ' hide-annotations';
      var width = Number(localStorage.getItem('cloud-doc-nav-width'));
      view.style.setProperty('--first-view-nav', (isFinite(width) && width > 0 ? Math.min(480, Math.max(220, width)) : 288) + 'px');
      if (localStorage.getItem('cloud-doc-nav-hidden') === '1') {
        view.className += ' is-nav-hidden';
        document.body.classList.add('nav-hidden');
      }
    } catch (e) {
      /* shown as drawn */
    }
    return;
  }
  var root = document.documentElement;
  // On a page's address the stylesheets come as preloads (`data-late`: see pageShell in vite.config.ts), so they don't
  // hold up the first paint, which has the styles it needs inline: each is applied as soon as it arrives.
  document.addEventListener(
    'load',
    function (e) {
      var link = e.target;
      if (link && link.tagName === 'LINK' && link.rel === 'preload' && link.hasAttribute('data-late')) link.rel = 'stylesheet';
    },
    true
  );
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
  var preload = function (files) {
    for (var i = 0; i < files.length; i++) {
      var link = document.createElement('link');
      // a stylesheet added from here doesn't hold up the page's first paint; the app's import() then finds it in place
      link.rel = /\.css$/.test(files[i]) ? 'stylesheet' : 'modulepreload';
      link.crossOrigin = '';
      link.href = files[i];
      document.head.appendChild(link);
    }
  };
  get('/api/me');
  // Signed out: what the sign-in screen asks for, and its code, while the app's own code is still on its way.
  // (Not on a share link: its page says what to do.)
  boot.got['/api/me'].then(function (res) {
    if (res.status !== 401) return;
    get('/api/auth/status');
    if (!/^\/s\//.test(location.pathname)) preload(__AUTH_CHUNKS__);
  }, function () {});

  var page = /^\/w\/[^\/]+\/p\/([^\/]+)\/?$/.exec(location.pathname);
  if (!page) return;
  var id = page[1];
  get('/api/pages/' + id);
  preload(__READER_CHUNKS__);
  // The page's content, unless this browser keeps a copy (the reader then shows that: see previewData.ts).
  // Same database, version and store as cache.ts.
  var fetchSnapshot = function () {
    get('/api/pages/' + id + '/snapshot');
  };
  // cache.ts lists the pages it keeps: one not listed is fetched now, without waiting for IndexedDB to answer.
  var listed = false;
  try {
    var ids = JSON.parse(localStorage.getItem('cloud-doc-cached-ids') || '[]');
    for (var i = 0; i < ids.length; i++) if (ids[i] === id) listed = true;
  } catch (e) {
    /* asked below */
  }
  if (!listed) return fetchSnapshot();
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
