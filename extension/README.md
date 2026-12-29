# Cloud Doc Notes & Clipper — Chrome Extension

A Manifest V3 Chrome extension that connects to any Cloud Doc server, lets you open and annotate both PDFs and clipped HTML pages, clean HTML elements, save bookmarks and web clips, edit full Cloud Doc notes in a floating pop-up BlockNote editor, and keep everything synced bi-directionally with your Cloud Doc pages.

## Load in Chrome

1. Run `npm run build:extension` from the repository root (populates `extension/vendor/` including PDF.js WASM/CMap/font/ICC assets and the bundled Note Editor, plus `extension/icons/`).
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `extension/` folder.
5. *(Optional)* If you want to open local `file:///.../*.pdf` URLs directly from browser tabs, open **Details** on the extension and enable **Allow access to file URLs** (you can always open local PDFs via **Open File** or drag-and-drop without this).

## Features

- **Server Login**: Sign in to any Cloud Doc instance (`http://localhost:8787` or `https://your-instance.workers.dev`) using `POST /api/auth/token` bearer session tokens with on-demand host permissions.
- **Full-Featured PDF Viewer**:
  - Open from the active tab, context menu (**Open PDF / HTML in Cloud Doc Viewer**, **Save page/link as bookmark**, **Scrape & save HTML to Cloud Doc**), drag-and-drop / **Open File**, pasted URLs, or Cloud Doc **Clips** / **Notes Manager**.
  - Bundled PDF.js WASM decoders (`openjpeg`, `jbig2`, `qcms`), CMaps, standard fonts, and ICC profiles for complete image and font rendering.
  - Clickable internal Table of Contents / cross-reference links and external hyperlinks rendered in `.pdf-link-layer`.
  - **Outline** tab with collapsible chapter hierarchy (`h1`–`h6` headings for HTML, embedded outlines for PDFs) and search filter.
- **Overview Navigation Bar & Workspace Dashboard**:
  - Switch seamlessly between **Overview** (`Continue PDF & HTML Notes` + `Recent Bookmarks & Scraped HTML`), **PDF / HTML Viewer**, **Bookmarks & HTML**, **Notes Manager**, and the **Note Editor**.
- **Web Clipper, Bookmarks & Per-Feature Storage Settings**:
  - Save current pages or links as bookmarks with optional notes and `#keyword` tags, or scrape self-contained static HTML snapshots straight into configured workspace/project targets.
  - Saving an address that is already bookmarked in the workspace adds no second copy, also when it differs only in `http`/`https`, a trailing slash, tracking parameters or a page anchor. New keywords are added to the saved bookmark; if your note differs from the saved one, the popup asks which to keep (the context menu keeps the saved one).
  - Configure independent default Workspace / Project settings in the browser for **PDF Notes**, **Bookmarks**, and **Scraped HTML**, and search/filter saved clips by text or clickable `#keywords`.
- **HTML Viewer, Element Inspector & Highlight/Note Sync**:
  - Render scraped/local HTML safely in a script-free sandboxed viewer (`allow-same-origin` with `script-src 'none'` CSP), select text to highlight in 7 colours × 4 shapes or take synced notes, and click `<mark>` highlights to open thread popovers.
  - Toggle **Inspect HTML** to hover/pick elements, walk ancestor breadcrumbs, **Remove** or **Keep only**, **Undo / Reset**, and **Save HTML** (`PUT /api/files/:f`) back to Cloud Doc.
- **Bi-Directional Sync & Local Cache**:
  - Syncs comments, page updates, workspace tree changes, HTML edits, and server-side deletions automatically (on Sync, window focus, tab visibility, and periodic polling) while pruning stale local session entries for deleted server files or pages.
  - Preserves page, scroll offset, and zoom level per PDF across reloads, matched by SHA-256 content fingerprint, Cloud Doc file UUID, or canonical URL, and caches local PDFs in IndexedDB (`cloudDocPdfCache` with `unlimitedStorage`).
- **Explicit Page Binding & Pop-up Note Editor**:
  - Prompts to **Create & Bind**, **Bind to Selected Page**, or **Keep Unbound** for new documents instead of overwriting a prior binding.
  - Edit the bound Cloud Doc page body directly in a draggable, resizable floating **Pop-up Note Editor** (complete BlockNote editor) with one-click **Cite in Note** from highlight threads.
- **Upload Detection & PDF-Notes Manager**:
  - **Check Upload**, **Attach Existing**, or **Upload PDF** to link local/external PDFs to Cloud Doc pages (`POST /api/pages/:id/blocks/pdf`).
  - Browse, search, resume, remove from recent, or delete PDF-note records across local sessions, remote PDF notes (`GET /api/workspaces/:id/pdf-notes`), and workspace files.
