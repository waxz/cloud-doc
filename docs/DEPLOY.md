# Deploying Cloud Doc

Cloud Doc runs entirely on Cloudflare (Workers, Durable Objects, D1). One command deploys it: `wrangler deploy` builds the app and creates the D1 database and the Durable Object on the first deploy. The Worker applies its own database migrations on first use, so there is no migration step.

The [Workers Free plan](#workers-free-plan) is enough for a small team.

## Three ways to deploy

### 1. The button

Click **Deploy to Cloudflare** in the [README](../README.md). Cloudflare copies the repository to your GitHub account, creates the resources and deploys. Later pushes to your copy deploy automatically.

The button asks for the secrets listed in [`.dev.vars.example`](../.dev.vars.example). Give `STORAGE_KEY` any long random string (see [the storage key](#the-storage-key)).

### 2. From your machine

```bash
npm install
npm run deploy
```

`npm run deploy` is `wrangler deploy` plus one extra step: it creates the `STORAGE_KEY` secret if the Worker doesn't have one yet. Right after the very first deploy it is created for you; if that step can't run, add it yourself:

```bash
npx wrangler secret put STORAGE_KEY
```

### 3. From GitHub (Workers Builds)

In the Cloudflare dashboard, create a Worker from this repository and set the **deploy command** to `npm run deploy`. With the plain `npx wrangler deploy` the app works too, but the key isn't created: add it with `wrangler secret put STORAGE_KEY` before people save storages.

### 4. As Cloudflare Pages

The repository keeps two separate Wrangler configs so both deployment targets stay independent:

- Root [`wrangler.toml`](../wrangler.toml): deploys the **`cloud-doc`** Worker (`npm run deploy`), which owns the `cloud-doc` D1 database, optional R2 bucket, `STORAGE_KEY` secret, and `PageRoom` Durable Object.
- [`pages/wrangler.toml`](../pages/wrangler.toml): deploys the **`cloud-doc-pages`** Pages project (`npm run deploy:pages`), configured with `pages_build_output_dir = "dist"` and a `WORKER` Service Binding pointing to `cloud-doc`.

```bash
npm run deploy         # deploy the cloud-doc Worker (first time creates D1, PageRoom DO, and STORAGE_KEY)
npm run deploy:pages   # builds pages/dist/ (_worker.js + _routes.json) and deploys via pages/wrangler.toml
```

In Cloudflare Pages Git builds, set the build command to `npm run build:pages` and the build output directory to `pages/dist` (with root directory `/` and a `WORKER` → `cloud-doc` Service Binding, or root directory `pages`). See [`pages/wrangler.toml`](../pages/wrangler.toml) if you prefer direct D1/DO/R2 bindings on Pages instead of the `WORKER` Service Binding.

`build output directory` is not editable for some reason in the initial deploy in dashboard. We can change `Build command`.
```
Build command:
npm run build:pages && cp -r pages/dist ./
Build output:
dist
Root directory:
Build comments:
Enabled
```


## First steps after deploying

1. Open the Worker's URL: after initialization, `/` automatically opens `/admin-register` with the initialization checklist (`STORAGE_KEY`, `RECOVERY_SECRET`) and **create the first account** form. Once registered, that account becomes the instance admin and `/admin-register` closes permanently.
2. **Add a WebDAV storage** (your name → *Storage*), then **create a workspace** on it. A workspace needs a storage to keep its files and history.
3. **Invite people**: your name → *Admin* → *Registration links* (a link can add the person to a workspace and share a storage with them), or create accounts directly under *Users*.
4. Optional: under *Admin → Storage*, **share a storage** of yours with people and give each a limit, so they can create workspaces without a drive of their own.

## Storage

WebDAV drives and **Cloudflare R2** (for admins) are supported:

- **WebDAV**: any WebDAV server works ([cloud-drive](https://github.com/waxz/cloud-drive), Nextcloud, etc.). Use an app password where the server offers one.
- **Cloudflare R2 (S3 API)**: admins can enter an R2 bucket endpoint (`https://<account-id>.r2.cloudflarestorage.com/<bucket>`), optional prefix/folder, Access Key ID, and Secret Access Key directly in *Settings → Storage* or *Admin → Storage*.
- **Cloudflare R2 (Worker Binding)**: optionally uncomment `[[r2_buckets]]` in [`wrangler.toml`](../wrangler.toml) with `binding = "R2"` to store files, history, and synced snapshots natively via the Worker binding with zero credentials or outbound subrequests.

Everything goes under `cloud-doc/` (and snapshots under `cloud-doc-backups/`) in the storage:

```
cloud-doc/<workspace>/workspace.json
cloud-doc/<workspace>/pages/<page id>.ydoc
cloud-doc/<workspace>/pages/<page id>.comments.json
cloud-doc/<workspace>/files/<file id>-<name>
cloud-doc/<workspace>/<page>/history/<version>.ydoc
```

- Workspace metadata, article `.ydoc` state, and comments/discussions mirror continuously to `cloud-doc/<workspace>/`, so clicking **Check** on a storage in Settings, Admin, or Workspace Settings scans both live workspace mirrors and `cloud-doc-backups/` snapshots for one-click or **Restore all** recovery.
- A page's history is removed when the page is deleted. Files stay until they are deleted, or the workspace is.
- A storage can't be removed while a workspace is bound to it or files or versions still use it.
- Files uploaded before workspace files existed stay where they are, under their page's folder.
- `wrangler.toml` sets the `global_fetch_strictly_public` compatibility flag, so a cloud-drive Worker on the same Cloudflare account is reached through its public URL like any other server.

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `PASSWORD_ITERATIONS` | var | PBKDF2-SHA256 iterations for new passwords. Default 50,000 (about 5 ms of CPU, which fits the Free plan). On the paid plan use 100,000, the Workers maximum; each hash records its own count, so existing passwords keep working. |
| `STORAGE_KEY` | secret | Any long random string. Encrypts the WebDAV passwords users save (AES-256-GCM). See below. |
| `RECOVERY_SECRET` | secret | Optional, 16 or more characters. Switches on **recovery mode** for a forgotten admin password. See below. |

### Recovery mode (a forgotten admin password)

The app sends no email, so a forgotten password is normally reset by an admin in the admin panel. If the **admin** is the one who forgot, set a secret named `RECOVERY_SECRET`:

1. In the Cloudflare dashboard open **Workers & Pages → your Worker → Settings → Variables and Secrets**, add a **secret** named `RECOVERY_SECRET` with a long random value (16 characters or more; shorter counts as not set), and deploy. Or from a terminal: `npx wrangler secret put RECOVERY_SECRET`. When set before initial setup, `/admin-register` also requires `RECOVERY_SECRET` to register the first admin account.
2. The sign-in page now shows *I am the admin: use recovery mode*. Enter the secret, the admin's email (only needed when there is more than one admin) and a new password. That sets the password, ends every session of that account and signs in.
3. Change or remove the secret in the dashboard whenever you like; with no secret (or a short one) recovery mode is off and the link doesn't appear.

Wrong secrets are limited to 5 tries, then 15 minutes' wait, and every use is written to the Worker's log. Treat the secret like a root password. The admin panel (*Admin → Settings*) also lets you set a **contact email** that the sign-in page shows to everyone who forgot their password.

### A limited playground

To let people try the app safely, open **Admin → Settings**:

1. Create a workspace to be the playground (on a storage you own, or a shared one), add demo content, and set limits. While it is selected as the playground, members can read its projects but cannot edit or create projects; workspace owners and admins can maintain it.
2. Give new workspaces and this one limits: a storage limit (files and page history) and a page limit, in **Workspace settings** (admin only) or as defaults for new workspaces. Set the **largest single file** and the **requests per person** per minute and per hour.
3. Pick the **playground workspace** and switch on **open registration**. The sign-in page then offers *Create an account*; new accounts join as members who can read but cannot edit or create projects or workspaces. Set a cap on accounts if you like, and switch it off to close sign-up again.

On the Free plan keep the request limits and the account cap modest: the whole Worker stops answering for the day after 100,000 requests.

### The storage key

When `STORAGE_KEY` is set, WebDAV passwords are stored encrypted in D1. `npm run dev` and `npm run deploy` create it if it is missing (in `.dev.vars` locally, as a Worker secret when deploying), and they never replace one that exists.

- Set it **before** people add storages. Passwords saved earlier stay readable and are encrypted the next time they are saved.
- **Keep a copy.** Without the key, encrypted passwords can't be read and storages must be re-entered.
- Without any key the app still works; passwords are then stored as given.

## Workers Free plan

The design fits the Free plan for a small team:

- The Worker is about 90 KB gzipped (limit 3 MB); static files don't count.
- Sync messages are small, so requests stay inside the 10 ms CPU limit, and Durable Objects hibernate between messages.
- Password hashing is the one CPU-heavy step; the default iteration count is chosen for the 10 ms limit. Failed sign-ins are limited to 10 per email per 15 minutes.
- Page content is saved by the Durable Object (2 s after the last edit, at most every 10 s), so D1 sees one write per save, not per keystroke. A save that finds nothing changed writes nothing, and the search index is only rewritten when the title or text changed.
- The browser keeps its requests down: the sidebar's whole page tree is one request, and mentions, messages and to-dos are another; both are polled only while the tab is visible (every 90 s and 120 s). Comment lists are shared between the editor, the PDF viewer and the panel, live notices are batched to one refresh per 2 s, and the editor, admin and settings screens load only when first opened (the first script is about 106 KB gzipped).

The daily quotas set the ceiling: 100,000 Worker requests and 100,000 Durable Object requests per day. Incoming WebSocket messages count toward the Durable Object quota (20 messages per request), so heavy all-day editing by many people will outgrow the Free plan. *Admin → Usage* shows each user's requests and the share of the daily quota.

## Upgrading

Pull the new version and deploy again. Migrations are applied by the Worker on its first request. Nothing needs to be changed by hand.
