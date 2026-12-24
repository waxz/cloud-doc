// Browser walk-through of the main flows with Playwright, on desktop and on a
// phone, against a running Cloud Doc with an EMPTY database (the first
// account made here becomes the admin). Starts its own WebDAV server.
// Usage: WIKI_URL=http://127.0.0.1:8787 SHOTS=/tmp/x node test/ui.cjs
const { chromium, devices } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const B = process.env.WIKI_URL ?? 'http://127.0.0.1:8787';
const SHOTS = process.env.SHOTS ?? '.test-output';
fs.mkdirSync(SHOTS, { recursive: true });
// The built app must only use syntax older iPhones can read (see scripts/check-browsers.mjs).
require('node:child_process').execFileSync('node', ['scripts/check-browsers.mjs'], { stdio: 'inherit' });
const run = Date.now().toString(36);
const opened = []; // pages, for a screenshot of each when something fails
const errors = [];

(async () => {
  const { startWebDav } = await import('./webdav-server.mjs');
  const dav = await startWebDav();
  await fetch(`${dav.url}/alice/`, { method: 'MKCOL', headers: { authorization: `Basic ${btoa(`${dav.user}:${dav.pass}`)}` } });

  // CHROMIUM_PATH: use an existing Chromium instead of Playwright's download.
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const ctx = async (label, options = { viewport: { width: 1280, height: 820 } }) => {
    const c = await browser.newContext(options);
    await c.grantPermissions(['clipboard-read', 'clipboard-write']);
    const p = await c.newPage();
    p.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    opened.push([label, p]);
    // Opening a page's address shows a text preview until the editor has it: let tests see the settled page.
    for (const method of ['goto', 'reload']) {
      const original = p[method].bind(p);
      p[method] = async (...args) => {
        const result = await original(...args);
        if (/\/w\/[^/]+\/p\//.test(p.url())) {
          await p.waitForFunction(() => document.querySelector('.page-opening') && !document.querySelector('.page-preview'), null, { timeout: 15000 }).catch(() => {});
        }
        return result;
      };
    }
    return p;
  };
  const shot = (p, name) => p.screenshot({ path: `${SHOTS}/${name}.png` });
  const btn = (p, name) => p.getByRole('button', { name, exact: true });
  const openPanel = async (p, name) => {
    await p.getByRole('button', { name: 'Page options', exact: true }).click();
    await p.getByRole('menuitem', { name, exact: true }).click();
  };
  const headingSize = (p, withAttr = true) => p.evaluate((hasAttr) => {
    const block = document.createElement('div');
    block.className = 'bn-block-outer';
    block.innerHTML = `<div class="bn-block"><div class="bn-block-content" data-content-type="heading"${hasAttr ? ' data-level="1"' : ''}><span class="bn-inline-content">Responsive heading</span></div></div>`;
    document.querySelector('.bn-editor').append(block);
    const size = parseFloat(getComputedStyle(block.querySelector('.bn-block-content')).fontSize);
    block.remove();
    return size;
  }, withAttr);
  const submitTwice = async (p, button) => {
    let posts = 0;
    const isCommentPost = (request) => request.method() === 'POST'
      && new URL(request.url()).pathname.startsWith('/api/pages/')
      && new URL(request.url()).pathname.endsWith('/comments');
    const onRequest = (request) => { if (isCommentPost(request)) posts++; };
    p.on('request', onRequest);
    try {
      const request = p.waitForRequest(isCommentPost);
      const response = p.waitForResponse((result) => isCommentPost(result.request()));
      await button.evaluate((element) => { element.click(); element.click(); });
      await request;
      await response;
      await p.waitForTimeout(50);
      assert.equal(posts, 1, 'a rapid double submit creates only one comment');
    } finally {
      p.off('request', onRequest);
    }
  };
  const nav = (p) => p.locator('.navbar');
  const treeRow = (p, title) => nav(p).locator('.tree-row').filter({ hasText: title });
  /** Clicks "New page" in a project and waits until the new, empty page is the one on screen. */
  const newPage = async (p, project) => {
    const before = p.url();
    await p.getByRole('button', { name: `New page in ${project}` }).first().click();
    await p.waitForURL((u) => u.href !== before && /\/p\//.test(u.pathname));
    await p.waitForFunction(() => {
      const t = document.querySelector('.title');
      return t && !t.readOnly && t.value === '';
    });
  };
  const enterEdit = async (p) => {
    await p.locator('.page-bar').getByText('Edit', { exact: true }).click();
    await p.waitForFunction(() => {
      const t = document.querySelector('.title');
      return t && !t.readOnly;
    });
  };
  const editorHas = (p, text) => p.waitForFunction((t) => document.querySelector('.bn-editor')?.textContent.includes(t), text, { timeout: 10000 });
  const userMenu = async (p, item) => {
    await p.locator('.me-button').click();
    await p.getByRole('menuitem', { name: item }).click();
  };

  // Files to upload: a screenshot as the image and a printed page as the PDF.
  const scratch = await ctx('scratch');
  await scratch.setContent('<body style="margin:0;background:#1971c2;color:#fff;font:600 40px system-ui;display:grid;place-items:center;height:100vh">Launch diagram</body>');
  await scratch.setViewportSize({ width: 640, height: 280 });
  fs.writeFileSync(`${SHOTS}/diagram.png`, await scratch.screenshot());
  await scratch.setContent('<h1 style="font-family:system-ui">Beta checklist</h1><p>1. Docs<br>2. Pricing<br>3. Launch post</p>');
  fs.writeFileSync(`${SHOTS}/checklist.pdf`, await scratch.pdf({ format: 'A5' }));
  fs.writeFileSync(`${SHOTS}/snapshot.html`, '<!doctype html><html><head><title>Clipped Snapshot</title></head><body><h1>Clipped HTML</h1><p>Rendered inline like PDF.</p><script>window.__xss=1;</script></body></html>');
  await scratch.context().close();

  // --- the first account is the admin ---
  const alice = await ctx('alice');
  const aliceEmail = `alice-${run}@example.com`, bobEmail = `bob-${run}@example.com`;
  const appResponse = await alice.goto(B);
  assert.match(appResponse.headers()['content-security-policy'] ?? '', /connect-src[^;]*https:/, 'remote PDFs can be fetched under the app CSP');
  await alice.getByRole('heading', { name: 'Set up Cloud Doc' }).waitFor();
  await alice.waitForURL((u) => u.pathname === '/admin-register');
  await shot(alice, 'ui-setup');
  if (process.env.RECOVERY_SECRET) await alice.getByLabel('Recovery secret').fill(process.env.RECOVERY_SECRET);
  await alice.getByLabel('Email').fill(aliceEmail);
  await alice.getByLabel(/^Name/).fill('Alice');
  await alice.getByRole('textbox', { name: 'Password' }).fill('correct horse battery');
  await btn(alice, 'Create account').click();
  // a workspace needs a storage: Alice adds hers right there, tests it, then creates the workspace
  await alice.getByLabel('Workspace name').fill('Acme');
  assert.equal(await btn(alice, 'Create').isDisabled(), true, 'no storage, no workspace');
  await btn(alice, 'Add a storage').click();
  const dlg = alice.getByRole('dialog');
  await dlg.getByPlaceholder('My drive').fill('Home drive');
  await dlg.getByLabel('Server URL').fill(`${dav.url}/alice`);
  await dlg.getByLabel('Username').fill(dav.user);
  await dlg.getByLabel('Password', { exact: true }).fill(dav.pass);
  await btn(alice, 'Test').click();
  await dlg.getByText('Connected').waitFor();
  await btn(alice, 'Save').click();
  await dlg.getByText('Default', { exact: true }).waitFor();
  await shot(alice, 'ui-storage');
  await alice.keyboard.press('Escape');
  await dlg.waitFor({ state: 'hidden' });
  await alice.locator('.workspace-hub').waitFor({ state: 'detached' }); // still on FirstWorkspace
  await shot(alice, 'ui-first-workspace');
  await btn(alice, 'Create').click();
  await nav(alice).getByText('General', { exact: true }).waitFor();
  await alice.locator('.workspace-hub').waitFor();
  await shot(alice, 'ui-workspace-landing');
  console.log('✓ first account set up as admin; storage added and tested; workspace created on it');

  // --- a page with an emoji, text and uploads from the tree ---
  await newPage(alice, 'General');
  await alice.locator('.bn-editor').waitFor();
  const desktopShell = await alice.evaluate(() => {
    const layout = document.querySelector('.page-layout').getBoundingClientRect();
    const header = document.querySelector('.page-header');
    const settingsBtn = document.querySelector('button[aria-label="Workspace settings"]');
    return {
      mainTop: Math.round(layout.top),
      mainLeft: Math.round(layout.left),
      headerOverflow: header ? header.scrollWidth > header.clientWidth + 1 : true,
      settingsClipped: settingsBtn ? settingsBtn.scrollWidth > settingsBtn.clientWidth + 1 : true,
    };
  });
  assert.ok(desktopShell.mainTop <= 1 && desktopShell.mainLeft >= 220, `desktop main sits beside navbar, not below it (${JSON.stringify(desktopShell)})`);
  assert.equal(desktopShell.headerOverflow, false, 'desktop page header fits without horizontal overflow');
  assert.equal(desktopShell.settingsClipped, false, 'sidebar Settings button is not clipped');
  assert.equal(await headingSize(alice, true), 24, 'desktop H1 uses balanced laptop typography');
  assert.equal(await headingSize(alice, false), 24, 'desktop H1 without data-level matches laptop typography');
  await alice.fill('.title', 'Roadmap');
  const desktopTitleSize = await alice.locator('.title').evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  assert.ok(desktopTitleSize <= 30, `page titles stay balanced on laptop; got ${desktopTitleSize}px`);
  await alice.setViewportSize({ width: 1024, height: 820 });
  const laptopTitleSize = await alice.locator('.title').evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  assert.ok(laptopTitleSize >= 26 && laptopTitleSize <= 28, `laptop page title should scale smoothly; got ${laptopTitleSize}px`);
  assert.equal(await headingSize(alice), 24, 'laptop H1 stays below the page title');
  assert.equal(await alice.evaluate(() => { const h = document.querySelector('.page-header'); return h.scrollWidth <= h.clientWidth + 1; }), true, 'laptop 1024px page header fits without overflow');
  await alice.setViewportSize({ width: 800, height: 820 });
  assert.equal(await headingSize(alice), 21, 'tablet H1 uses balanced tablet typography');
  await alice.setViewportSize({ width: 1280, height: 820 });
  await alice.fill('.title', 'R&D <guide> &amp;');
  await btn(alice, 'Page options').click();
  const htmlDownloadPromise = alice.waitForEvent('download');
  await alice.getByRole('menuitem', { name: 'Download HTML' }).click();
  const htmlDownload = await htmlDownloadPromise;
  const htmlExport = fs.readFileSync(await htmlDownload.path(), 'utf8');
  assert.match(htmlExport, /<!doctype html>\s*<html lang="en">/, 'HTML export is a complete standalone document');
  assert.match(htmlExport, /<title>R&amp;D &lt;guide&gt; &amp;amp;<\/title>/, 'HTML export preserves title text instead of decoding entities');
  assert.match(htmlExport, /<h1>R&amp;D &lt;guide&gt; &amp;amp;<\/h1>/, 'HTML heading uses escaped title text');
  const exportedPage = await alice.context().newPage();
  await exportedPage.setViewportSize({ width: 390, height: 844 });
  await exportedPage.setContent(htmlExport);
  const exportedTitleSize = await exportedPage.locator('h1').evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  assert.ok(exportedTitleSize <= 26, `exported article title should scale down on phones; got ${exportedTitleSize}px`);
  await exportedPage.close();
  assert.match(htmlExport, /name="viewport"/, 'HTML export adapts to mobile screens');
  assert.match(htmlExport, /@media print/, 'HTML export includes print styling');
  assert.match(htmlExport, /class="document-header"/, 'HTML export provides a consistent document header');
  await alice.fill('.title', 'Roadmap');
  await alice.getByRole('button', { name: 'Add icon' }).click();
  await alice.getByLabel('Search emojis').fill('launch');
  await alice.locator('.emoji', { hasText: '🚀' }).click();
  await treeRow(alice, 'Roadmap').locator('.tree-icon', { hasText: '🚀' }).waitFor();
  await alice.click('.bn-editor');
  await alice.keyboard.type('Ship the beta in March.');
  await btn(alice, 'Undo').click();
  await alice.waitForFunction(() => !document.querySelector('.bn-editor')?.textContent.includes('Ship the beta in March.'));
  await btn(alice, 'Redo').click();
  await editorHas(alice, 'Ship the beta in March.');
  console.log('✓ editor toolbar undo and redo restore collaborative page edits');
  await treeRow(alice, 'Roadmap').hover();
  await alice.getByRole('button', { name: 'Actions for Roadmap' }).click();
  const chooser = alice.waitForEvent('filechooser');
  await alice.getByRole('menuitem', { name: 'Upload file…' }).click();
  await (await chooser).setFiles([`${SHOTS}/diagram.png`, `${SHOTS}/checklist.pdf`, `${SHOTS}/snapshot.html`]);
  await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
  await alice.locator('.bn-editor .pdf-reader').waitFor({ timeout: 10000 });
  await alice.locator('.bn-editor .html-reader iframe.html-frame').waitFor({ timeout: 10000 });
  const htmlFrameAttrs = await alice.locator('.bn-editor .html-reader iframe.html-frame').evaluate((el) => ({
    sandbox: el.getAttribute('sandbox') || '',
    srcdoc: el.getAttribute('srcdoc') || '',
  }));
  assert.ok(!htmlFrameAttrs.sandbox.includes('allow-scripts') && !htmlFrameAttrs.sandbox.includes('allow-forms') && htmlFrameAttrs.srcdoc.includes("script-src 'none'"), 'html iframe blocks scripts and forms cleanly');
  assert.ok(htmlFrameAttrs.srcdoc.includes('Clipped HTML') && !htmlFrameAttrs.srcdoc.includes('<script'), 'html viewer renders snapshot without scripts');
  assert.ok([...dav.files.keys()].some((k) => k.startsWith('/alice/cloud-doc/') && k.endsWith('diagram.png')), 'image stored in her WebDAV');
  await alice.waitForTimeout(800);
  await shot(alice, 'ui-page-media');
  console.log('✓ emoji icon; image, PDF, and HTML uploaded from the tree render in the page');

  // --- Article reading controls are personal to this browser ---
  await btn(alice, 'Page layout').click();
  await alice.getByText('Article', { exact: true }).click();
  await alice.locator('.page-bar').getByText('Read', { exact: true }).click();
  await btn(alice, 'Reading settings').click();
  await alice.getByText('Sans', { exact: true }).click();
  await alice.waitForFunction(() => document.querySelector('.page.is-article')?.classList.contains('is-font-sans'));
  await btn(alice, 'Reset').click();
  await alice.waitForFunction(() => !document.querySelector('.page.is-article')?.classList.contains('is-font-sans'));
  const textSize = alice.getByRole('slider', { name: 'Reading text size' });
  await textSize.focus();
  await textSize.press('End');
  await alice.waitForFunction(() => {
    const page = document.querySelector('.page.is-article');
    return page && getComputedStyle(page).getPropertyValue('--article-font-size').trim() === '24px';
  });
  await btn(alice, 'Reset').click();
  await alice.waitForFunction(() => {
    const page = document.querySelector('.page.is-article');
    return page && getComputedStyle(page).getPropertyValue('--article-font-size').trim() === '19px';
  });
  await alice.locator('.page-bar').getByText('Edit', { exact: true }).click();
  console.log('✓ Article reading controls adjust typography and reset to defaults');

  // --- admin: a registration link for Bob ---
  await userMenu(alice, 'Admin');
  await alice.getByRole('tab', { name: 'Registration links' }).click();
  await alice.getByLabel('For email (optional)').fill(bobEmail);
  await btn(alice, 'Create link').click();
  const regUrl = await alice.locator('.link-url').first().textContent();
  assert.match(regUrl, /\/register\//);
  await shot(alice, 'ui-admin-links');
  await alice.getByRole('tab', { name: 'Users' }).click();
  await alice.locator('.user-card').filter({ hasText: 'Alice' }).waitFor();
  await shot(alice, 'ui-admin-users');
  // the contact email defaults to the admin account email and can be customized on the sign-in page
  const stranger = await ctx('stranger');
  await stranger.goto(B);
  await stranger.getByRole('link', { name: aliceEmail }).waitFor();
  await alice.getByRole('tab', { name: 'Settings' }).click();
  assert.equal(await alice.getByLabel('Admin contact email').inputValue(), aliceEmail);
  await alice.getByLabel('Admin contact email').fill('help@example.org');
  await btn(alice, 'Save').click();
  await alice.getByText('It now shows on the sign-in page').waitFor();
  await alice.getByText(process.env.RECOVERY_SECRET ? 'On' : 'Off', { exact: true }).waitFor();
  await alice.keyboard.press('Escape');
  console.log('✓ admin: registration link, users list, contact email');

  // --- admin setup landing page closes permanently after admin signup ---
  await stranger.goto(`${B}/admin-register`);
  await stranger.getByRole('heading', { name: 'Admin setup is closed' }).waitFor();
  await btn(stranger, 'Go to Sign in').click();
  await stranger.waitForURL((u) => u.pathname === '/');
  // --- the sign-in page: the admin's email for forgotten passwords, and recovery mode when it is switched on ---
  const mail = stranger.getByRole('link', { name: 'help@example.org' });
  await mail.waitFor();
  await stranger.getByText(/one-time recovery link/).waitFor();
  await shot(stranger, 'ui-signin');
  assert.match(await mail.getAttribute('href'), /^mailto:help@example\.org\?subject=/);
  if (!process.env.RECOVERY_SECRET) {
    assert.equal(await stranger.getByRole('button', { name: /use recovery mode/ }).count(), 0, 'no recovery link without a secret');
    console.log('✓ sign-in page: admin email link; no recovery link while the secret is not set');
  }

  // --- Bob registers through the link ---
  const bob = await ctx('bob');
  await bob.goto(B);
  await bob.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.equal(await bob.getByRole('tab', { name: 'Create account' }).count(), 0, 'no open sign-up');
  await bob.goto(regUrl);
  await bob.getByRole('heading', { name: 'Create your account' }).waitFor();
  assert.equal(await bob.getByLabel('Email').inputValue(), bobEmail);
  await bob.getByLabel(/^Name/).fill('Bob');
  await bob.getByRole('textbox', { name: 'Password' }).fill('correct horse battery');
  await btn(bob, 'Create account').click();
  await bob.getByRole('heading', { name: 'Create your account' }).waitFor({ state: 'detached', timeout: 10000 });
  // Registering doesn't join a workspace: Alice adds Bob, then his sidebar fills in.
  await alice.getByRole('button', { name: 'Workspace settings' }).click();
  await alice.getByRole('combobox', { name: 'Add registered member' }).fill('Bob');
  await alice.getByRole('option', { name: new RegExp('Bob') }).click();
  await btn(alice, 'Add').click();
  await alice.getByText('Bob', { exact: true }).waitFor();
  await alice.keyboard.press('Escape');
  await bob.reload();
  await bob.locator('.workspace-project-card', { hasText: 'General' }).locator('.workspace-project-note', { hasText: 'Roadmap' }).waitFor();
  await shot(bob, 'ui-workspace-overview');
  await treeRow(bob, 'Roadmap').click();
  await editorHas(bob, 'Ship the beta in March.');
  // if this page needs the editor, the reader covers it until it is ready: let that finish before looking at the header
  await bob.waitForFunction(() => !document.querySelector('.page-preview'), null, { timeout: 15000 });
  // (in the light reader or in the editor, whichever the page needs: the mode switch says Read in both)
  assert.equal(await bob.locator('.page-bar input[value="read"]').first().isChecked(), true, 'opened existing page defaults to Read mode');
  await bob.locator('.outline-float').waitFor({ timeout: 5000 });
  await bob.locator('.page-header .crumb-workspace').waitFor({ state: 'visible', timeout: 5000 });
  await bob.locator('.page-header .crumb-project', { hasText: 'General' }).waitFor({ state: 'visible', timeout: 5000 });
  await bob.locator('.page-header .crumb-project', { hasText: 'General' }).click();
  await bob.getByText('Notes in project', { exact: true }).waitFor({ timeout: 5000 });
  await shot(bob, 'ui-project-overview');
  assert.match(bob.url(), /\?project=/, 'project root breadcrumb navigates to project overview');
  await bob.locator('.page-header .crumb-workspace').click();
  await bob.getByText('Projects & notes', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(bob.url().includes('?project='), false, 'workspace root breadcrumb returns to workspace home');
  await bob.locator('.workspace-project-card', { hasText: 'General' }).locator('.workspace-project-note', { hasText: 'Roadmap' }).click();
  await editorHas(bob, 'Ship the beta in March.');
  await bob.waitForFunction(() => [...document.querySelectorAll('.bn-editor img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 10000 });
  await enterEdit(bob);
  await bob.click('.bn-editor p >> nth=0');
  await bob.keyboard.press('End');
  await bob.keyboard.press('Enter');
  await bob.keyboard.type('Bob: docs need a pass first.');
  await editorHas(alice, 'docs need a pass');
  console.log('✓ registered member selected from searchable dropdown');
  console.log('✓ registration link → account → workspace; images readable; live co-editing');

  // --- highlight comment from the formatting toolbar, then a reply and resolve ---
  await bob.locator('.bn-editor').getByText('Ship the beta in March.').dblclick();
  await bob.locator('.bn-formatting-toolbar').getByRole('button', { name: 'Comment' }).click();
  const panel = bob.locator('.side-panel');
  await panel.getByText('Highlights').first().waitFor();
  await panel.locator('.composer .comment-editor .bn-editor').click();
  await bob.keyboard.type('Is March realistic? ');
  await panel.locator('.composer').getByRole('button', { name: 'Add emoji' }).click();
  await bob.locator('.emoji', { hasText: '🤔' }).click();
  await submitTwice(bob, panel.getByRole('button', { name: 'Save note', exact: true }));
  await openPanel(alice, 'Highlights');
  await alice.getByText('Is March realistic?').waitFor({ timeout: 8000 });
  await alice.locator('.dthread-actions').getByRole('button', { name: 'Reply', exact: true }).first().click();
  await alice.locator('.thread-composer .bn-editor').click();
  await alice.keyboard.type('Yes if docs land by Feb.');
  await submitTwice(alice, alice.locator('.thread-composer').getByRole('button', { name: 'Reply', exact: true }));
  await bob.getByText('Yes if docs land by Feb.').waitFor({ timeout: 8000 });
  await shot(bob, 'ui-comments');
  await alice.locator('.reader-panel-tab[aria-label="Open discussion view"]').click();
  await alice.locator('.reader-panel-tab[aria-label="Open highlights view"]').click();
  await btn(alice, 'Resolve').click();
  await alice.getByRole('button', { name: /Resolved · 1/ }).click();
  await alice.getByText(/Resolved by/).waitFor();
  // and a page-level discussion
  await openPanel(alice, 'Discussion');
  await alice.locator('.composer .comment-editor .bn-editor').click();
  await alice.keyboard.type('Kickoff #plan with https://example.com ');
  await alice.locator('.side-panel .composer').getByRole('button', { name: 'Add emoji' }).click();
  await alice.locator('.emoji', { hasText: '🎉' }).click();
  await submitTwice(alice, btn(alice, 'Post'));
  await alice.locator('.comment-token-tag', { hasText: '#plan' }).waitFor();
  await alice.locator('.comment-link', { hasText: 'https://example.com' }).waitFor();
  // a reply to a reply nests under it
  await alice.getByRole('button', { name: 'Reply', exact: true }).first().click();
  await alice.locator('.thread-composer .bn-editor').click();
  await alice.keyboard.type('First answer');
  await submitTwice(alice, alice.locator('.thread-composer').getByRole('button', { name: 'Reply', exact: true }));
  await alice.getByText('First answer').waitFor();
  await alice.locator('.dnode').getByRole('button', { name: 'Reply', exact: true }).first().click();
  await alice.locator('.thread-composer .bn-editor').click();
  await alice.keyboard.type('Answer to the answer');
  await submitTwice(alice, alice.locator('.thread-composer').getByRole('button', { name: 'Reply', exact: true }));
  await alice.locator('.dnode .dnode', { hasText: 'Answer to the answer' }).waitFor();
  console.log('✓ comments: highlight from the toolbar, live reply, resolve, discussion with tag and link');

  // --- history in Alice's storage ---
  await openPanel(alice, 'History');
  await btn(alice, 'Save a version now').click();
  await alice.locator('.version').first().waitFor();
  await alice.click('.bn-editor p >> nth=0', { position: { x: 4, y: 8 } }); // not on the highlighted word, which would open its comment
  await alice.keyboard.press('End');
  await alice.keyboard.press('Enter');
  await alice.keyboard.type('Temporary note to undo.');
  await editorHas(bob, 'Temporary note to undo.');
  await alice.locator('.version').filter({ hasText: 'Saved' }).first().click();
  await alice.getByRole('dialog').locator('.bn-editor').getByText('Ship the beta in March.').waitFor();
  await btn(alice, 'Restore this version').click();
  await bob.waitForFunction(() => !document.querySelector('.bn-editor')?.textContent.includes('Temporary note to undo.'), null, { timeout: 10000 });
  assert.ok([...dav.files.keys()].some((k) => k.endsWith('.ydoc')), 'history stored in her WebDAV');
  console.log('✓ history: save, preview, restore reaches other editors');

  // --- files panel ---
  await openPanel(alice, 'Files');
  await alice.locator('.side-panel').getByText('diagram.png').waitFor();
  await alice.locator('.side-panel').getByText('checklist.pdf').waitFor();
  // the workspace's Files window lists them too, with where they are used
  await alice.getByRole('button', { name: 'All files of the workspace…' }).click();
  const filesDialog = alice.getByRole('dialog');
  await filesDialog.getByText('diagram.png').waitFor();
  await filesDialog.getByText('Used in 1 page').first().waitFor();
  await shot(alice, 'ui-workspace-files');
  await alice.keyboard.press('Escape');
  console.log('✓ files panel lists the uploads; the workspace Files window shows where they are used');

  // --- tree: drag a page into another, reorder ---
  await newPage(alice, 'General');
  await alice.fill('.title', 'Launch notes');
  await treeRow(alice, 'Launch notes').waitFor();
  await treeRow(alice, 'Launch notes').dragTo(treeRow(alice, 'Roadmap'));
  await alice.waitForFunction(() => {
    const roadmap = [...document.querySelectorAll('.navbar [role=treeitem]')].find((e) => e.querySelector('.tree-title')?.textContent === 'Roadmap');
    return roadmap?.querySelector('[role=group] .tree-title')?.textContent === 'Launch notes';
  });
  await shot(alice, 'ui-tree');
  await alice.reload();
  await treeRow(alice, 'Launch notes').waitFor();
  assert.equal(await alice.locator('[role=treeitem]:has(> .tree-row:has-text("Roadmap")) [role=group]').getByText('Launch notes').count(), 1, 'move saved');
  // quick menu on an inactive page stays anchored when the mouse leaves its row to move into the menu
  await treeRow(alice, 'Roadmap').hover();
  const actionsBtn = alice.getByRole('button', { name: 'Actions for Roadmap' });
  const actionsBox = await actionsBtn.boundingBox();
  await actionsBtn.click();
  const copyItem = alice.getByRole('menuitem', { name: 'Copy link' });
  await copyItem.waitFor();
  const menuBox = await copyItem.boundingBox();
  assert.ok(menuBox.y >= actionsBox.y && menuBox.x >= actionsBox.x - 190, 'quick menu opens anchored under the target button');
  await alice.mouse.move(menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2);
  await alice.waitForTimeout(100);
  assert.equal(await copyItem.isVisible(), true, 'moving mouse off the row into the quick menu keeps it open');
  const stayedBox = await copyItem.boundingBox();
  assert.ok(Math.abs(stayedBox.x - menuBox.x) <= 2 && Math.abs(stayedBox.y - menuBox.y) <= 2, 'quick menu does not jump when mouse leaves the row');
  await alice.mouse.click(stayedBox.x + stayedBox.width / 2, stayedBox.y + stayedBox.height / 2);
  assert.equal(await alice.locator('.title').inputValue(), 'Launch notes', 'using quick menu on another page keeps the active page open');
  console.log('✓ tree: drag and drop moves a page under another, kept after reload; quick menu on inactive row works');

  // --- private project hidden from Bob, shared by link ---
  await btn(alice, 'New project').click();
  await alice.getByRole('dialog').getByLabel('Name').fill('Leadership');
  await alice.getByRole('dialog').getByLabel('Who has access').click();
  await alice.getByRole('option', { name: 'Private: only people added below' }).click();
  await alice.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await nav(alice).getByText('Leadership', { exact: true }).waitFor();
  await newPage(alice, 'Leadership');
  await alice.fill('.title', 'Hiring plan');
  await alice.click('.bn-editor');
  await alice.keyboard.type('Two engineers in Q2.');
  await bob.reload();
  await nav(bob).getByText('General', { exact: true }).waitFor();
  assert.equal(await nav(bob).getByText('Leadership', { exact: true }).count(), 0, 'private project hidden from Bob');
  await btn(alice, 'Share').click();
  await btn(alice, 'Create link').click();
  const url = await alice.getByRole('dialog').locator('input[value^="http"]').first().inputValue();
  await alice.keyboard.press('Escape');
  const visitor = await ctx('visitor');
  let guestSockets = 0;
  visitor.on('websocket', () => guestSockets++);
  // signed out, a text page arrives ready-made, without the app or any script
  await visitor.goto(url);
  await visitor.locator('article', { hasText: 'Two engineers in Q2.' }).waitFor();
  assert.equal(await visitor.locator('script, #root').count(), 0, 'no app is loaded for it');
  assert.equal(await visitor.locator('article h1').innerText(), 'Hiring plan');
  await shot(visitor, 'shared-static');
  // what follows is about the app's own view for guests
  await visitor.goto(`${url}?app=1`);
  await editorHas(visitor, 'Two engineers in Q2.');
  assert.equal(await visitor.getAttribute('.bn-editor', 'contenteditable'), 'false', 'visitor is read-only');
  assert.equal(guestSockets, 0, 'a guest opens no live connection');
  assert.equal(await btn(visitor, 'Share').count(), 0);
  await visitor.getByRole('button', { name: 'Page options' }).click();
  await visitor.getByRole('menuitem', { name: 'Outline' }).waitFor();
  assert.equal(await visitor.getByRole('menuitem', { name: 'History' }).count(), 0, 'no history through a link');
  await visitor.keyboard.press('Escape');
  console.log('✓ private project hidden; public link is read-only');

  // --- explorer: fold a project, search titles, workspace buttons on top, dark mode in the page header ---
  await alice.goto(alice.url()); // a fresh load of the page Alice is on
  await nav(alice).getByText('Hiring plan').first().waitFor();
  const order = await alice.evaluate(() => {
    const y = (sel) => document.querySelector(sel)?.getBoundingClientRect().top ?? -1;
    return { settings: y('button[aria-label="Workspace settings"]'), files: y('button[aria-label="Workspace files"]'), search: y('input[placeholder^="Search workspace"]'), tree: y('.tree-row') };
  });
  assert.ok(order.search > 0 && order.search < order.tree && order.tree < order.files && order.files < order.settings, 'search sits above the tree; files and workspace settings below it');
  await alice.locator('.me-button').click();
  assert.equal(await alice.getByRole('menuitem', { name: /Dark mode|Light mode/ }).count(), 0, 'no dark mode in the account menu');
  assert.equal(await alice.getByRole('menuitem', { name: 'Storage', exact: true }).count(), 0, 'storage lives inside Settings');
  await alice.keyboard.press('Escape');
  const schemeBefore = await alice.evaluate(() => document.documentElement.getAttribute('data-mantine-color-scheme'));
  const pickTheme = async (name) => {
    await alice.getByRole('button', { name: 'Theme', exact: true }).first().click();
    await alice.getByRole('menuitem', { name, exact: true }).click();
  };
  const rootAttr = (name) => alice.evaluate((n) => document.documentElement.getAttribute(n), name);
  await pickTheme(schemeBefore === 'dark' ? 'Light' : 'Dark');
  assert.notEqual(await rootAttr('data-mantine-color-scheme'), schemeBefore, 'the theme menu in the page header changes the theme');
  for (const [name, id, scheme] of [['Paper', 'paper', 'light'], ['Newsletter', 'newsletter', 'light'], ['Hacker', 'hacker', 'dark']]) {
    await pickTheme(name);
    assert.equal(await rootAttr('data-theme'), id);
    assert.equal(await rootAttr('data-mantine-color-scheme'), scheme);
    await shot(alice, `ui-theme-${id}`);
  }
  await alice.reload();
  await alice.getByRole('button', { name: 'Theme', exact: true }).first().waitFor();
  assert.equal(await rootAttr('data-theme'), 'hacker', 'the theme is remembered');
  await pickTheme(schemeBefore === 'dark' ? 'Dark' : 'Light');
  assert.equal(await rootAttr('data-theme'), null);
  // fold a project: its pages go, its name and count stay
  await alice.getByRole('button', { name: 'Collapse all projects' }).click();
  assert.equal(await nav(alice).locator('.tree-row').count(), 0, 'collapse all folds every project');
  await alice.getByRole('button', { name: 'Expand all projects' }).click();
  await nav(alice).getByText('Hiring plan').first().waitFor();
  await shot(alice, 'ui-sidebar');
  // delete to the Trash and bring it back
  await treeRow(alice, 'Hiring plan').hover();
  await alice.getByRole('button', { name: 'Actions for Hiring plan' }).click();
  await alice.getByRole('menuitem', { name: 'Delete' }).click();
  await btn(alice, 'Move to Trash').click();
  await treeRow(alice, 'Hiring plan').waitFor({ state: 'detached' });
  await btn(alice, 'Trash').click();
  await alice.locator('.trash-row', { hasText: 'Hiring plan' }).waitFor();
  await shot(alice, 'ui-trash');
  await btn(alice, 'Restore Hiring plan').click();
  await treeRow(alice, 'Hiring plan').waitFor();
  await alice.getByRole('button', { name: /^Inbox/ }).click();
  await alice.getByRole('dialog').getByText(/mentions you|mentioned you/).first().waitFor();
  await shot(alice, 'ui-inbox');
  await alice.keyboard.press('Escape');
  await alice.getByRole('button', { name: 'Collapse Leadership' }).click();
  assert.equal(await nav(alice).getByText('Hiring plan').count(), 0, 'a folded project hides its pages');
  await nav(alice).locator('.project-toggle[aria-expanded="false"] .project-count', { hasText: '1' }).waitFor();
  await alice.reload();
  await nav(alice).locator('.project-toggle[aria-expanded="false"] .project-count', { hasText: '1' }).waitFor(); // remembered
  await alice.getByRole('button', { name: 'Expand Leadership' }).click();
  await nav(alice).getByText('Hiring plan').first().waitFor();
  // title search needs no request and finds by title only
  await nav(alice).getByText('Titles', { exact: true }).click();
  let searchRequests = 0;
  alice.on('request', (r) => r.url().includes('/search') && searchRequests++);
  await alice.getByPlaceholder(/Find a page by title/).fill('hiring');
  await nav(alice).locator('.hit-title', { hasText: 'Hiring plan' }).waitFor();
  await alice.getByPlaceholder(/Find a page by title/).fill('engineers');
  await nav(alice).getByText('No page with that title').waitFor();
  assert.equal(searchRequests, 0, 'title search asks the server for nothing');
  await nav(alice).getByText('Pages', { exact: true }).click();
  // The page is saved and indexed a couple of seconds after the last edit (its body within a minute).
  for (let i = 0; ; i++) {
    const found = await alice.evaluate(async () => (await (await fetch(`/api/workspaces/${location.pathname.split('/')[2]}/search?q=hiring`)).json()).length);
    if (found > 0) break;
    assert.ok(i < 20, 'the page reaches the search index');
    await alice.waitForTimeout(1000);
  }
  await alice.getByPlaceholder(/Search articles/).fill('hiring');
  await nav(alice).locator('.hit-title', { hasText: 'Hiring plan' }).waitFor();
  await alice.getByRole('button', { name: 'Exit search' }).click();
  console.log('✓ explorer: projects fold, title search is local, workspace buttons on top, theme switch in the header');

  // --- workspace settings: usage and limits (the instance admin sets them) ---
  await alice.getByRole('button', { name: 'Workspace settings' }).click();
  await alice.getByText('Storage and limits').waitFor();
  await alice.getByLabel('Storage limit (MB)').fill('1');
  await alice.getByLabel('Page limit').fill('50');
  await btn(alice, 'Save limits').click();
  await alice.getByText('Saved.').waitFor();
  await alice.getByText(/of 1\.0 MB/).waitFor();
  await alice.getByText(/of 50 allowed/).waitFor();
  await alice.getByLabel('Storage limit (MB)').fill('');
  await alice.getByLabel('Page limit').fill('');
  await btn(alice, 'Save limits').click();
  await alice.getByText(/used, no limit/).waitFor();
  await alice.keyboard.press('Escape');
  // and the playground defaults live in the admin panel
  await userMenu(alice, 'Admin');
  await alice.getByRole('tab', { name: 'Settings' }).click();
  await alice.getByText('Global limits & defaults').waitFor();
  await alice.getByLabel('Largest single file (MB)').fill('25');
  await btn(alice, 'Save limits').click();
  await alice.getByText('Saved.').waitFor();
  await alice.getByLabel('Largest single file (MB)').fill('');
  await btn(alice, 'Save limits').click();
  await alice.getByRole('tab', { name: 'Errors' }).click();
  await btn(alice, 'Clean memory').click();
  await alice.getByText(/Memory cleaned:/).waitFor();
  await alice.evaluate(() => window.dispatchEvent(new ErrorEvent('error', { message: 'sample browser failure' })));
  await btn(alice, 'Refresh').click();
  await alice.locator('.error-entry', { hasText: 'sample browser failure' }).waitFor();
  await shot(alice, 'ui-admin-errors');
  await btn(alice, 'Clear log').click();
  await alice.getByText('Log cleared.').waitFor();
  await alice.locator('.error-entry', { hasText: 'sample browser failure' }).waitFor({ state: 'detached' });
  await alice.keyboard.press('Escape');
  console.log('✓ limits: usage and limits in workspace settings, playground defaults in the admin panel');

  // --- project settings: read only or editable ---
  await alice.getByRole('button', { name: 'Menu for project General' }).click();
  await alice.getByRole('menuitem', { name: 'Project settings' }).click();
  await alice.getByRole('dialog').getByText('Project settings').waitFor();
  await alice.getByRole('switch', { name: /Read only/ }).check({ force: true });
  await btn(alice, 'Save').click();
  await nav(alice).locator('svg[aria-label="Read only"]').waitFor();
  await alice.getByRole('button', { name: 'Menu for project General' }).click();
  await alice.getByRole('menuitem', { name: 'Project settings' }).click();
  await alice.getByRole('switch', { name: /Read only/ }).uncheck({ force: true });
  await btn(alice, 'Save').click();
  await nav(alice).locator('svg[aria-label="Read only"]').waitFor({ state: 'detached' });
  console.log('✓ project settings: read-only switch, with a lock in the sidebar');

  // --- a big workspace loads its tree a level at a time (forced here with a tiny threshold) ---
  const rowsNow = () => nav(alice).locator('.tree-row').count();
  const rowsWhole = await rowsNow();
  const setLazy = (n) => alice.evaluate((over) => fetch('/api/admin/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ treeLazyOver: over }) }), n);
  await setLazy(1);
  const treeCalls = [];
  alice.on('request', (r) => r.url().includes('/tree') && treeCalls.push(r.url()));
  await alice.reload();
  await alice.waitForFunction((n) => document.querySelectorAll('.navbar .tree-row').length === n, rowsWhole, { timeout: 15000 });
  assert.ok(treeCalls.some((u) => /open=/.test(u)), 'unfolded pages had their children asked for');
  // title search falls back to the server
  await nav(alice).getByText('Titles', { exact: true }).click();
  const titleCalls = [];
  alice.on('request', (r) => r.url().includes('source=titles') && titleCalls.push(r.url()));
  await alice.getByPlaceholder(/Find a page by title/).fill('road');
  await nav(alice).locator('.hit-title', { hasText: 'Roadmap' }).waitFor();
  assert.ok(titleCalls.length > 0, 'with a big tree, titles are looked up on the server');
  await alice.getByRole('button', { name: 'Exit search' }).click();
  await nav(alice).getByText('Pages', { exact: true }).click();
  await setLazy(null);
  await alice.reload();
  await alice.waitForFunction((n) => document.querySelectorAll('.navbar .tree-row').length === n, rowsWhole, { timeout: 15000 });
  console.log('✓ big workspaces: the tree loads a level at a time and shows the same pages; title search moves to the server');

  // --- columns: drag a block beside another, resize them, stack them again; a reader sees it live ---
  await enterEdit(alice);
  await alice.locator('.bn-editor').getByText('Two engineers in Q2.').first().click();
  await alice.keyboard.press('End');
  await alice.keyboard.press('Enter');
  await alice.keyboard.type('Interview in May.');
  const rows = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.page .bn-editor > .bn-block-group > .bn-block-outer')]
    .filter((o) => /Two engineers|Interview/.test(o.textContent)).map((o) => [o.textContent.includes('Interview') ? 'second' : 'first', { x: Math.round(o.getBoundingClientRect().left), y: Math.round(o.getBoundingClientRect().top), w: Math.round(o.getBoundingClientRect().width) }])));
  const stacked = await rows(alice);
  assert.ok(stacked.second.y > stacked.first.y + 10 && stacked.first.x === stacked.second.x, 'two blocks start out stacked');
  const outers = alice.locator('.page .bn-editor > .bn-block-group > .bn-block-outer');
  const firstBlock = outers.filter({ hasText: 'Two engineers in Q2.' });
  await outers.filter({ hasText: 'Interview in May.' }).hover();
  const grip = alice.locator('.bn-side-menu [draggable="true"]').first();
  const gb = await grip.boundingBox();
  const fb = await firstBlock.boundingBox();
  await alice.mouse.move(gb.x + gb.width / 2, gb.y + gb.height / 2);
  await alice.mouse.down();
  await alice.mouse.move(gb.x + 40, gb.y - 20, { steps: 5 });
  await alice.mouse.move(fb.x + fb.width - 20, fb.y + fb.height / 2, { steps: 12 });
  await alice.locator('.column-drop-hint').waitFor({ timeout: 5000 });
  await alice.mouse.up();
  await alice.waitForFunction(() => document.querySelector('style[data-block-layouts]')?.textContent.includes('span 6'));
  const side = await rows(alice);
  assert.ok(Math.abs(side.first.y - side.second.y) < 4 && side.second.x > side.first.x + 100, 'dropping on the right edge puts the blocks side by side');
  assert.ok(Math.abs(side.first.w - side.second.w) < 4, 'in equal columns');
  // a guest has a snapshot, not a live view: they see the change when they open the page again (edits reach the room within a couple of seconds)
  for (let i = 0; ; i++) {
    await visitor.reload();
    await visitor.locator('.bn-editor').waitFor();
    await visitor.waitForTimeout(800);
    if (await visitor.evaluate(() => !!document.querySelector('style[data-block-layouts]')?.textContent.includes('span 6'))) break;
    assert.ok(i < 8, 'the guest eventually sees the columns');
  }
  assert.equal(await alice.getByLabel('Guest member details').count(), 0, 'a guest is not listed among the people on the page');
  const theirs = await rows(visitor);
  assert.ok(Math.abs(theirs.first.y - theirs.second.y) < 4 && theirs.second.x > theirs.first.x + 100, 'a reader sees the columns live');
  // a reader of a shared page gets no editing toolbar, and no column kept free for comments
  await visitor.locator('.bn-editor').getByText('Two engineers in Q2.').first().click({ clickCount: 3 });
  await visitor.waitForTimeout(600);
  assert.equal(await visitor.locator('.bn-formatting-toolbar').count(), 0, 'a reader gets no editing toolbar');
  assert.equal(await visitor.locator('.right-col').evaluate((e) => e.getBoundingClientRect().width), 0, 'no right column is kept free on a read-only share');
  const col = await visitor.evaluate(() => { const r = document.querySelector('.page').getBoundingClientRect(); return { w: Math.round(r.width), left: Math.round(r.left), right: Math.round(innerWidth - r.right) }; });
  assert.ok(col.w <= 1041 && Math.abs(col.left - col.right) <= 2, 'the reading column keeps its width and sits centred when no comment column is kept');
  // drag the gap to make the first column wider
  await alice.locator('.page-layout').hover();
  const gap = alice.locator('.column-handle').first();
  const gapBox = await gap.boundingBox();
  await alice.mouse.move(gapBox.x + gapBox.width / 2, gapBox.y + gapBox.height / 2);
  await alice.mouse.down();
  await alice.mouse.move(gapBox.x + gapBox.width / 2 + 70, gapBox.y + gapBox.height / 2, { steps: 8 });
  await alice.mouse.up();
  await alice.waitForTimeout(500);
  const resized = await rows(alice);
  assert.ok(resized.first.w > side.first.w + 30 && resized.second.w < side.second.w - 30, 'dragging the gap resizes the columns');
  // the toolbar does the same without dragging: back to full width
  await alice.locator('.bn-editor').getByText('Interview in May.').first().click({ clickCount: 3 });
  await alice.locator('[data-test^="columns"]').click();
  await alice.getByRole('button', { name: 'Full width again' }).click();
  await alice.waitForFunction(() => !document.querySelector('style[data-block-layouts]')?.textContent.includes('span'));
  const back = await rows(alice);
  assert.ok(back.second.y > back.first.y + 10 && back.first.x === back.second.x, 'taking one block out leaves both stacked again');
  console.log('✓ columns: drag a block beside another, resize, stack again, shared live');

  // --- the outline floats over the page (open by default on desktop): toggling it never changes the width of the text ---
  for (const [who, page] of [['editor', alice], ['guest', visitor]]) {
    const width = () => page.evaluate(() => { const r = document.querySelector('.page').getBoundingClientRect(); return `${Math.round(r.left)}:${Math.round(r.width)}`; });
    await page.locator('.outline-float').waitFor();
    assert.equal(await page.locator('.side-panel').count(), 0, `${who}: the outline is not a column`);
    const before = await width();
    await page.getByRole('button', { name: 'Close outline' }).click();
    await page.locator('.outline-float').waitFor({ state: 'detached' });
    assert.equal(await width(), before, `${who}: closing the outline leaves the page exactly where it was`);
    await openPanel(page, 'Outline');
    await page.locator('.outline-float').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await width(), before, `${who}: opening the outline leaves the page exactly where it was`);
    await page.getByRole('button', { name: 'Close outline' }).click();
    assert.equal(await width(), before, `${who}: and closing it again does too`);
  }
  console.log('✓ outline: default open floating card on desktop; the page width never changes');

  // --- history: what it takes up, and a way to clear it ---
  await openPanel(alice, 'History');
  await alice.getByText("This page's history").waitFor();
  await btn(alice, 'Save a version now').click();
  await alice.getByText(/1 version \(/).waitFor();
  alice.once('dialog', (d) => d.accept());
  await btn(alice, 'Clear all history').click();
  await alice.getByText('No versions yet.').waitFor();
  await alice.getByRole('button', { name: 'Close panel' }).click();
  console.log('✓ history panel: usage shown, cleared with one button');

  // if a page's code can't be loaded, say so and offer a reload, rather than a blank screen
  const broken = await alice.context().newPage();
  await broken.route('**/assets/PageView-*.js', (r) => r.abort());
  await broken.goto(alice.url());
  // a page the light reader can show still reads; the message comes when the editor is asked for
  const options = broken.locator('.page-reader [aria-label="Page options"]');
  await Promise.race([options.waitFor(), broken.getByText("This page couldn't be shown").waitFor()]);
  if (await options.count()) await options.click();
  await broken.getByText("This page couldn't be shown").waitFor({ timeout: 15000 });
  await broken.getByRole('button', { name: 'Reload' }).waitFor();
  await broken.close();
  console.log('✓ a page whose code fails to load shows a message and Reload, not a blank screen');


  // --- phone ---
  const phone = await ctx('phone', { ...devices['iPhone 13'] });
  // The phone runs as an older iPhone: without the newest browser features (iOS 16 has none of these), the app, including
  // its PDF viewer, must still load and work. A page that quietly needs one of them fails here before it fails for someone.
  await phone.addInitScript(() => {
    for (const [owner, names] of [
      [Promise, ['withResolvers', 'try']], [Array, ['fromAsync']], [Object, ['groupBy']], [Map, ['groupBy']], [Math, ['sumPrecise']],
      [AbortSignal, ['any']], [URL, ['canParse', 'parse']], [Uint8Array, ['fromBase64', 'fromHex']],
      [Set.prototype, ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom']],
      [Map.prototype, ['getOrInsert', 'getOrInsertComputed']], [Uint8Array.prototype, ['toHex', 'toBase64', 'setFromBase64']],
      [String.prototype, ['isWellFormed', 'toWellFormed']], [globalThis, ['Iterator', 'requestIdleCallback', 'cancelIdleCallback']],
    ]) for (const name of names) try { delete owner[name]; } catch { /* already absent */ }
  });
  await phone.goto(B);
  await phone.getByLabel('Email').fill(bobEmail);
  await phone.getByRole('textbox', { name: 'Password' }).fill('correct horse battery');
  await btn(phone, 'Sign in').click();
  await btn(phone, 'Pages').click();
  await treeRow(phone, 'Roadmap').waitFor();
  await phone.waitForTimeout(300);
  await shot(phone, 'ui-phone-tree');
  await treeRow(phone, 'Roadmap').locator('.tree-title').click();
  await editorHas(phone, 'Ship the beta in March.');
  await phone.waitForFunction(() => [...document.querySelectorAll('.bn-editor img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 10000 });
  await phone.locator('.bn-editor .pdf-reader canvas').first().waitFor({ timeout: 20000 }); // the PDF viewer works too
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');
  const phoneLayout = await phone.evaluate(() => ({
    headerTop: Math.round(document.querySelector('.page-header').getBoundingClientRect().top),
    pdfZoomClipped: [...document.querySelectorAll('.pdf-zoom')].some((el) => el.scrollWidth > el.clientWidth + 1),
  }));
  assert.ok(phoneLayout.headerTop <= 1, `phone page header sits at top of viewport (${phoneLayout.headerTop}px)`);
  assert.equal(phoneLayout.pdfZoomClipped, false, 'PDF zoom and page count are not truncated on phone');
  await phone.waitForTimeout(500);
  await shot(phone, 'ui-phone-page');
  await phone.locator('.page-header .crumb-workspace').waitFor({ state: 'visible', timeout: 5000 });
  await phone.locator('.page-header .crumb-project', { hasText: 'General' }).waitFor({ state: 'visible', timeout: 5000 });
  await phone.locator('.page-header .crumb-project', { hasText: 'General' }).click();
  await phone.getByText('Notes in project', { exact: true }).waitFor({ timeout: 5000 });
  await shot(phone, 'ui-phone-project');
  await phone.locator('.page-header .crumb-workspace').click();
  await phone.getByText('Projects & notes', { exact: true }).waitFor({ timeout: 5000 });
  await phone.locator('.workspace-project-card', { hasText: 'General' }).locator('.workspace-project-note', { hasText: 'Roadmap' }).click();
  await editorHas(phone, 'Ship the beta in March.');
  await phone.locator('.bn-editor .pdf-reader canvas').first().waitFor({ timeout: 20000 });
  assert.equal(await phone.getByRole('dialog').count(), 0, 'phone does not open Outline drawer by default');
  await phone.getByRole('button', { name: 'Page actions' }).click();
  await phone.getByRole('menuitem', { name: 'Highlights' }).click();
  await phone.getByRole('dialog').locator('.comments-panel').waitFor();
  await phone.locator('.title').waitFor();
  const phoneType = await phone.evaluate(() => {
    return {
      title: parseFloat(getComputedStyle(document.querySelector('.title')).fontSize),
      comment: (() => {
        const probe = document.createElement('div');
        probe.className = 'comment-rich';
        document.body.append(probe);
        const size = parseFloat(getComputedStyle(probe).fontSize);
        probe.remove();
        return size;
      })(),
    };
  });
  const phoneHeadingSize = await headingSize(phone, true);
  const phoneDefaultH1Size = await headingSize(phone, false);
  assert.ok(phoneType.title <= 26, `phone page title should stay compact; got ${phoneType.title}px`);
  assert.ok(phoneType.title >= 24, `phone page title should remain readable; got ${phoneType.title}px`);
  assert.equal(phoneHeadingSize, 18, `phone H1 blocks should use Tailwind's compact mobile size; got ${phoneHeadingSize}px`);
  assert.equal(phoneDefaultH1Size, 18, `phone H1 blocks without data-level stay compact; got ${phoneDefaultH1Size}px`);
  assert.ok(phoneType.comment >= 14, `phone comment text should remain readable; got ${phoneType.comment}px`);
  await phone.waitForTimeout(400);
  await shot(phone, 'ui-phone-comments');
  // Safari zooms into fields under 16px, and a toolbar wider than the screen stretches the page.
  const small = await phone.evaluate(() => [...document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]),textarea,select,[contenteditable="true"]')]
    .filter((e) => e.getBoundingClientRect().width > 0 && parseFloat(getComputedStyle(e).fontSize) < 16).map((e) => `${e.tagName}.${e.className}`.slice(0, 50)));
  assert.deepEqual(small, [], 'every field is at least 16px on a phone');
  await phone.getByRole('button', { name: 'Close panel' }).click().catch(() => phone.keyboard.press('Escape'));
  await phone.waitForTimeout(500);
  await enterEdit(phone);
  await phone.locator('.bn-editor').getByText('Ship the beta in March.').first().click({ clickCount: 3 });
  await phone.locator('.bn-formatting-toolbar').waitFor({ timeout: 5000 });
  const bar = await phone.locator('.bn-formatting-toolbar').boundingBox();
  const selBlockBox = await phone.locator('.bn-block-content').filter({ hasText: 'Ship the beta in March.' }).first().boundingBox();
  const selBlockBottom = selBlockBox.y + selBlockBox.height;
  assert.ok(bar.x >= 0 && bar.x + bar.width <= 391, 'the formatting toolbar stays on the screen');
  assert.ok(bar.y >= selBlockBottom - 2, `phone floating toolbar stays below selection (${bar.y} vs ${selBlockBottom}) to avoid iOS callout collision`);
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'selecting text does not widen the page');
  // phone toolbar offers direct 1-tap style switching without needing a dropdown
  await phone.locator('.bn-formatting-toolbar').getByRole('button', { name: 'Heading 2' }).click();
  await phone.waitForFunction(() => [...document.querySelectorAll('.bn-block-content[data-content-type="heading"][data-level="2"]')].some((b) => b.textContent.includes('Ship the beta in March.')));
  await phone.locator('.bn-formatting-toolbar').getByRole('button', { name: 'Paragraph' }).click();
  await phone.waitForFunction(() => [...document.querySelectorAll('.bn-block-content[data-content-type="paragraph"]')].some((b) => b.textContent.includes('Ship the beta in March.')));
  // typing with virtual keyboard open keeps the editing line clear above the docked mobile toolbar
  await phone.setViewportSize({ width: 390, height: 340 });
  await phone.locator('.bn-editor').getByText('Ship the beta in March.').first().tap();
  await phone.locator('.bn-mobile-formatting-toolbar').waitFor({ timeout: 5000 });
  await phone.waitForTimeout(380);
  const mobileBarState = await phone.evaluate(() => {
    const barEl = document.querySelector('.bn-mobile-formatting-toolbar');
    const dismissEl = document.querySelector('.bn-mobile-kb-dismiss');
    const block = [...document.querySelectorAll('.bn-block-content')].find((b) => b.textContent.includes('Ship the beta in March.'));
    if (!barEl || !dismissEl || !block) return null;
    const barRect = barEl.getBoundingClientRect();
    const dismissRect = dismissEl.getBoundingClientRect();
    const blockRect = block.getBoundingClientRect();
    const dismissStyle = getComputedStyle(dismissEl);
    const barBtns = [...document.querySelectorAll('.bn-mobile-formatting-toolbar button')];
    const brokenIcons = barBtns
      .map((b) => {
        const glyph = b.querySelector('svg, .bn-color-icon');
        const gr = glyph?.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return {
          label: b.getAttribute('aria-label') || b.textContent,
          hasGlyph: !!glyph && !!gr && gr.width >= 10 && gr.height >= 10,
          sameColor: cs.color === cs.backgroundColor || (cs.color === 'rgb(255, 255, 255)' && cs.backgroundColor === 'rgb(255, 255, 255)'),
        };
      })
      .filter((x) => !x.hasGlyph || x.sameColor);
    return {
      lineClear: blockRect.bottom <= barRect.top + 1,
      belowHeader: blockRect.top >= (document.querySelector('.page-header')?.getBoundingClientRect().bottom ?? 0) - 1,
      compactHeight: barRect.height <= 52,
      dismissInsideViewport: dismissRect.right <= window.innerWidth + 1 && dismissRect.left >= 0,
      dismissVisible: dismissStyle.color !== dismissStyle.backgroundColor && dismissStyle.color !== 'rgb(255, 255, 255)',
      brokenIconCount: brokenIcons.length,
    };
  });
  assert.deepEqual(mobileBarState, { lineClear: true, belowHeader: true, compactHeight: true, dismissInsideViewport: true, dismissVisible: true, brokenIconCount: 0 }, 'docked mobile formatting toolbar stays compact, every icon renders with contrast, and bar stays below the editing line');
  // Quick edit tools inside the keyboard-docked mobile bar must stay reachable above the keyboard and mutate the doc.
  const mobileBar = phone.locator('.bn-mobile-formatting-toolbar');
  await mobileBar.locator('[data-test^="columns"]').click();
  await phone.getByRole('button', { name: 'Move down' }).waitFor({ timeout: 5000 });
  const columnsAboveBar = await phone.evaluate(() => {
    const bar = document.querySelector('.bn-mobile-formatting-toolbar')?.getBoundingClientRect();
    const dd = document.querySelector('.mantine-Popover-dropdown')?.getBoundingClientRect();
    return !!bar && !!dd && dd.bottom <= bar.top + 8 && dd.top >= 0;
  });
  assert.ok(columnsAboveBar, 'mobile columns popover opens above the docked toolbar, not behind the keyboard');
  await phone.getByRole('button', { name: 'Move down' }).click();
  await mobileBar.locator('[data-test^="columns"]').click();
  await phone.getByRole('button', { name: 'Move up' }).click();
  await mobileBar.locator('[data-test="colors"]').click();
  await phone.locator('.bn-color-picker-dropdown').waitFor({ timeout: 5000 });
  const colorsAboveBar = await phone.evaluate(() => {
    const bar = document.querySelector('.bn-mobile-formatting-toolbar')?.getBoundingClientRect();
    const dd = document.querySelector('.bn-color-picker-dropdown')?.getBoundingClientRect();
    return !!bar && !!dd && dd.bottom <= bar.top + 8 && dd.top >= 0;
  });
  assert.ok(colorsAboveBar, 'mobile color picker opens above the docked toolbar, not behind the keyboard');
  await mobileBar.locator('[data-test="colors"]').click();
  await phone.locator('.bn-editor').getByText('Ship the beta in March.').first().click({ clickCount: 3 });
  await mobileBar.waitFor({ timeout: 5000 });
  await mobileBar.getByRole('button', { name: 'Highlight' }).click();
  await phone.locator('.bn-editor [data-style-type="backgroundColor"][data-value="yellow"]').first().waitFor({ timeout: 5000 });
  await mobileBar.getByRole('button', { name: 'Clear formatting' }).click();
  await phone.waitForFunction(() => document.querySelectorAll('.bn-editor [data-style-type="backgroundColor"][data-value="yellow"]').length === 0);
  await mobileBar.getByRole('button', { name: 'Insert link' }).click();
  const linkDlg = phone.getByRole('dialog', { name: 'Link' });
  await linkDlg.waitFor({ timeout: 5000 });
  await linkDlg.getByLabel('URL').fill('https://example.com/mobile');
  await linkDlg.getByRole('button', { name: 'Apply' }).click();
  await phone.locator('.bn-editor a[href="https://example.com/mobile"]').waitFor({ timeout: 5000 });
  await phone.locator('.bn-editor a[href="https://example.com/mobile"]').click({ clickCount: 3 });
  await mobileBar.getByRole('button', { name: 'Insert link' }).click();
  await linkDlg.waitFor({ timeout: 5000 });
  await linkDlg.getByRole('button', { name: 'Remove' }).click();
  await phone.waitForFunction(() => !document.querySelector('.bn-editor a[href="https://example.com/mobile"]'));
  await phone.locator('.bn-editor').getByText('Ship the beta in March.').first().click();
  await mobileBar.getByRole('button', { name: 'Hide keyboard' }).click();
  await phone.locator('.bn-mobile-formatting-toolbar').waitFor({ state: 'detached', timeout: 5000 });
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.waitForTimeout(450);
  await phone.locator('.bn-mobile-formatting-toolbar').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
  const waitPositionedFloatingBar = async () => {
    await phone.waitForFunction(() => {
      const r = document.querySelector('.bn-formatting-toolbar')?.getBoundingClientRect();
      return !!r && r.height > 0 && r.top > 60;
    }, null, { timeout: 5000 });
    await phone.waitForTimeout(150);
  };
  await phone.locator('.bn-editor').getByText('Ship the beta in March.').first().click({ clickCount: 3 });
  await waitPositionedFloatingBar();
  // columns can be made and undone on a phone too: they stack, with a bar marking the group
  const preColDiag = await phone.evaluate(() => {
    const col = document.querySelector('[data-test^="columns"]');
    const bar = document.querySelector('.bn-formatting-toolbar');
    const act = document.activeElement;
    return {
      colRect: col?.getBoundingClientRect() ?? null,
      barRect: bar?.getBoundingClientRect() ?? null,
      barScroll: bar ? { sw: bar.scrollWidth, cw: bar.clientWidth, sl: bar.scrollLeft } : null,
      buttons: [...document.querySelectorAll('.bn-formatting-toolbar button')].map((b) => b.getAttribute('aria-label') || b.textContent),
      match48: window.matchMedia('(max-width: 48em)').matches,
      iw: window.innerWidth,
      activeTag: act?.tagName + '.' + act?.className,
      sel: window.getSelection()?.toString() ?? '',
    };
  });
  await phone.locator('[data-test^="columns"]').click();
  try {
    await phone.getByRole('button', { name: 'Beside the block below' }).click();
  } catch (err) {
    const postColDiag = await phone.evaluate(() => ({
      barCount: document.querySelectorAll('.bn-formatting-toolbar').length,
      popCount: document.querySelectorAll('.mantine-Popover-dropdown').length,
      colPressed: document.querySelector('[data-test^="columns"]')?.getAttribute('aria-pressed'),
      activeTag: document.activeElement?.tagName + '.' + document.activeElement?.className,
      sel: window.getSelection()?.toString() ?? '',
    }));
    console.error('PHONE COLUMNS DIAG:', JSON.stringify({ preColDiag, postColDiag }));
    throw err;
  }
  await phone.waitForFunction(() => [...document.querySelectorAll('.page .bn-editor > .bn-block-group > .bn-block-outer')].some((o) => getComputedStyle(o).borderLeftWidth === '3px'));
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'columns do not widen the phone page');
  await phone.locator('.bn-editor').getByText('Ship the beta in March.').first().click({ clickCount: 3 }); // moving a block drops the selection
  await waitPositionedFloatingBar();
  await phone.locator('[data-test^="columns"]').click();
  await phone.getByRole('button', { name: 'Full width again' }).click();
  await phone.waitForFunction(() => ![...document.querySelectorAll('.page .bn-editor > .bn-block-group > .bn-block-outer')].some((o) => getComputedStyle(o).borderLeftWidth === '3px'));
  console.log('✓ phone: drawer navigation, page with media, panels as bottom sheets, fields 16px, toolbar fits, columns editable');

  // --- selected text can become a shared note anchored to a paper passage ---
  await newPage(alice, 'General');
  await alice.fill('.title', 'Trial paper');
  await alice.locator('.bn-editor').click();
  await alice.keyboard.type('A randomized trial found a modest benefit at 12 weeks.');
  await editorHas(alice, 'modest benefit');
  await btn(alice, 'Page layout').click();
  await alice.getByText('Article', { exact: true }).click();
  await alice.locator('.page-bar').getByText('Read', { exact: true }).click();
  await alice.locator('.bn-editor').getByText('A randomized trial found a modest benefit at 12 weeks.').dblclick();
  await btn(alice, 'Take note').click();
  await alice.locator('.side-panel .composer-note-label').getByText('Shared note · anchored to this passage').waitFor();
  await alice.locator('.side-panel .composer .comment-editor .bn-editor').click();
  await alice.keyboard.type('Shared note: verify the subgroup analysis. #methods');
  await submitTwice(alice, btn(alice, 'Save note'));
  await alice.getByText('Shared note: verify the subgroup analysis. #methods', { exact: true }).waitFor();
  await bob.goto(alice.url());
  await openPanel(bob, 'Highlights');
  await bob.locator('.side-panel').getByText('Shared note: verify the subgroup analysis. #methods', { exact: true }).waitFor();
  console.log('✓ research paper: selected text becomes an anchored shared note visible to a collaborator');

  // --- search can target annotations and the workspace graph includes their tagged relationships ---
  await nav(alice).getByText('Comments', { exact: true }).click();
  await nav(alice).locator('input[placeholder^="Search comments"]').fill('subgroup analysis');
  await alice.locator('.hit-annotation').filter({ hasText: 'Passage note' }).waitFor();
  await alice.locator('.hit-annotation').filter({ hasText: 'Passage note' }).click();
  await alice.waitForURL((u) => !!u.searchParams.get('comment'));
  await alice.locator('.side-panel .dthread').waitFor();
  await btn(alice, 'Open knowledge graph').click();
  await alice.locator('.graph-canvas svg').waitFor();
  await alice.locator('.graph-node.article').first().waitFor();
  await alice.locator('.graph-node.comment').first().waitFor();
  assert.equal(await alice.locator('.graph-node.comment').count(), 1, 'only highlighted comments with keywords appear');
  await alice.locator('.graph-node.discussion').first().waitFor();
  await alice.locator('.graph-node.keyword', { hasText: '#methods' }).waitFor();
  await alice.locator('.graph-node.keyword', { hasText: '#plan' }).waitFor();
  await alice.locator('.graph-edge.annotates').first().waitFor({ state: 'attached' });
  await alice.locator('.graph-edge.tagged').first().waitFor({ state: 'attached' });
  await alice.getByText('Articles', { exact: true }).click();
  assert.equal(await alice.locator('.graph-node.article').count(), 0, 'article nodes can be filtered out');
  assert.ok(await alice.locator('.graph-node.comment').count() > 0, 'other node types remain visible');
  await alice.getByText('Annotations', { exact: true }).click();
  assert.equal(await alice.locator('.graph-edge.annotates').count(), 0, 'annotation links can be filtered out');
  await alice.getByRole('button', { name: 'Reset filters' }).click();
  assert.ok(await alice.locator('.graph-node.article').count() > 0, 'reset restores all node types');
  assert.ok(await alice.locator('.graph-edge.annotates').count() > 0, 'reset restores all link types');
  await alice.keyboard.press('Escape');
  await alice.getByRole('heading', { name: 'Workspace knowledge graph' }).waitFor({ state: 'hidden' });
  await alice.getByRole('button', { name: 'Exit search' }).click();
  console.log('✓ search finds passage notes; graph connects articles, notes, discussions and #tags');

  // --- Obsidian-style [./note.md] citation & resizable side panel persisted in browser cache ---
  await newPage(alice, 'General');
  await alice.locator('.bn-editor').waitFor();
  await alice.fill('.title', 'Cited Companion');
  await alice.locator('.page-updated').waitFor();
  await alice.locator('.bn-editor').click();
  await alice.keyboard.type('Reference [./Roadmap');
  await alice.getByText('[./Roadmap.md]').first().click();
  await alice.locator('.bn-editor a[href*="/p/"]', { hasText: '[./Roadmap.md]' }).waitFor();
  await openPanel(alice, 'Highlights');
  await alice.locator('.side-panel-resizer').waitFor();
  const resizerBox = await alice.locator('.side-panel-resizer').boundingBox();
  await alice.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + 80);
  await alice.mouse.down();
  await alice.mouse.move(resizerBox.x - 80, resizerBox.y + 80);
  await alice.mouse.up();
  const cachedWidth = await alice.evaluate(() => Number(localStorage.getItem('cloud-doc-side-panel-width')));
  assert.ok(cachedWidth > 400, `side panel width is cached after dragging (${cachedWidth})`);
  await openPanel(alice, 'Highlights');
  console.log('✓ [./note.md] citations work in editor and resizable side panel width persists');

  // a second workspace, made from the workspace menu: lands in it, with no error about it not existing
  await alice.locator('.ws-switch').click();
  await alice.getByRole('menuitem', { name: 'New workspace' }).click();
  await alice.getByRole('dialog').getByLabel('Workspace name').fill('Second space');
  await alice.getByRole('dialog').getByRole('button', { name: 'Create', exact: true }).click();
  await alice.locator('.ws-switch').getByText(/Second space/).waitFor({ timeout: 10000 });
  await alice.waitForTimeout(1500);
  assert.equal(await alice.getByText("That workspace doesn't exist").count(), 0, 'no "workspace doesn\'t exist" error after creating one');
  assert.match(alice.url(), /\/w\//);
  assert.ok((await alice.locator('.ws-switch').textContent()).includes('Second space'), 'and it opens the new workspace, not the old one');
  console.log('✓ a new workspace opens without an error');

  // --- open registration for a playground: the admin's switch, then a newcomer signing up ---
  await userMenu(alice, 'Admin');
  await alice.getByRole('tab', { name: 'Settings' }).click();
  await alice.getByRole('combobox', { name: 'Playground workspace' }).click();
  await alice.getByRole('option').first().click();
  await alice.locator('input[role="switch"]:not([disabled])').first().waitFor({ state: 'attached' }); // enabled once the workspace is saved
  await alice.getByRole('switch', { name: /Open registration/ }).click({ force: true }); // it changes once the server has saved
  await alice.getByText('Sign-up is open').waitFor();
  await alice.keyboard.press('Escape');
  const newcomer = await ctx('newcomer');
  await newcomer.goto(B);
  await newcomer.getByRole('button', { name: 'Create an account' }).click();
  await newcomer.getByRole('heading', { name: 'Join the playground' }).waitFor();
  await newcomer.getByLabel('Email').fill(`pat-${run}@example.com`);
  await newcomer.getByLabel(/^Name/).fill('Pat');
  await newcomer.getByRole('textbox', { name: 'Password' }).fill('correct horse battery');
  await btn(newcomer, 'Create account').click();
  await newcomer.locator('.ws-switch').waitFor();
  await newcomer.locator('.ws-switch').click();
  assert.equal(await newcomer.getByRole('menuitem', { name: 'New workspace' }).count(), 0, 'a playground account cannot make workspaces');
  await newcomer.keyboard.press('Escape');
  await nav(newcomer).getByText('General', { exact: true }).waitFor();
  assert.equal(await newcomer.getByRole('button', { name: 'New project' }).count(), 0, 'a playground account cannot create projects');
  await userMenu(alice, 'Admin');
  await alice.getByRole('tab', { name: 'Settings' }).click();
  await alice.getByRole('switch', { name: /Open registration/ }).click({ force: true });
  await alice.getByText('Sign-up is open').waitFor({ state: 'detached' });
  await alice.keyboard.press('Escape');
  const closed = await ctx('closed');
  await closed.goto(B);
  await closed.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.equal(await closed.getByRole('button', { name: 'Create an account' }).count(), 0, 'closed again');
  console.log('✓ open registration: switch in the admin panel, a newcomer joins as a member, closed again');

  // the sign-in page loads little code, and a server that doesn't answer shows a way to retry, not a spinner for ever
  const fresh = await ctx('fresh');
  let jsBytes = 0;
  const pending = [];
  fresh.on('response', (r) => { if (/\.js(\?|$)/.test(r.url())) pending.push(r.body().then((b) => (jsBytes += b.length), () => undefined)); });
  await fresh.goto(B);
  await fresh.getByRole('heading', { name: 'Sign in' }).waitFor();
  await Promise.all(pending);
  assert.ok(jsBytes < 700 * 1024, `the sign-in page loads under 700 KB of script (got ${Math.round(jsBytes / 1024)} KB): the editor, PDF and math code load later`);
  const flaky = await ctx('flaky');
  await flaky.route('**/api/me', (r) => r.abort());
  await flaky.goto(B);
  await flaky.getByText("Can't reach Cloud Doc").waitFor();
  await flaky.unroute('**/api/me');
  await flaky.getByRole('button', { name: 'Try again' }).click();
  await flaky.getByRole('heading', { name: 'Sign in' }).waitFor();
  console.log(`✓ sign-in page: ${Math.round(jsBytes / 1024)} KB of script; an unreachable server shows a retry`);

  // recovery mode last: it ends the admin's other sessions
  if (process.env.RECOVERY_SECRET) {
    await stranger.getByRole('button', { name: /use recovery mode/ }).click();
    await stranger.getByLabel('Recovery secret').fill(process.env.RECOVERY_SECRET);
    await stranger.getByLabel(/Admin email/).fill(aliceEmail);
    await stranger.getByLabel('New password').fill('recovered password 1');
    await btn(stranger, 'Reset password and sign in').click();
    await stranger.locator('.ws-switch').waitFor();
    console.log('✓ sign-in page: recovery mode resets the admin password and signs in');
  }

  // --- custom user avatar in profile settings and sidebar ---
  await userMenu(alice, 'Settings and storage');
  const avatarChooser = alice.waitForEvent('filechooser');
  await btn(alice, 'Upload photo').click();
  await (await avatarChooser).setFiles(`${SHOTS}/diagram.png`);
  await alice.getByText('Avatar updated').waitFor();
  await alice.waitForFunction(() => !!document.querySelector('.me-button img[src*="/api/users/"]'));
  await btn(alice, 'Remove').click();
  await alice.getByText('Avatar removed').waitFor();
  await alice.waitForFunction(() => !document.querySelector('.me-button img'));
  await alice.keyboard.press('Escape');
  console.log('✓ custom user avatar uploads, renders in sidebar, and removes cleanly');

  // --- quick menu Copy to… and Move to… across workspaces (including attached images/files) ---
  await alice.locator('.ws-switch').click();
  await alice.getByRole('menuitem').first().click();
  await nav(alice).getByText('Roadmap').waitFor();
  await newPage(alice, 'General');
  await alice.locator('.bn-editor').waitFor();
  await alice.fill('.title', 'Transfer Note');
  await alice.waitForTimeout(700);
  await treeRow(alice, 'Transfer Note').hover();
  await alice.getByRole('button', { name: 'Actions for Transfer Note' }).click();
  const imgChooser = alice.waitForEvent('filechooser');
  await alice.getByRole('menuitem', { name: 'Upload file…' }).click();
  await (await imgChooser).setFiles(`${SHOTS}/diagram.png`);
  await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
  const srcImgSrc = await alice.locator('.bn-editor img').first().getAttribute('src');
  await treeRow(alice, 'Transfer Note').hover();
  await alice.getByRole('button', { name: 'Actions for Transfer Note' }).click();
  await alice.getByRole('menuitem', { name: 'Copy to…' }).click();
  const copyDlg = alice.getByRole('dialog');
  await copyDlg.getByLabel('Workspace').click();
  await alice.getByRole('option', { name: /Second space/ }).click();
  await copyDlg.getByRole('button', { name: 'Copy', exact: true }).click();
  await alice.locator('.ws-switch').getByText(/Second space/).waitFor({ timeout: 10000 });
  await nav(alice).getByText('Transfer Note', { exact: true }).waitFor();
  await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
  const copiedImgSrc = await alice.locator('.bn-editor img').first().getAttribute('src');
  assert.notEqual(copiedImgSrc, srcImgSrc, 'cross-workspace copy rewrites embedded image URL to cloned file');
  await treeRow(alice, 'Transfer Note').hover();
  await alice.getByRole('button', { name: 'Actions for Transfer Note' }).click();
  await alice.getByRole('menuitem', { name: 'Move to…' }).click();
  const moveDlg = alice.getByRole('dialog');
  await moveDlg.getByLabel('Workspace').click();
  await alice.getByRole('option', { name: /Acme/ }).click();
  await moveDlg.getByRole('button', { name: 'Move', exact: true }).click();
  await alice.locator('.ws-switch').getByText(/Acme/).waitFor({ timeout: 10000 });
  await nav(alice).getByText('Transfer Note', { exact: true }).nth(1).waitFor();
  assert.equal(await nav(alice).getByText('Transfer Note', { exact: true }).count(), 2, 'moved copy joins original article in target workspace');
  await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
  // Link operation alongside Copy and Move: create a shortcut to Transfer Note and remove only the link
  await treeRow(alice, 'Transfer Note').first().hover();
  await alice.getByRole('button', { name: 'Actions for Transfer Note' }).first().click();
  await alice.getByRole('menuitem', { name: 'Link to…' }).click();
  const linkTransferDlg = alice.getByRole('dialog');
  await linkTransferDlg.getByRole('button', { name: 'Link', exact: true }).click();
  await nav(alice).locator('.tree-row .tree-link-badge').first().waitFor({ timeout: 8000 });
  const linkedRow = nav(alice).locator('.tree-row:has(.tree-link-badge)').first();
  await linkedRow.hover();
  await linkedRow.getByRole('button', { name: 'Actions for Transfer Note' }).click();
  await alice.getByRole('menuitem', { name: 'Remove link' }).click();
  await btn(alice.getByRole('dialog'), 'Remove link').click();
  await nav(alice).locator('.tree-row .tree-link-badge').waitFor({ state: 'detached', timeout: 8000 });
  assert.equal(await nav(alice).getByText('Transfer Note', { exact: true }).count(), 2, 'removing link leaves original articles intact');
  // Non-image / non-PDF attached files render as a downloadable link block
  fs.writeFileSync(`${SHOTS}/release-notes.txt`, 'Release checklist v1');
  await treeRow(alice, 'Transfer Note').first().hover();
  await alice.getByRole('button', { name: 'Actions for Transfer Note' }).first().click();
  const txtChooser = alice.waitForEvent('filechooser');
  await alice.getByRole('menuitem', { name: 'Upload file…' }).click();
  await (await txtChooser).setFiles(`${SHOTS}/release-notes.txt`);
  const fileCard = alice.locator('.file-download-card', { hasText: 'release-notes.txt' }).first();
  await fileCard.waitFor({ timeout: 10000 });
  const dlHref = await fileCard.getAttribute('href');
  assert.match(dlHref ?? '', /download=1/, 'attached non-image/non-PDF file exposes a direct download link');
  console.log('✓ quick menu copies, moves, and links articles; non-renderable attachments show as download links');

  // --- edit toolbar z-index/clearance, extra tools, comment on image, and remote URL download ---
  const remoteSrv = require('node:http').createServer((req, res) => {
    const buf = fs.readFileSync(req.url === '/remote-diagram.png' ? `${SHOTS}/diagram.png` : `${SHOTS}/checklist.pdf`);
    res.writeHead(200, {
      'content-type': req.url === '/remote-diagram.png' ? 'image/png' : 'application/pdf',
      'content-length': buf.byteLength,
    });
    res.end(buf);
  });
  await new Promise((r) => remoteSrv.listen(0, '127.0.0.1', r));
  const remotePort = remoteSrv.address().port;
  try {
    // 1. Desktop quick-edit bar is always available while editing (without selecting text) and works for style, columns, and link insertion
    await enterEdit(alice);
    await alice.locator('.bn-editor p').first().click();
    await alice.keyboard.type('Toolbar check line');
    const quickBar = alice.locator('.quick-edit-bar');
    await quickBar.waitFor({ timeout: 5000 });
    const brokenDesktopIcons = await alice.evaluate(() => [...document.querySelectorAll('.quick-edit-bar button')]
      .map((b) => {
        const glyph = b.querySelector('svg, .bn-color-icon');
        const gr = glyph?.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return {
          label: b.getAttribute('aria-label') || b.textContent,
          hasGlyph: !!glyph && !!gr && gr.width >= 10 && gr.height >= 10,
          sameColor: cs.color === cs.backgroundColor,
        };
      })
      .filter((x) => !x.hasGlyph || x.sameColor));
    assert.deepEqual(brokenDesktopIcons, [], 'every laptop quick-edit icon has a visible glyph and contrast');
    await quickBar.getByRole('button', { name: 'Heading 2' }).click();
    await alice.waitForFunction(() => [...document.querySelectorAll('.bn-block-content[data-content-type="heading"][data-level="2"]')].some((b) => b.textContent.includes('Toolbar check line')), null, { timeout: 5000 });
    await quickBar.getByRole('button', { name: 'Paragraph' }).click();
    await alice.waitForFunction(() => ![...document.querySelectorAll('.bn-block-content[data-content-type="heading"]')].some((b) => b.textContent.includes('Toolbar check line')), null, { timeout: 5000 });
    await quickBar.locator('[data-test="quick-columns"]').click();
    await alice.getByRole('button', { name: 'Move down' }).waitFor({ timeout: 5000 });
    const desktopColsAbove = await alice.evaluate(() => {
      const bar = document.querySelector('.quick-edit-bar')?.getBoundingClientRect();
      const dd = document.querySelector('.mantine-Popover-dropdown')?.getBoundingClientRect();
      return !!bar && !!dd && dd.bottom <= bar.top + 8;
    });
    assert.ok(desktopColsAbove, 'desktop quick-edit columns popover opens above the bottom dock');
    await alice.getByRole('button', { name: 'Move down' }).click();
    await quickBar.locator('[data-test="quick-columns"]').click();
    await alice.getByRole('button', { name: 'Move up' }).click();
    await quickBar.getByRole('button', { name: 'Insert link' }).click();
    const desktopLinkDlg = alice.getByRole('dialog', { name: 'Link' });
    await desktopLinkDlg.waitFor({ timeout: 5000 });
    await desktopLinkDlg.getByLabel('URL').fill('https://example.com/desktop-quick');
    await desktopLinkDlg.getByLabel('Text').fill('QuickDocs');
    await desktopLinkDlg.getByRole('button', { name: 'Apply' }).click();
    await alice.locator('.bn-editor a[href="https://example.com/desktop-quick"]').waitFor({ timeout: 5000 });
    // Also check floating toolbar sits above left sidebar (z-index > navbar) and exposes tools when text is selected
    await alice.locator('.bn-editor').getByText('Toolbar check line').dblclick();
    const editBar = alice.locator('.bn-formatting-toolbar');
    await editBar.waitFor({ timeout: 5000 });
    const barZ = await editBar.evaluate((el) => Number(getComputedStyle(el.closest('[style*="z-index"]') || el).zIndex || 0));
    const navZ = await alice.locator('.navbar').evaluate((el) => Number(getComputedStyle(el).zIndex || 0));
    assert.ok(barZ > navZ, `edit toolbar z-index (${barZ}) exceeds navbar (${navZ})`);
    for (const label of ['Code', 'Highlight', 'Inline LaTeX', 'Clear formatting', 'Duplicate block']) {
      await editBar.getByRole('button', { name: label }).waitFor();
    }

    // 2. Remote URL download via Files panel "From URL"
    await openPanel(alice, 'Files');
    await alice.getByRole('button', { name: 'From URL' }).click();
    await alice.getByLabel('Remote file URL').fill(`http://127.0.0.1:${remotePort}/remote-diagram.png`);
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await alice.locator('.side-panel').getByText('remote-diagram.png').waitFor({ timeout: 10000 });
    await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor img')].some((i) => i.src.includes('remote-diagram.png') && i.complete && i.naturalWidth > 0), null, { timeout: 10000 });

    // 3. Comment on image in Edit mode and Read mode
    const imgLoc = alice.locator('.bn-editor img').last();
    await imgLoc.scrollIntoViewIfNeeded();
    await imgLoc.click();
    await editBar.waitFor({ timeout: 5000 });
    await editBar.getByRole('button', { name: 'Comment' }).click();
    await alice.locator('.side-panel .composer .comment-editor .bn-editor').click();
    await alice.keyboard.type('Check diagram resolution');
    await submitTwice(alice, alice.locator('.side-panel').getByRole('button', { name: 'Save note', exact: true }));
    await alice.getByText('Check diagram resolution').waitFor({ timeout: 8000 });
    const quoteClamp = await alice.locator('.thread-quote').first().evaluate((el) => getComputedStyle(el).webkitLineClamp);
    assert.equal(quoteClamp, 'none', 'comment card shows full quotation without line clamping');
    await alice.locator('.editor-comment-highlight-overlay.is-image').first().waitFor({ timeout: 8000 });
    await shot(alice, 'ui-image-comment');

    // Read mode click on image triggers SelectionComment toolbar
    await alice.locator('.page-bar').getByText('Read', { exact: true }).click();
    await alice.locator('.bn-editor img').last().click();
    await alice.locator('.selection-comment').getByRole('button', { name: 'Take note' }).waitFor({ timeout: 5000 });
    await alice.locator('.page-bar').getByText('Edit', { exact: true }).click();

    // 4. Code block hover contrast + link conversion + Markdown edit modal
    await alice.getByRole('button', { name: 'Edit Markdown' }).click();
    const mdDlg = alice.getByRole('dialog', { name: 'Edit Markdown' });
    await mdDlg.waitFor();
    const mdBox = mdDlg.getByLabel('Markdown source');
    const existingMd = await mdBox.inputValue();
    await mdBox.fill(`${existingMd}\n\nDocs link: [Release Docs](https://example.com/docs)`);
    await mdDlg.getByText('Preview', { exact: true }).click();
    await mdDlg.locator('.comment-link', { hasText: 'Release Docs' }).waitFor();
    await mdDlg.getByRole('button', { name: 'Apply to page' }).click();
    await editorHas(alice, 'Release Docs');

    // Turn the linked line into a Code Block and verify link converts to `[Release Docs](https://example.com/docs)` and stays visible on hover
    await alice.locator('.bn-editor').getByText('Docs link:').first().click({ position: { x: 8, y: 10 } });
    await alice.keyboard.press('Home');
    // The selection ends in a link: the link popup must not open over this toolbar.
    await alice.keyboard.press('Shift+End');
    await editBar.waitFor({ timeout: 5000 });
    await editBar.locator('button').first().click();
    await alice.getByRole('menuitem', { name: 'Code Block' }).click();
    await alice.waitForFunction(() => [...document.querySelectorAll('.bn-block-content[data-content-type="codeBlock"]')].some((b) => b.textContent.includes('[Release Docs](https://example.com/docs)')), null, { timeout: 5000 });
    const codeBlock = alice.locator('.bn-block-content[data-content-type="codeBlock"]').first();
    await codeBlock.hover();
    const codeBgLight = await codeBlock.evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(codeBgLight, 'rgb(246, 248, 250)', `light theme code block uses light background; got ${codeBgLight}`);
    await codeBlock.locator('select').selectOption('typescript');
    await codeBlock.locator('pre code').click();
    await alice.keyboard.press('ArrowDown');
    await alice.keyboard.press('End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('const answer: number = 42;');
    await codeBlock.locator('span.shiki', { hasText: 'const' }).waitFor({ timeout: 5000 });
    await alice.getByRole('button', { name: 'Theme', exact: true }).first().click();
    await alice.getByRole('menuitem', { name: 'Dark', exact: true }).click();
    const codeBgDark = await codeBlock.evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(codeBgDark, 'rgb(22, 27, 34)', `dark theme code block switches to dark background; got ${codeBgDark}`);
    await alice.getByRole('button', { name: 'Theme', exact: true }).first().click();
    await alice.getByRole('menuitem', { name: 'Light', exact: true }).click();
    // Changing language works after Read->Edit toggle and after full page reload
    await alice.locator('.page-bar').getByText('Read', { exact: true }).click();
    assert.equal(await codeBlock.locator('select').isDisabled(), true, 'code language selector is disabled in Read mode');
    await alice.locator('.page-bar').getByText('Edit', { exact: true }).click();
    assert.equal(await codeBlock.locator('select').isDisabled(), false, 'code language selector re-enables when returning to Edit mode');
    await codeBlock.locator('select').selectOption('python');
    assert.equal(await codeBlock.locator('select').inputValue(), 'python', 'code language changes after Read->Edit');
    await alice.reload();
    await alice.locator('.bn-editor .bn-block-content[data-content-type="codeBlock"]').first().waitFor({ timeout: 10000 });
    const reloadedCode = alice.locator('.bn-block-content[data-content-type="codeBlock"]').first();
    assert.equal(await reloadedCode.locator('select').isDisabled(), true, 'reloaded page starts in Read mode with code language selector disabled');
    await enterEdit(alice);
    await alice.waitForFunction(() => {
      const sel = document.querySelector('.bn-block-content[data-content-type="codeBlock"] select');
      return !!sel && !sel.disabled;
    }, null, { timeout: 10000 });
    await reloadedCode.locator('select').selectOption('typescript');
    await reloadedCode.locator('span.shiki', { hasText: 'const' }).waitFor({ timeout: 5000 });
    for (const lang of ['c', 'cpp', 'python', 'xml', 'yaml']) {
      await reloadedCode.locator('select').selectOption(lang);
      assert.equal(await reloadedCode.locator('select').inputValue(), lang, `code language option ${lang} selectable`);
    }
    await reloadedCode.locator('select').selectOption('cpp');
    await reloadedCode.locator('pre code').click();
    await alice.keyboard.press('End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('#include <vector>');
    await reloadedCode.locator('span.shiki', { hasText: '#include' }).waitFor({ timeout: 5000 });
    await reloadedCode.getByRole('button', { name: 'Copy code' }).click();
    await reloadedCode.locator('.code-copy-btn.is-copied').waitFor({ timeout: 5000 });
    const copiedCode = await alice.evaluate(() => navigator.clipboard.readText());
    assert.ok(copiedCode.includes('#include <vector>'), `code copy button writes code to clipboard; got ${copiedCode}`);

    // 4b. Google AI Mode Markdown + LaTeX paste & dedicated Markdown editor mode
    await alice.locator('.bn-editor').getByText('Toolbar check line').first().click();
    await alice.keyboard.press('End');
    await alice.keyboard.press('Enter');
    await alice.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData(
        'text/plain',
        '### AI Summary\n\nRelativity says \\(E = mc^2\\).\n\n\\[\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n\\]'
      );
      document.querySelector('.page .bn-editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await alice.locator('.bn-editor .latex-inline .katex').first().waitFor({ timeout: 5000 });
    await alice.locator('.bn-editor .latex-block .katex').first().waitFor({ timeout: 5000 });
    const pastedLatexSrc = await alice.locator('.bn-editor .latex-block textarea').first().inputValue();
    assert.ok(pastedLatexSrc.includes('\\frac{1}{3}'), `display LaTeX block parsed from Google AI Mode \\[...\\]; got ${pastedLatexSrc}`);

    // Also test KaTeX HTML clipboard paste extracts TeX cleanly
    await alice.locator('.bn-editor .latex-block').first().click({ position: { x: 4, y: 4 } });
    await alice.keyboard.press('Enter');
    await alice.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData(
        'text/html',
        '<p>Quadratic equation <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">ax^2+bx+c=0</annotation></semantics></math></span><span class="katex-html">gibberish</span></span> done.</p>'
      );
      document.querySelector('.page .bn-editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor .latex-inline input')].some((i) => i.value === 'ax^2+bx+c=0'), null, { timeout: 5000 });

    // Switch to first-class Markdown Mode -> verify split preview renders math -> edit table + divider + tasks + nested lists + quote -> switch back to Edit -> reopen Markdown to confirm table round-trips cleanly
    await alice.locator('.page-bar').getByText('Markdown', { exact: true }).click();
    const mdModeBox = alice.getByLabel('Markdown mode editor');
    await mdModeBox.waitFor({ timeout: 5000 });
    await alice.locator('.markdown-mode-preview .katex').first().waitFor({ timeout: 5000 });
    const curMdText = await mdModeBox.inputValue();
    await mdModeBox.fill(
      `${curMdText}\n\n$$\n\\alpha + \\beta = \\gamma\n$$\n\n#### Section Four\n\n---\n\n> Quoted note\n\n- [x] Done task\n- Outer item\n  - Inner item\n\n| Metric | Formula |\n| --- | --- |\n| Energy | $E = mc^2$ |`
    );
    await alice.locator('.markdown-mode-preview table.comment-table').first().waitFor({ timeout: 5000 });
    await alice.locator('.markdown-mode-preview hr.comment-hr').first().waitFor({ timeout: 5000 });
    await alice.locator('.page-bar').getByText('Edit', { exact: true }).click();
    await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor .latex-block textarea')].some((t) => t.value.includes('\\alpha + \\beta = \\gamma')), null, { timeout: 5000 });
    await alice.locator('.bn-editor .bn-block-content[data-content-type="table"] .latex-inline .katex').first().waitFor({ timeout: 5000 });
    await alice.locator('.bn-editor .bn-block-content[data-content-type="divider"]').first().waitFor({ timeout: 5000 });
    await alice.locator('.page-bar').getByText('Markdown', { exact: true }).click();
    const roundTrippedMd = await mdModeBox.inputValue();
    assert.ok(roundTrippedMd.includes('| Metric | Formula |\n| --- | --- |\n| Energy | $E = mc^2$ |'), `table rows stay contiguous without blank lines; got:\n${roundTrippedMd}`);
    assert.ok(roundTrippedMd.includes('---'), 'divider preserved in Markdown export');
    assert.ok(roundTrippedMd.includes('> Quoted note'), 'blockquote preserved in Markdown export');
    assert.ok(roundTrippedMd.includes('- [x] Done task'), 'checklist item preserved in Markdown export');
    await alice.locator('.page-bar').getByText('Edit', { exact: true }).click();
    await alice.locator('.bn-editor .bn-block-content[data-content-type="table"]').first().waitFor({ timeout: 5000 });

    // 5. Pasting HTML <table> containing <img> (e.g. GitHub README screenshot table) preserves images
    await alice.locator('.bn-editor').getByText('Toolbar check line').first().click();
    await alice.keyboard.press('End');
    await alice.keyboard.press('Enter');
    await alice.evaluate((imgUrl) => {
      const dt = new DataTransfer();
      dt.setData('text/html', `<table><tr><th>Desktop</th><th>Mobile</th></tr><tr><td><img src="${imgUrl}" alt="Desk shot"></td><td><img src="${imgUrl}" alt="Phone shot"></td></tr></table>`);
      dt.setData('text/plain', 'Desktop Mobile');
      document.querySelector('.page .bn-editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, `http://127.0.0.1:${remotePort}/remote-diagram.png`);
    await alice.waitForFunction(() => document.querySelectorAll('.bn-editor img[src*="remote-diagram.png"]').length >= 2, null, { timeout: 8000 });
    // Click Save to storage on the pasted remote image to persist it to workspace storage
    await alice.locator('.bn-editor img[src*="127.0.0.1"]').first().click();
    await editBar.getByRole('button', { name: 'Save to storage' }).click();
    await alice.waitForFunction(() => [...document.querySelectorAll('.bn-editor img[src^="/api/files/"]')].some((i) => i.src.includes('remote-diagram.png') && i.complete && i.naturalWidth > 0), null, { timeout: 10000 });
    // Verify comment jump highlights and activates the anchored target by ID/offset (not first string match)
    await alice.locator('.bn-editor').getByText('Toolbar check line').first().click();
    await alice.keyboard.press('End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('repeat token first');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('repeat token second');
    await alice.locator('.bn-editor').getByText('repeat token second').dblclick();
    await editBar.waitFor({ timeout: 5000 });
    await editBar.getByRole('button', { name: 'Comment' }).click();
    await alice.locator('.side-panel .composer .comment-editor .bn-editor').click();
    await alice.keyboard.type('Second occurrence note');
    await submitTwice(alice, alice.locator('.side-panel').getByRole('button', { name: 'Save note', exact: true }));
    await alice.locator('.side-panel .dthread', { hasText: 'Second occurrence note' }).click();
    await alice.locator('.editor-comment-highlight-overlay.is-active').first().waitFor({ timeout: 5000 });
    const jumpCheck = await alice.evaluate(() => {
      const ov = document.querySelector('.editor-comment-highlight-overlay.is-active')?.getBoundingClientRect();
      const second = [...document.querySelectorAll('.bn-editor p')].find((p) => p.textContent?.includes('repeat token second'))?.getBoundingClientRect();
      return !!ov && !!second && Math.abs(ov.top - second.top) < 12;
    });
    assert.equal(jumpCheck, true, 'comment jump targets exact anchored occurrence rather than first string match');

    // 6. Table cells support LaTeX, images, and lists (bullet, numbered, checklist)
    const tableCountBefore = await alice.locator('.bn-block-content[data-content-type="table"]').count();
    await alice.locator('.bn-editor').getByText('repeat token second').first().click({ position: { x: 8, y: 10 } });
    await alice.keyboard.press('End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('/table');
    await alice.locator('.bn-suggestion-menu').getByText('Table', { exact: true }).first().click();
    await alice.waitForFunction((n) => document.querySelectorAll('.bn-block-content[data-content-type="table"]').length > n, tableCountBefore, { timeout: 5000 });
    const tableBlock = alice.locator('.bn-block-content[data-content-type="table"]').filter({ hasNotText: 'Metric' }).last();
    await tableBlock.waitFor({ timeout: 5000 });
    const cells = tableBlock.locator('td');
    // Cell 0: LaTeX via /latex inside cell
    await cells.nth(0).locator('p').first().click();
    await alice.keyboard.type('/latex');
    await alice.locator('.bn-suggestion-menu').getByText('LaTeX', { exact: true }).first().click();
    await cells.nth(0).locator('.latex-inline input').fill('x^2');
    await cells.nth(0).locator('.latex-inline .katex').waitFor({ timeout: 5000 });
    // Cell 1: Image via /image inside cell (upload diagram.png directly inside cell)
    await cells.nth(1).locator('p').first().click();
    await alice.keyboard.type('/image');
    await alice.locator('.bn-suggestion-menu').getByText('Image', { exact: true }).first().click();
    await cells.nth(1).locator('.inline-image-picker input[type="file"]').setInputFiles(`${SHOTS}/diagram.png`);
    await cells.nth(1).locator('.inline-image-wrap img').waitFor({ timeout: 10000 });
    // Cell 2: Bullet, numbered, and interactive checklist items inside cell
    await cells.nth(2).locator('p').first().click();
    await alice.keyboard.type('- First bullet');
    await alice.keyboard.press('Shift+Enter');
    await alice.keyboard.type('Second bullet');
    await alice.keyboard.press('Shift+Enter');
    await alice.keyboard.press('Shift+Enter'); // exits bullet
    await alice.keyboard.type('[] Task in cell');
    await cells.nth(2).locator('button.inline-checkbox').click();
    assert.equal(await cells.nth(2).locator('button.inline-checkbox').getAttribute('aria-checked'), 'true', 'checklist checkbox toggles inside table cell');
    await cells.nth(2).getByText('• First bullet').waitFor({ timeout: 5000 });
    await cells.nth(2).getByText('• Second bullet').waitFor({ timeout: 5000 });
    await alice.locator('.bg-tasks').getByText('Background tasks').waitFor({ timeout: 5000 });

    // 7. Right-margin brief comment card shows brief quotation & expands in place into full card
    await alice.locator('.side-panel button[aria-label="Close panel"]').click();
    await alice.locator('.bn-editor').getByText('repeat token second').first().scrollIntoViewIfNeeded();
    await alice.locator('.comment-brief').first().waitFor({ timeout: 5000 });
    await alice.locator('.comment-brief .comment-brief-quote').first().waitFor({ timeout: 5000 });
    await alice.locator('.comment-brief').first().click();
    await alice.locator('.thread-popover.is-expanded-side').waitFor({ timeout: 5000 });
    await alice.locator('.thread-popover.is-expanded-side .dthread-actions').waitFor({ timeout: 5000 });
    await shot(alice, 'ui-margin-expanded');
    await alice.locator('.thread-popover.is-expanded-side').getByRole('button', { name: 'Open all comments' }).click();
    await alice.locator('.side-panel .dthread', { hasText: 'Second occurrence note' }).waitFor({ timeout: 5000 });
    assert.equal(await alice.locator('.side-panel .composer').count(), 0, 'Open all comments does not reopen a stale new-comment composer');

    // 8. @mention another user via @ autocomplete, @ button in replies, and inline @ in comment edit
    await alice.locator('.reader-panel-tab[aria-label="Open discussion view"]').click();
    await alice.locator('.side-panel .composer .comment-editor .bn-editor').waitFor({ timeout: 5000 });
    await alice.locator('.side-panel .composer .comment-editor .bn-editor').click();
    await alice.keyboard.type('Please review @');
    await alice.locator('.bn-suggestion-menu .bn-suggestion-menu-item', { hasText: `Bob (${bobEmail})` }).waitFor({ timeout: 5000 });
    await alice.locator('.bn-suggestion-menu .bn-suggestion-menu-item', { hasText: `Bob (${bobEmail})` }).click();
    await alice.waitForFunction((email) => document.querySelector('.side-panel .composer .comment-editor .bn-editor')?.textContent?.includes(`@Bob (${email})`), bobEmail, { timeout: 5000 });
    await btn(alice, 'Post').click();
    await alice.locator('.side-panel .dthread .comment-token-member', { hasText: `@Bob (${bobEmail})` }).first().waitFor({ timeout: 5000 });

    await alice.locator('.side-panel .dthread .dthread-actions').getByRole('button', { name: 'Reply', exact: true }).first().click();
    await alice.locator('.side-panel .thread-composer .bn-editor').waitFor({ timeout: 5000 });
    await alice.locator('.side-panel .thread-composer').getByRole('button', { name: 'Mention someone' }).click();
    await alice.locator('.mention-picker-item', { hasText: bobEmail }).first().click();
    await alice.locator('.side-panel .thread-composer').getByRole('button', { name: 'Reply', exact: true }).click();
    await alice.locator('.side-panel .dthread .dnode .comment-token-member', { hasText: `@Bob (${bobEmail})` }).first().waitFor({ timeout: 5000 });

    await alice.locator('.side-panel .dthread .dnode').getByRole('button', { name: 'Comment actions' }).first().click();
    await alice.getByRole('menuitem', { name: 'Edit' }).click();
    await alice.locator('.side-panel .dthread .dnode textarea').click();
    await alice.keyboard.type('cc @');
    await alice.locator('.mention-inline-list .mention-picker-item', { hasText: bobEmail }).waitFor({ timeout: 5000 });
    await alice.locator('.mention-inline-list .mention-picker-item', { hasText: bobEmail }).click();
    await alice.locator('.side-panel .dthread .dnode').getByRole('button', { name: 'Save', exact: true }).click();
    await alice.locator('.side-panel .dthread .dnode', { hasText: `cc @Bob (${bobEmail})` }).waitFor({ timeout: 5000 });

    const bobNotifs = await bob.evaluate(async () => fetch('/api/notifications').then((r) => r.json()));
    assert.ok(Array.isArray(bobNotifs) && bobNotifs.some((n) => String(n.body).includes(`Please review @Bob (${bobEmail})`)), 'Bob receives notification for @Bob discussion mention');

    // Duplicate display name disambiguation: another "Bob" joins with a distinct email
    const dupEmail = `bob-dup-${run}@example.com`;
    const dupToken = await alice.evaluate(async (email) => {
      const me = await fetch('/api/me').then((r) => r.json());
      const res = await fetch('/api/admin/links', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, workspaceId: me.workspaces[0].id, workspaceRole: 'member' }),
      });
      return (await res.json()).token;
    }, dupEmail);
    const dupCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const bobDup = await dupCtx.newPage();
    bobDup.on('pageerror', (e) => errors.push(`bobDup: ${e.message}`));
    await bobDup.goto(B);
    await bobDup.evaluate(async ({ email, token }) => {
      await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, name: 'Bob', password: 'correct horse battery', token }),
      });
    }, { email: dupEmail, token: dupToken });
    await alice.bringToFront();
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await alice.locator('.side-panel .composer .comment-editor .bn-editor').click();
    await alice.keyboard.type('Only for @Bob');
    await alice.locator('.bn-suggestion-menu .bn-suggestion-menu-item', { hasText: `Bob (${bobEmail})` }).waitFor({ timeout: 5000 });
    await alice.locator('.bn-suggestion-menu .bn-suggestion-menu-item', { hasText: `Bob (${dupEmail})` }).waitFor({ timeout: 5000 });
    await alice.locator('.bn-suggestion-menu .bn-suggestion-menu-item', { hasText: `Bob (${dupEmail})` }).click();
    await btn(alice, 'Post').click();
    await alice.locator('.side-panel .dthread .comment-token-member', { hasText: `@Bob (${dupEmail})` }).first().waitFor({ timeout: 5000 });
    const dupNotifs = await bobDup.evaluate(async () => fetch('/api/notifications').then((r) => r.json()));
    const origBobNotifsAfter = await bob.evaluate(async () => fetch('/api/notifications').then((r) => r.json()));
    assert.ok(dupNotifs.some((n) => String(n.body).includes(`Only for @Bob (${dupEmail})`)), 'duplicate-named target user receives targeted notification');
    assert.equal(origBobNotifsAfter.some((n) => String(n.body).includes(`Only for @Bob (${dupEmail})`)), false, 'other user sharing the same name is not falsely notified');
    await dupCtx.close();

    // 9. Admin creates a one-time recovery link in Users management for a user who forgot their password
    await userMenu(alice, 'Admin');
    await alice.getByRole('tab', { name: 'Users' }).click();
    await alice.locator('.user-card', { hasText: bobEmail }).click();
    await btn(alice, 'Create recovery link').click();
    await alice.locator('.recovery-link-url').waitFor({ timeout: 5000 });
    const recoveryUrl = await alice.locator('.recovery-link-url').textContent();
    assert.match(recoveryUrl, /\/recover\//);
    await alice.keyboard.press('Escape');

    const recoverCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const recoverPage = await recoverCtx.newPage();
    recoverPage.on('pageerror', (e) => errors.push(`bobRecover: ${e.message}`));
    await recoverPage.goto(recoveryUrl);
    await recoverPage.getByRole('heading', { name: 'Reset your password' }).waitFor({ timeout: 5000 });
    assert.equal(await recoverPage.getByLabel('Email').inputValue(), bobEmail);
    await recoverPage.getByLabel(/^New password/).fill('recovered secret password');
    await btn(recoverPage, 'Reset password and sign in').click();
    await recoverPage.locator('.me-button', { hasText: 'Bob' }).waitFor({ timeout: 5000 });
    // Single-use: a second unauthenticated visit to the same recovery URL fails
    await recoverCtx.clearCookies();
    await recoverPage.goto(recoveryUrl);
    await recoverPage.getByText(/expired or was already used/).waitFor({ timeout: 5000 });
    await recoverCtx.close();

    // 10. Hide comments & highlights toggle (Medium look + visual zero-shift check), workspace appearance controls, document-level permissions across share links, and shared left-panel hide button
    await shot(alice, 'medium-panel-open');
    const titleXPanelOpen = await alice.locator('.title').evaluate((e) => Math.round(e.getBoundingClientRect().left));
    await alice.locator('.side-panel button[aria-label="Close panel"]').click();
    await alice.locator('.editor-comment-highlight-overlay').first().waitFor({ timeout: 8000 });
    await alice.locator('.comment-brief').first().waitFor({ timeout: 8000 });
    const titleXNotesOn = await alice.locator('.title').evaluate((e) => Math.round(e.getBoundingClientRect().left));
    assert.equal(titleXNotesOn, titleXPanelOpen, `center title stays aligned when closing side panel (${titleXPanelOpen} vs ${titleXNotesOn})`);
    await shot(alice, 'medium-notes-on');
    await btn(alice, 'Hide comments & highlights').click();
    await alice.waitForFunction(() => document.querySelector('.page-layout')?.classList.contains('hide-annotations'));
    assert.equal(await alice.locator('.editor-comment-highlight-overlay').count(), 0, 'highlight overlays hidden when toggle is on');
    const titleXNotesOff = await alice.locator('.title').evaluate((e) => Math.round(e.getBoundingClientRect().left));
    assert.equal(titleXNotesOff, titleXNotesOn, `center title stays aligned when hiding comments (${titleXNotesOn} vs ${titleXNotesOff})`);
    await shot(alice, 'medium-notes-off');
    await btn(alice, 'Show comments & highlights').click();
    await alice.locator('.editor-comment-highlight-overlay').first().waitFor({ timeout: 8000 });

    // Workspace Appearance controls: font, margin, banner, background
    await btn(alice, 'Workspace settings').click();
    const wsDlg = alice.getByRole('dialog', { name: 'Workspace settings' });
    await wsDlg.waitFor();
    await wsDlg.locator('[aria-label="Workspace font"]').getByText('Sans', { exact: true }).click();
    await wsDlg.locator('[aria-label="Workspace margin"]').getByText('Narrow', { exact: true }).click();
    await wsDlg.getByLabel('Banner').click();
    await alice.getByRole('option', { name: 'Accent tint' }).click();
    await wsDlg.locator('[aria-label="Workspace background"]').getByText('Warm', { exact: true }).click();
    await alice.waitForFunction(() => {
      const main = document.querySelector('.main');
      const layout = document.querySelector('.page-layout');
      return main?.classList.contains('ws-bg-warm') && layout?.classList.contains('ws-font-sans') && layout?.classList.contains('ws-margin-narrow') && !!document.querySelector('.ws-banner-tint');
    });
    // Reset workspace style back cleanly to universal serif default
    await wsDlg.locator('[aria-label="Workspace font"]').getByText('Serif', { exact: true }).click();
    await wsDlg.locator('[aria-label="Workspace margin"]').getByText('Medium', { exact: true }).click();
    await wsDlg.getByLabel('Banner').click();
    await alice.getByRole('option', { name: 'None' }).click();
    await wsDlg.locator('[aria-label="Workspace background"]').getByText('Default', { exact: true }).click();
    await alice.keyboard.press('Escape');

    // Per-document permissions belong to the document (not individual share URLs) + shared view sidebar hide button
    await alice.locator('.project-head').first().hover();
    await btn(alice, 'Menu for project General').click();
    await alice.getByRole('menuitem', { name: 'Share project' }).click();
    const projShareDlg = alice.getByRole('dialog', { name: /^Share project:/ });
    await projShareDlg.waitFor();
    await btn(projShareDlg, 'Per-document permissions').click();
    const companionRow = projShareDlg.locator('.share-doc-row', { hasText: 'Cited Companion' }).first();
    await companionRow.waitFor({ timeout: 5000 });
    await companionRow.getByRole('combobox').click();
    await alice.getByRole('option', { name: 'No access (hide)' }).click();
    // Create two separate share links — both must honor Cited Companion = No access
    await btn(projShareDlg, 'Create link').click();
    await projShareDlg.locator('input[value^="http"]').first().waitFor({ timeout: 5000 });
    await btn(projShareDlg, 'Create link').click();
    await projShareDlg.waitForFunction(() => document.querySelectorAll('.mantine-Modal-content input[value^="http"]').length >= 2);
    const projShareUrl = await projShareDlg.locator('input[value^="http"]').first().inputValue();
    await alice.keyboard.press('Escape');

    const projVisitorCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const projVisitor = await projVisitorCtx.newPage();
    projVisitor.on('pageerror', (e) => errors.push(`projVisitor: ${e.message}`));
    await projVisitor.goto(`${projShareUrl}?app=1`);
    await projVisitor.locator('.shared-tree').waitFor({ timeout: 8000 });
    assert.equal(await projVisitor.locator('.shared-tree .tree-row', { hasText: 'Cited Companion' }).count(), 0, 'hidden document omitted from shared project tree');
    assert.ok((await projVisitor.locator('.shared-tree .tree-row', { hasText: 'Transfer Note' }).count()) >= 1, 'other project documents remain accessible');
    await shot(projVisitor, 'shared-panel-open');
    await btn(projVisitor, 'Hide sidebar').click();
    assert.equal(await projVisitor.locator('.shared-tree').count(), 0, 'shared left sidebar hidden cleanly');
    await shot(projVisitor, 'shared-panel-hidden');
    await btn(projVisitor, 'Show sidebar').click();
    await projVisitor.locator('.shared-tree').waitFor({ timeout: 5000 });
    await projVisitorCtx.close();

    console.log('✓ edit toolbar z-index/tools, remote URL download, image comments, code block hover/link conversion, Markdown edit modal, HTML table image paste, table cell latex/image/list, sidebar background tasks, margin brief card expand, offset comment jump, @mentions, link password recovery, hide annotations, workspace appearance styles, document share perms across URLs, and shared sidebar toggle');
  } finally {
    remoteSrv.close();
  }

  console.log('errors:', errors);
  assert.equal(errors.length, 0);
  console.log('\nUI walk-through passed');
  dav.close();
  await browser.close();
})().catch(async (e) => {
  console.error('FAILED:', e.message.split('\n').slice(0, 8).join('\n'));
  if (errors.length) console.error('PAGE ERRORS:', errors);
  for (const [label, p] of opened) await p.screenshot({ path: `${SHOTS}/failed-${label}.png` }).catch((err) => console.error(`shot ${label}:`, err.message));
  process.exit(1);
});
