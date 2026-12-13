# Cloud Doc PDF Notes — Chrome Extension

A Manifest V3 Chrome extension that connects to any Cloud Doc server, lets you open PDFs in the browser (web URLs, local PDF files, or PDFs stored in Cloud Doc), navigate outlines and table-of-contents links, highlight passages in 7 colors and 4 shapes, edit full Cloud Doc notes in a floating pop-up BlockNote editor, and sync everything with your Cloud Doc pages.

## Load in Chrome

1. Run `npm run build:extension` from the repository root (populates `extension/vendor/` including PDF.js WASM/CMap/font/ICC assets and the bundled Note Editor, plus `extension/icons/`).
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `extension/` folder.
5. *(Optional)* If you want to open local `file:///.../*.pdf` URLs directly from browser tabs, open **Details** on the extension and enable **Allow access to file URLs** (you can always open local PDFs via **Open File** or drag-and-drop without this).

## Features

- **Server Login**: Sign in to any Cloud Doc instance (`http://localhost:8787` or `https://your-instance.workers.dev`) using `POST /api/auth/token` bearer session tokens with on-demand host permissions.
- **Full-Featured PDF Viewer**:
  - Open from the active PDF tab, context menu (**Open PDF in Cloud Doc Annotator**), drag-and-drop / **Open File**, pasted URLs, or Cloud Doc workspace files.
  - Bundled PDF.js WASM decoders (`openjpeg`, `jbig2`, `qcms`), CMaps, standard fonts, and ICC profiles for complete image and font rendering.
  - Clickable internal Table of Contents / cross-reference links and external hyperlinks rendered in `.pdf-link-layer`.
  - **Outline** tab with collapsible chapter hierarchy, search filter, and lazy page-number resolution.
- **Highlight & Comment Sync**:
  - Select text anywhere on a PDF to highlight in 7 colors × 4 shapes (`Highlight`, `Underline`, `Strikethrough`, `Box`) or write a synced comment.
  - Click any highlight in the PDF to open its floating detail card, or click any comment in the **Highlights** tab to jump straight to its exact highlight position.
  - Full nested replies, editing, restyling, resolving/reopening, and deletion synced with Cloud Doc.
- **Reading Progress, Local Cache & Fingerprinting**:
  - Preserves page, scroll offset, and zoom level per PDF across reloads, matched by SHA-256 content fingerprint, Cloud Doc file UUID, or canonical URL.
  - Caches local PDFs as Blobs in IndexedDB (`cloudDocPdfCache` with `unlimitedStorage`) so reopened local PDFs resume directly without re-picking, and automatically resolves already-uploaded Cloud Doc copies.
- **Explicit Page Binding & Pop-up Note Editor**:
  - Opening a new PDF without an existing server binding prompts for confirmation (**Create & Bind**, **Bind to Selected Page**, or **Keep Unbound**) instead of overwriting a prior page.
  - Edit the bound Cloud Doc page body directly in a draggable, resizable floating **Pop-up Note Editor** (complete BlockNote editor) with one-click **Cite in Note** from PDF highlight threads.
- **Upload Detection & PDF-Notes Manager**:
  - **Check Upload**, **Attach Existing**, or **Upload PDF** to link local/external PDFs to Cloud Doc pages (`POST /api/pages/:id/blocks/pdf`).
  - Browse, search, resume, remove from recent, or delete PDF-note records across local sessions, remote PDF notes (`GET /api/workspaces/:id/pdf-notes`), and workspace files.
