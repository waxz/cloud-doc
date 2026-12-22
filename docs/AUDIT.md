# Performance and safety audit

Scope: the Worker, the page room (Durable Object), D1 usage and the browser's request behaviour, measured against Cloudflare's **free plan** (100,000 Worker requests/day, 100,000 D1 rows written/day, 100,000 Durable Object rows written/day, 10 ms CPU and 50 outgoing requests per invocation). Status says whether this release fixed it.

## Request and write cost

| # | Finding | Status |
|---|---|---|
| 1 | Every cursor move and keystroke was a message to the room, with one or more people on a page, even when nobody else could see them. | **Fixed.** The room counts writers and tells clients "live" (two or more) or "quiet". Quiet: no cursor traffic, edits batched about 1 s; readers never send cursors. |
| 2 | Each autosave (every 2–10 s while typing) rewrote the title, the FTS5 search rows and file references in D1: many rows written per save. | **Fixed.** Body changes are folded to at most once a minute (by alarm), written at once when the last person leaves; a rename still lands immediately. |
| 3 | Moving highlights sent one `PATCH` per highlight, from **every** connected browser (viewers too), and each one broadcast "comments changed", so every peer reloaded the comment list: a request storm after one edit. | **Fixed.** One batched, quiet `PATCH /api/pages/:id/anchors` (editors only, unchanged rows not written, no live notice, 5 s debounce, flushed when leaving). |
| 4 | Remote comment notices refreshed the side panel but not the page's own highlights. | **Fixed.** A notice reloads highlights, panels and open threads from one shared request; the tab that made the change skips it (`x-tab-id`). |
| 5 | The sidebar polled the page tree every 90 s per visible tab, even in a workspace of one person. | **Fixed.** 2 min with other members, 15 min alone (still refreshes when you return to the tab). |
| 6 | Usage counters are per isolate and flushed about once a minute. | Kept: already economical; figures are estimates. |
| 7 | Document state was rewritten whole (delete + insert chunks) on each change. | **Fixed.** Changes append small `doc_updates` rows and compact into `doc_chunks` after 120 rows, 256 KB, or 4 rows on leave, pruning orphaned `layouts` keys. |
| 8 | D1 `pages_fts` stored full token offset lists (`detail=full`), `sessions`/`login_failures`/old read `notifications`/expired `registration_links` were never pruned, `quote_rects` stored unrounded floats, and `Thread` allocated an unused BlockNote editor per thread. | **Fixed.** Rebuilt `pages_fts` with `detail='column'`, added periodic D1 pruning in `flushUsage`, quantized `quote_rects` to 4 decimals, batched DO cleanup on tree delete, and removed the unused `Thread` editor. |
| 9 | `graph()` scanned up to 200 × 100 KB `pages_fts.body` rows in Worker memory and missed Yjs inline links; admin/settings/files endpoints run N+1 D1 queries; `PdfReader` renders all pages up front; `Editor.tsx` walks DOM text twice per keystroke. | **Partially fixed.** `PageRoom.reindex()` now pre-extracts `graph_json` (Yjs inline links, Obsidian `[./note.md]` / `[[note]]` citations, and clean `#keywords`) in one fragment walk with no full XML serialization; N+1 queries, lazy PDF rendering, and `Editor.tsx` DOM text caching remain open (P1). |

## Safety

| # | Finding | Status |
|---|---|---|
| 1 | A viewer or share-link visitor could open many sockets or flood cursor/sync messages (each billed) with no limit. | **Fixed.** At most 50 connections per page, 16 MB per message, cursor traffic above 20/s per socket is dropped, and a socket sending over 1,500 sync messages per 10 s is closed (4429). |
| 2 | Any commenter could rewrite the position and quoted text of other people's highlights through `PATCH /api/comments/:id`. | **Fixed.** Moving highlights needs editor access. |
| 3 | `btoa(String.fromCharCode(...stateVector))` in the room overflows the call stack for a large state vector. | **Fixed.** Chunked and hashed. |
| 4 | A page's room had no cap on saved state. | **Fixed.** Saves above 40 MB are refused and logged (import too). |
| 5 | Awareness (name, colour) is accepted from any connection, so a client can show a made-up identity next to its cursor. | Open, low: cosmetic; real identity is the server-set role and name on the connection. |
| 6 | General API rate limiting was missing (only failed sign-ins). | **Fixed.** Per-minute/per-hour limits run on `/api/*`, `/parties/*`, and `/mcp` (`ratelimit.ts`), `signups` prunes expired hour entries, and `clientIp` reads `cf-connecting-ip` with `x-forwarded-for` fallback. For public sites, add Cloudflare WAF rules in front. |
| 7 | Storage URLs are user supplied and fetched by the Worker. | **Hardened.** `global_fetch_strictly_public` blocks private addresses, credentials are never echoed back, and remote storage URLs now require `https://` (`http://` allowed only for loopback/local dev). |
| 8 | Backup/import read untrusted JSON from a storage. | **Handled.** Size caps, field validation, enums re-checked by the database, every inserted row must belong to the new workspace, and backups go only to storages the owner owns (so they cannot bypass a shared allocation). |
| 9 | Unmentioned commenters could reply to or mutate private (`mentioned`) threads and inject themselves into `visible_to_json`. | **Fixed.** `addComment` and `updateComment` verify `canSeeThread` on the thread root. |
| 10 | Share-link holders could list workspace members' names/emails (`comment-members`) and editor share links could trigger snapshots, restores, and file uploads. | **Fixed.** `access.viaShare` is blocked on `listCommentMembers`, `saveVersion`, `restoreVersion`, and `uploadFile`. |
| 11 | Concurrent `/api/auth/signup` requests on an empty database could race initial admin setup. | **Fixed.** Post-insert first-user verification rolls back losing concurrent setup requests (`409`). |
| 12 | Mutating `/api/*` endpoints (notably non-JSON `uploadFile`) lacked an `Origin` check; `login_failures` allowed account/recovery lockout DoS by email; `madeDirs` cache wasn't invalidated on storage URL update; exported HTML lacked a no-script CSP & KaTeX lacked bounds; `canRead` capped `file_refs` check at `LIMIT 25`. | **Fixed.** Enforced same-site `Origin`/`Sec-Fetch-Site` on mutating `/api/*` calls, keyed `login`/`recover` failures by IP + target, added `forgetStorageDirs`, added a no-script CSP to exported HTML and `maxExpand`/`maxSize` to KaTeX, and checked all `file_refs` in `canRead`. |

## Second pass: files, sharing, moves, the extension

| # | Finding | Status |
|---|---|---|
| 1 | Read-only and playground members could overwrite an HTML file a page used. | **Fixed.** Editing follows the project rules. |
| 2 | A share link could download files of subpages marked "not shared". | **Fixed.** Each page using the file is checked. |
| 3 | Later steps of a restore did not re-check who owns the source folder on a shared storage. | **Fixed.** Checked on every step. |
| 4 | Open sign-up claimed pending invitations for an unverified email. | **Fixed.** Open sign-up leaves invitations alone. |
| 5 | Offloaded pages were not moved with a workspace, and their storage could be deleted. | **Fixed.** |
| 6 | "Move and remove old" between two entries for one folder could delete the only copy. | **Fixed.** |
| 7 | A password change kept other sessions and MCP tokens. | **Fixed.** |
| 8 | Playground auto-delete guessed which accounts had signed themselves up. | **Fixed.** Sign-up records it; accounts older than this release are never auto-deleted. |
| 9 | Moved pages left web clips behind, and lost history when the old workspace was deleted. | **Fixed.** |
| 10 | Extension: media downloads sent cookies anywhere; note edits typed during a save were dropped; an open file was closed as "deleted" after switching workspace; clips kept form values; server error text was put into HTML. | **Fixed.** |
| 11 | Deleting many files ran one clip query each; the page cache read every entry on each write; desktop PDF canvases were never released. | **Fixed.** |
| 12 | Extension media links were rewritten by plain string replacement in the service worker, which could change links and text or miss relative addresses. | **Fixed.** Only media attributes and `url()` in styles are rewritten. |
| 13 | Extension polled every 15 s and blanked the visible list; plain `http://` accepted for any server. | **Fixed.** 30 s, background refreshes keep the list; `http://` only for local addresses (applies at the next sign-in). |
| 14 | A remote download was buffered whole in memory. | **Fixed** when the source states a length and does not compress; otherwise still buffered. |
| 15 | Deleting a large page tree ran a storage lookup per page before deleting anything; the editor read the whole document on each keystroke. | **Partially fixed.** One lookup, rows deleted first, so hitting a limit leaves stray files rather than a half-deleted tree; a very large tree can still leave many. The editor reads the text only while a highlight is anchored to it. |
| 16 | Storage mirrors ran before the response. | **Fixed.** Manifest and comment copies finish after the response (`waitUntil`). |
| 17 | The extension never released cached blob URLs. | **Fixed.** Revoked when the document or note page changes. |
| 18 | Deleting many files made one storage request each, inside one invocation. | **Fixed.** Objects are queued (`storage_trash`), 20 go with the request and the rest with later deletions or traffic; failures are retried. A deleted workspace still removes its folder at once. |
| 19 | The editor's link popup covered the formatting toolbar when a selection included a link. | **Fixed.** The popup is not shown while text is selected. |

## Workspace migration and backup

- *Move* copies each file and history snapshot to the chosen storage, repoints its row, then optionally deletes the old copy, so any interruption leaves every item readable from one place.
- *Back up* writes a folder `cloud-doc-backups/<name>-<time>/` (readable files: `manifest.json`, `meta/*.json` chains, `pages/*.ydoc`, `files/*`, `history/*.ydoc`) in a storage you own; the manifest is written last.
- *Restore* creates a **new** workspace with derived ids (so it can sit beside the original), re-points file links in documents, comments and PDF blocks to the new file ids, and can add the people listed (existing accounts, otherwise invites).
- All three run as many short requests (a few items each) to stay inside the free plan's per-request limits; a stopped run can be started again.
