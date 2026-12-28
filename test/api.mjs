// End-to-end check of accounts, admin, storages, workspaces, projects,
// permissions, comments, history, files and share links against a running
// Cloud Doc (wrangler dev) with an EMPTY database: the first account made
// here becomes the admin. Storage is a WebDAV server the test starts itself.
// Usage: WIKI_URL=http://127.0.0.1:8787 node test/api.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import WebSocket from 'ws';
import YProvider from 'y-partyserver/provider';
import * as Y from 'yjs';
import { startS3 } from './s3-server.mjs';
import { startWebDav } from './webdav-server.mjs';

const BASE = process.env.WIKI_URL ?? 'http://127.0.0.1:8787';
const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One browser-like client with its own cookies. */
class Client {
  cookies = new Map();
  constructor(label) {
    this.label = label;
  }
  get cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async call(method, path, body, headers = {}) {
    const res = await fetch(BASE + path, {
      method,
      headers: { cookie: this.cookieHeader, ...(body !== undefined && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (/Max-Age=0/.test(c)) this.cookies.delete(pair.slice(0, i));
      else this.cookies.set(pair.slice(0, i), v);
    }
    const type = res.headers.get('content-type') ?? '';
    const data = res.status === 204 ? null : type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer());
    return { status: res.status, data };
  }
  async ok(method, path, body, headers) {
    const r = await this.call(method, path, body, headers);
    assert.ok(r.status < 300, `${this.label} ${method} ${path} -> ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }
  async expect(status, method, path, body) {
    const r = await this.call(method, path, body);
    assert.equal(r.status, status, `${this.label} ${method} ${path}: expected ${status}, got ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }
  async signup(name, token, secret) {
    this.email = `${name.toLowerCase()}-${run}@example.com`;
    const r = await this.ok('POST', '/api/auth/signup', { email: this.email, name, password: 'correct horse battery', token, ...(secret ? { secret } : {}) });
    this.id = r.user.id;
    return r;
  }
  /** A live-sync connection to a page, as this client. */
  async connect(pageId, setup) {
    const cookie = this.cookieHeader;
    class CookieWS extends WebSocket {
      constructor(url, protocols) {
        super(url, protocols, { headers: { cookie } });
      }
    }
    const doc = new Y.Doc();
    const provider = new YProvider(new URL(BASE).host, pageId, doc, { party: 'page-room', protocol: 'ws', WebSocketPolyfill: CookieWS });
    setup?.(provider);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${this.label} could not sync ${pageId}`)), 8000);
      provider.on('sync', (s) => s && (clearTimeout(t), resolve()));
    });
    return { doc, provider, close: () => (provider.destroy(), doc.destroy()) };
  }
}

const text = (doc) => {
  const parts = [];
  const walk = (n) => {
    for (const c of n.toArray()) {
      if (c instanceof Y.XmlText) parts.push(c.toString());
      else if (c instanceof Y.XmlElement) walk(c);
    }
  };
  walk(doc.getXmlFragment('document-store'));
  return parts.join('\n');
};
const write = (doc, s) => {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(s)]);
  doc.getXmlFragment('document-store').push([p]);
};

const alice = new Client('alice'), bob = new Client('bob'), carol = new Client('carol'), dave = new Client('dave');
const anon = new Client('anonymous');

// --- first account, admin, registration links ---
const dav = await startWebDav();
const initStatus = await anon.ok('GET', '/api/auth/status');
assert.equal(initStatus.setup, true, 'test/api.mjs needs an empty database (first account = admin)');
assert.equal(typeof initStatus.storageEncryption, 'boolean');
if (process.env.RECOVERY_SECRET) {
  await anon.expect(401, 'POST', '/api/auth/signup', { email: `attacker-${run}@example.com`, name: 'Attacker', password: 'correct horse battery' });
}
assert.equal((await alice.signup('Alice', undefined, process.env.RECOVERY_SECRET)).user.role, 'admin', 'first account is the admin');
assert.equal((await anon.ok('GET', '/api/auth/status')).setup, false);
await anon.expect(403, 'POST', '/api/auth/signup', { email: `x-${run}@example.com`, name: 'X', password: 'correct horse battery', ...(process.env.RECOVERY_SECRET ? { secret: process.env.RECOVERY_SECRET } : {}) });
// a link for one email
const bobLink = await alice.ok('POST', '/api/admin/links', { email: `bob-${run}@example.com`, expiresInDays: 7 });
assert.deepEqual(await anon.ok('GET', `/api/register/${bobLink.token}`), { email: `bob-${run}@example.com`, workspace: null, storage: null });
await anon.expect(400, 'POST', '/api/auth/signup', { email: `mallory-${run}@example.com`, name: 'M', password: 'correct horse battery', token: bobLink.token });
assert.equal((await bob.signup('Bob', bobLink.token)).user.role, 'member');
await anon.expect(404, 'GET', `/api/register/${bobLink.token}`);
await anon.expect(403, 'POST', '/api/auth/signup', { email: `bob2-${run}@example.com`, name: 'B', password: 'correct horse battery', token: bobLink.token });
// an open link
const openLink = await alice.ok('POST', '/api/admin/links', {});
await anon.expect(409, 'POST', '/api/auth/signup', { email: alice.email, name: 'X', password: 'correct horse battery', token: openLink.token });
await carol.signup('Carol', openLink.token);
assert.ok((await alice.ok('GET', '/api/admin/links')).some((l) => l.token === openLink.token && l.used_by_name === 'Carol'));
// admin-issued one-time recovery link for an existing user
await bob.expect(403, 'POST', `/api/admin/users/${bob.id}/recovery-link`, {});
const recLink = await alice.ok('POST', `/api/admin/users/${bob.id}/recovery-link`, { expiresInHours: 24 });
assert.equal((await anon.ok('GET', `/api/recover/${recLink.token}`)).email, bob.email);
await anon.expect(400, 'POST', '/api/auth/recover-link', { token: recLink.token, newPassword: 'short' });
const bobRecovered = new Client('bob-recovered');
await bobRecovered.ok('POST', '/api/auth/recover-link', { token: recLink.token, newPassword: 'new secret password' });
await anon.expect(404, 'GET', `/api/recover/${recLink.token}`);
await anon.expect(404, 'POST', '/api/auth/recover-link', { token: recLink.token, newPassword: 'another password' });
await anon.expect(401, 'POST', '/api/auth/login', { email: bob.email, password: 'correct horse battery' });
await alice.ok('PATCH', `/api/admin/users/${bob.id}`, { password: 'correct horse battery' });
await bob.ok('POST', '/api/auth/login', { email: bob.email, password: 'correct horse battery' });
// non-admins can't reach admin endpoints
await bob.expect(403, 'GET', '/api/admin/users');
await bob.expect(403, 'POST', '/api/admin/links', {});
console.log('✓ first account is admin; sign-up only through registration links');

// --- accounts and workspaces ---
// A workspace needs a storage: one of the creator's own, or a shared one the admin allocated to them.
const davUrl = (folder) => `${dav.url}/${folder}`;
for (const f of ['alice', 'alice-acme', 'bob', 'shared']) await fetch(`${dav.url}/${f}/`, { method: 'MKCOL', headers: { authorization: `Basic ${btoa(`${dav.user}:${dav.pass}`)}` } });
await alice.expect(400, 'POST', `/api/workspaces`, { name: `No storage ${run}` });
const home = await alice.ok('POST', '/api/users/me/storages', { name: 'Home', url: davUrl('alice'), username: dav.user, password: dav.pass });
const acme = await alice.ok('POST', '/api/users/me/storages', { name: 'Acme drive', url: davUrl('alice-acme'), username: dav.user, password: dav.pass });
await alice.expect(400, 'POST', `/api/workspaces`, { name: `Foreign ${run}`, storageId: 'not-a-storage' });
const ws = await alice.ok('POST', `/api/workspaces`, { name: `Acme ${run}`, storageId: acme.id });
assert.deepEqual((await alice.ok('GET', `/api/workspaces/${ws.id}/storages`)).assigned, [acme.id], 'the workspace is bound to its storage');
assert.equal((await alice.ok('GET', '/api/me')).workspaces.find((w) => w.id === ws.id).displayName, `Alice's ${ws.name}`);
await alice.ok('POST', `/api/workspaces/${ws.id}/members`, { email: bob.email, role: 'member' });
assert.equal((await bob.ok('GET', '/api/me')).workspaces.find((w) => w.id === ws.id).displayName, `Alice's ${ws.name}`);
dave.email = `dave-${run}@example.com`;
assert.deepEqual(await alice.ok('POST', `/api/workspaces/${ws.id}/members`, { email: dave.email }), { invited: true });
// the admin makes Dave's account, who may not create workspaces
const { id: daveId } = await alice.ok('POST', '/api/admin/users', { email: dave.email, name: 'Dave', password: 'correct horse battery', canCreateWorkspaces: false });
await dave.ok('POST', '/api/auth/login', { email: dave.email, password: 'correct horse battery' });
const daveMe = await dave.ok('GET', '/api/me');
assert.ok(daveMe.workspaces.some((w) => w.id === ws.id), 'invite applied to admin-created account');
assert.equal(daveMe.canCreateWorkspaces, false);
await dave.expect(403, 'POST', '/api/workspaces', { name: 'Not allowed', storageId: acme.id });
await bob.expect(403, 'POST', `/api/workspaces/${ws.id}/members`, { email: 'x@example.com' });
await carol.expect(404, 'GET', `/api/workspaces/${ws.id}/projects`);
const availableCarol = await alice.ok('GET', `/api/workspaces/${ws.id}/available-members?q=Carol`);
assert.ok(availableCarol.some((u) => u.email === carol.email), 'registered users are searchable');
await bob.expect(403, 'GET', `/api/workspaces/${ws.id}/available-members`);

// sign out / in
await bob.ok('POST', '/api/auth/logout');
await bob.expect(401, 'GET', '/api/me');
await bob.expect(401, 'POST', '/api/auth/login', { email: bob.email, password: 'wrong password!' });
await bob.ok('POST', '/api/auth/login', { email: bob.email, password: 'correct horse battery' });
// cross-site style form post is refused
assert.equal((await bob.call('POST', '/api/workspaces', undefined, { 'content-type': 'text/plain' })).status, 415);
// disabled accounts are signed out and can't sign in
await alice.ok('PATCH', `/api/admin/users/${daveId}`, { disabled: true });
await dave.expect(401, 'GET', '/api/me');
await dave.expect(403, 'POST', '/api/auth/login', { email: dave.email, password: 'correct horse battery' });
await alice.ok('PATCH', `/api/admin/users/${daveId}`, { disabled: false });
await alice.expect(409, 'PATCH', `/api/admin/users/${alice.id}`, { role: 'member' }); // the last admin stays
await alice.expect(409, 'DELETE', `/api/admin/users/${alice.id}`);
console.log('✓ accounts, sessions, workspace members, invites, disable, last admin kept');

// --- storages: per user, default plus per-workspace override ---
assert.deepEqual(await alice.ok('POST', '/api/storages/test', { url: davUrl('alice'), username: dav.user, password: 'nope' }), { ok: false, message: 'Wrong username or password' });
assert.equal((await alice.ok('POST', '/api/storages/test', { url: davUrl('missing'), username: dav.user, password: dav.pass })).message, 'Folder not found');
await alice.expect(400, 'POST', '/api/users/me/storages', { name: 'x', url: `http://u:p@127.0.0.1/x` });
await alice.expect(400, 'POST', '/api/users/me/storages', { name: 'plain', url: 'http://example.com/dav' });
assert.equal(home.hasPassword, true);
assert.equal(home.password, undefined, 'passwords never leave the server');
assert.equal((await alice.ok('POST', `/api/storages/${home.id}/test`, {})).ok, true);
let mine = await alice.ok('GET', '/api/settings');
assert.equal(mine.defaultStorageId, home.id, 'first storage is the default');
await alice.ok('PUT', `/api/users/me/workspaces/${ws.id}/storage`, { storageId: acme.id });
mine = await alice.ok('GET', '/api/settings');
assert.equal(mine.workspaces.find((w) => w.id === ws.id).storage_id, acme.id);
await alice.ok('PUT', `/api/workspaces/${ws.id}/storages`, { storageIds: [home.id, acme.id] });
const workspaceStorageInfo = await alice.ok('GET', `/api/workspaces/${ws.id}/storages`);
assert.deepEqual([...workspaceStorageInfo.assigned].sort(), [home.id, acme.id].sort()); // order isn't part of the contract
await bob.expect(403, 'PUT', `/api/workspaces/${ws.id}/storages`, { storageIds: [home.id] });
// someone else's storage can't be used or seen
await bob.expect(404, 'PATCH', `/api/storages/${home.id}`, { name: 'mine' });
await bob.expect(400, 'PUT', '/api/users/me/default-storage', { storageId: home.id });
await bob.expect(403, 'GET', `/api/users/${alice.id}/storages`);
// nobody sets up another person's storage, admins included; the admin shares storages of their own instead
await alice.expect(403, 'POST', `/api/users/${bob.id}/storages`, { name: 'Bob drive', url: davUrl('bob'), username: dav.user, password: dav.pass });
await bob.expect(403, 'GET', '/api/admin/shared-storages');
const shared = await alice.ok('POST', '/api/admin/shared-storages', { name: 'Team drive', url: davUrl('shared'), username: dav.user, password: dav.pass });
assert.equal(shared.hasPassword, true);
assert.ok(!(await alice.ok('GET', '/api/settings')).storages.some((x) => x.id === shared.id), "shared storages aren't in the admin's personal list");
await bob.expect(400, 'POST', '/api/workspaces', { name: 'No grant yet', storageId: shared.id });
await alice.ok('PUT', `/api/admin/shared-storages/${shared.id}/grants/${bob.id}`, { limitBytes: 20 });
const bobSettings = await bob.ok('GET', '/api/settings');
assert.deepEqual(bobSettings.sharedStorages.map((x) => [x.id, x.limit_bytes, x.used]), [[shared.id, 20, 0]]);
assert.ok(!JSON.stringify(bobSettings.sharedStorages).includes(dav.pass) && !JSON.stringify(bobSettings.sharedStorages).includes('127.0.0.1'), "a shared storage's address and login stay with the admin");
await bob.expect(404, 'PATCH', `/api/storages/${shared.id}`, { name: 'mine' });
const bobWs = await bob.ok('POST', '/api/workspaces', { name: `Bob ${run}`, storageId: shared.id });
assert.deepEqual((await bob.ok('GET', `/api/workspaces/${bobWs.id}/storages`)).assigned, [shared.id]);
await alice.expect(409, 'DELETE', `/api/admin/shared-storages/${shared.id}/grants/${bob.id}`); // a workspace is built on it
await bob.expect(409, 'DELETE', `/api/workspaces/${bobWs.id}/storages/${shared.id}`); // the last storage stays
// A registration link can allocate a workspace and a shared storage with a limit: nothing to set up after sign-up.
{
  const erin = new Client('erin');
  const allocLink = await alice.ok('POST', '/api/admin/links', { workspaceId: bobWs.id, workspaceRole: 'member', storageId: shared.id, limitBytes: 50 });
  await alice.expect(404, 'POST', '/api/admin/links', { workspaceId: 'nope' });
  await alice.expect(404, 'POST', '/api/admin/links', { storageId: 'nope' });
  await bob.expect(403, 'GET', '/api/admin/workspaces');
  assert.ok((await alice.ok('GET', '/api/admin/workspaces')).some((w) => w.id === bobWs.id));
  const info = await anon.ok('GET', `/api/register/${allocLink.token}`);
  assert.equal(info.storage, 'Team drive');
  await erin.signup('Erin', allocLink.token);
  assert.ok((await erin.ok('GET', '/api/me')).workspaces.some((w) => w.id === bobWs.id), 'the link put the new account in the workspace');
  const erinSettings = await erin.ok('GET', '/api/settings');
  assert.deepEqual(erinSettings.sharedStorages.map((x) => [x.id, x.limit_bytes]), [[shared.id, 50]], 'and gave it the shared storage with its limit');
  assert.ok((await alice.ok('GET', '/api/admin/links')).some((l) => l.token === allocLink.token && l.workspace_name && l.storage_name === 'Team drive'));
  await alice.ok('DELETE', `/api/admin/shared-storages/${shared.id}/grants/${erin.id}`);
  await bob.ok('DELETE', `/api/workspaces/${bobWs.id}/members/${erin.id}`);
}
// a saved password is never sent to another server than the one it was saved for
{
  const got = [];
  const other = createServer((req, res) => {
    got.push(req.headers.authorization);
    res.writeHead(207).end();
  });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const elsewhere = `http://127.0.0.1:${other.address().port}/x`;
  for (const [path, id] of [['/api/storages', home.id], ['/api/admin/shared-storages', shared.id]]) {
    for (const body of [{ url: elsewhere }, { baseUrl: elsewhere, path: 'a' }]) {
      await alice.expect(400, 'POST', `${path}/${id}/test`, body);
      await alice.expect(400, 'PATCH', `${path}/${id}`, body);
    }
  }
  assert.equal(got.length, 0, 'nothing was sent there');
  // typed again, it goes where it was asked to; on the same server the saved one still serves
  await alice.ok('POST', `/api/storages/${home.id}/test`, { url: elsewhere, password: 'typed-again' });
  assert.ok(got.length && got.every((a) => a === `Basic ${Buffer.from(`${dav.user}:typed-again`).toString('base64')}`));
  assert.equal((await alice.ok('POST', `/api/storages/${home.id}/test`, { url: davUrl('alice') })).ok, true);
  other.close();
}
console.log('✓ storages: own, workspace needs one, admin shares with limits, passwords hidden and kept to their server');

// --- projects and roles ---
const general = (await alice.ok('GET', `/api/workspaces/${ws.id}/projects`)).find((p) => p.name === 'General');
const secret = await alice.ok('POST', `/api/workspaces/${ws.id}/projects`, { name: 'Secret', defaultRole: null });
assert.ok(!(await bob.ok('GET', `/api/workspaces/${ws.id}/projects`)).some((p) => p.id === secret.id), 'private project hidden');
await bob.expect(404, 'GET', `/api/projects/${secret.id}/pages`);
const gPage = await bob.ok('POST', `/api/projects/${general.id}/pages`, {});
await alice.ok('POST', `/api/pages/${gPage.id}/comments`, { body: '@Bob please review this page' });
const bobNotifications = await bob.ok('GET', '/api/notifications');
assert.ok(bobNotifications.some((n) => n.page_id === gPage.id), 'manual @mention creates an inbox notification');
const sPage = await alice.ok('POST', `/api/projects/${secret.id}/pages`, {});
const sChild = await alice.ok('POST', `/api/projects/${secret.id}/pages`, { parentId: sPage.id });
const sOther = await alice.ok('POST', `/api/projects/${secret.id}/pages`, {});
await bob.expect(404, 'GET', `/api/pages/${sPage.id}`);
await carol.expect(404, 'GET', `/api/pages/${gPage.id}`);
// a page's text in the first answer to its address (STATIC_PAGES), only for those who may read it
{
  const blocks = (doc, s) =>
    doc.transact(() => {
      const group = new Y.XmlElement('blockGroup');
      doc.getXmlFragment('document-store').push([group]);
      const block = new Y.XmlElement('blockContainer');
      group.push([block]);
      block.setAttribute('id', 'b1');
      const paragraph = new Y.XmlElement('paragraph');
      block.push([paragraph]);
      const text = new Y.XmlText();
      paragraph.push([text]);
      text.insert(0, s);
    });
  for (const [page, text] of [[gPage, `Open text ${run}`], [sOther, `Secret text ${run}`]]) {
    const live = await alice.connect(page.id);
    blocks(live.doc, text);
    await sleep(1500);
    live.close();
  }
  await sleep(1000);
  const first = async (client, wid, pid) => {
    const r = await fetch(`${BASE}/w/${wid}/p/${pid}`, { headers: { cookie: client.cookieHeader } });
    return { status: r.status, cc: r.headers.get('cache-control'), csp: r.headers.get('content-security-policy') ?? '', text: await r.text() };
  };
  const open = await first(bob, ws.id, gPage.id);
  assert.ok(open.text.includes('id="first-view"') && open.text.includes(`Open text ${run}`), "a member gets the page's text in the first answer");
  assert.ok(open.text.includes('<div id="root">'), 'along with the app');
  assert.equal(open.cc, 'private, no-store', 'kept by no cache');
  assert.ok(open.csp.includes("script-src 'self'"), "under the app's content security policy");
  // the styles the first paint needs come inline, the stylesheets as preloads; a browser that has them gets neither
  const styles = /<style id="critical-css" data-version="(\w+)">/.exec(open.text);
  assert.ok(styles && open.text.indexOf(styles[0]) < open.text.indexOf('id="first-view"'), 'the first paint has its styles inline, ahead of the page');
  assert.ok(/<link rel="preload" as="style" crossorigin href="\/assets\/index-[\w-]+\.css" data-late>/.test(open.text) && !/rel="stylesheet"/.test(open.text), 'the stylesheets come as preloads');
  const again = await fetch(`${BASE}/w/${ws.id}/p/${gPage.id}`, { headers: { cookie: `${bob.cookieHeader}; cloud-doc-css=${styles[1]}` } }).then((r) => r.text());
  assert.ok(!again.includes('critical-css') && /<link rel="stylesheet" crossorigin href="\/assets\/index-[\w-]+\.css">/.test(again) && again.includes(`Open text ${run}`), 'a browser that has the stylesheets gets them as they are, and the page');
  assert.ok((await first(alice, ws.id, sOther.id)).text.includes(`Secret text ${run}`));
  // drawn as the reader draws it: code blocks, images and tables too, and up to the first block it can't show
  const mixed = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  const live = await alice.connect(mixed.id);
  const textIn = (el, words) => {
    const text = new Y.XmlText();
    el.push([text]);
    text.insert(0, words);
  };
  const tableOf = (block, cell) => {
    const table = new Y.XmlElement('table');
    block.push([table]);
    const row = new Y.XmlElement('tableRow');
    table.push([row]);
    const td = new Y.XmlElement('tableCell');
    row.push([td]);
    const para = new Y.XmlElement('tableParagraph');
    td.push([para]);
    cell(para);
    return td;
  };
  live.doc.transact(() => {
    const group = new Y.XmlElement('blockGroup');
    live.doc.getXmlFragment('document-store').push([group]);
    const add = (i, fill) => {
      const block = new Y.XmlElement('blockContainer');
      group.push([block]);
      block.setAttribute('id', `m${i}`);
      fill(block);
    };
    const el = (block, type) => {
      const content = new Y.XmlElement(type);
      block.push([content]);
      return content;
    };
    add(1, (b) => {
      const code = el(b, 'codeBlock');
      code.setAttribute('language', 'ts');
      textIn(code, `const x = 1; // code ${run}`);
    });
    add(2, (b) => textIn(el(b, 'paragraph'), `before ${run}`));
    add(3, (b) => {
      const img = el(b, 'image');
      img.setAttribute('url', '/api/files/x/pic "1".png');
      img.setAttribute('caption', `caption <${run}>`);
      img.setAttribute('previewWidth', 320);
    });
    add(4, (b) => tableOf(b, (p) => textIn(p, `cell ${run}`)));
    add(5, (b) => textIn(el(b, 'paragraph'), `between ${run}`));
    // any editor can write any span: it is held to what a table can use
    add('wide', (b) => tableOf(b, (p) => textIn(p, `wide ${run}`)).setAttribute('colspan', 100_000_000));
    // a table with an image in a cell: the reader stops there
    add(6, (b) => tableOf(b, (p) => p.push([new Y.XmlElement('inline-image')])));
    add(7, (b) => textIn(el(b, 'paragraph'), `after ${run}`));
  });
  await sleep(1500);
  live.close();
  await sleep(1000);
  const drawnMixed = (await first(bob, ws.id, mixed.id)).text;
  assert.ok(drawnMixed.includes(`code ${run}`) && drawnMixed.includes(`before ${run}`), 'a code block is drawn as the reader draws it');
  assert.ok(drawnMixed.includes('<span class="shiki" style="--shiki-light: #cf222e; --shiki-dark: #ff7b72;">const</span>') && drawnMixed.includes('data-language="typescript"'), 'in colour, as the editor shows it');
  assert.ok(drawnMixed.includes('<img class="bn-visual-media" src="/api/files/x/pic &#34;1&#34;.png"') && drawnMixed.includes('width="320"'), 'an image, at its width');
  assert.ok(drawnMixed.includes(`<figcaption class="bn-file-caption">caption &#60;${run}&#62;</figcaption>`), 'with its caption, escaped');
  assert.ok(drawnMixed.includes(`<td colspan="1" rowspan="1"><p><span>cell ${run}</span></p></td>`) && drawnMixed.includes(`between ${run}`), 'a table of text');
  assert.ok(drawnMixed.includes(`<td colspan="1000" rowspan="1"><p><span>wide ${run}`) && drawnMixed.split('<col>').length < 1100, 'a huge column span is capped');
  assert.ok(!drawnMixed.includes(`after ${run}`), 'and nothing past a block the reader stops at');
  for (const [who, wid, pid, why] of [
    [bob, ws.id, sOther.id, 'a private project'],
    [carol, ws.id, gPage.id, 'a workspace they are not in'],
    [anon, ws.id, gPage.id, 'anyone signed out'],
    [alice, bobWs.id, gPage.id, "another workspace's address"],
  ]) {
    const r = await first(who, wid, pid);
    assert.equal(r.status, 200, `${why}: the app all the same`);
    assert.ok(!r.text.includes('id="first-view"') && !r.text.includes(`text ${run}`), `${why}: no text in the first answer`);
    // what Pages asks the Worker for (worker/pages-entry.ts): nothing either
    const alone = await fetch(`${BASE}/w/${wid}/p/${pid}`, { headers: { cookie: who.cookieHeader ?? '', 'x-cloud-doc-first-view': '1' } }).then((x) => x.text());
    assert.ok(!alone.includes('id="first-view"') && !alone.includes(`text ${run}`), `${why}: no text asked for alone`);
  }
}
{
  // through a share link alone, the view doesn't name the project, as the page's own answer doesn't
  const open = await alice.ok('POST', `/api/pages/${gPage.id}/shares`, { role: 'viewer' });
  await carol.ok('GET', `/api/share/${open.token}`);
  assert.equal((await carol.ok('GET', `/api/pages/${gPage.id}`)).project, null);
  const view = await fetch(`${BASE}/w/${ws.id}/p/${gPage.id}`, { headers: { cookie: carol.cookieHeader, 'x-cloud-doc-first-view': '1' } }).then((x) => x.text());
  assert.ok(view.includes(`Open text ${run}`) && !view.includes('crumb-root'), 'no project name through a link');
  await alice.ok('DELETE', `/api/shares/${open.token}`);
}
{
  // Pages asks the Worker for the page's view alone, to put into its own copy of the app
  const r = await fetch(`${BASE}/w/${ws.id}/p/${gPage.id}`, { headers: { cookie: bob.cookieHeader, 'x-cloud-doc-first-view': '1' } });
  const view = await r.text();
  assert.equal(r.headers.get('x-cloud-doc-first-view'), '1', 'the view alone, marked as such');
  assert.equal(r.headers.get('cache-control'), 'private, no-store', 'kept by no cache');
  assert.ok(view.startsWith('<div id="first-view"') && view.includes(`Open text ${run}`) && !view.includes('<html'), 'the page drawn, without the app around it');
}
await alice.ok('PUT', `/api/projects/${secret.id}/members/${(await bob.ok('GET', '/api/me')).user.id}`, { role: 'viewer' });
assert.equal((await bob.ok('GET', `/api/pages/${sPage.id}`)).role, 'viewer');
await bob.expect(403, 'POST', `/api/projects/${secret.id}/pages`, {});
await bob.expect(403, 'DELETE', `/api/pages/${sPage.id}`);
await bob.expect(403, 'PATCH', `/api/projects/${secret.id}`, { name: 'mine' });
console.log('✓ projects: private by default role, per-member roles enforced');

// --- live sync: viewer edits are dropped, editor edits arrive ---
const a = await alice.connect(sPage.id);
const b = await bob.connect(sPage.id);
a.doc.getMap('meta').set('title', 'Launch plan');
write(a.doc, `Kickoff checklist zebrafish ${run}`);
await sleep(600);
assert.equal(b.doc.getMap('meta').get('title'), 'Launch plan');
assert.match(text(b.doc), /zebrafish/);
write(b.doc, 'viewer was here');
b.doc.getMap('meta').set('title', 'hacked');
await sleep(800);
assert.doesNotMatch(text(a.doc), /viewer was here/, "viewer's edit reached the editor");
assert.equal(a.doc.getMap('meta').get('title'), 'Launch plan');
const c = await carol.connect(sPage.id).then(() => 'connected', (e) => e.message);
assert.match(c, /could not sync/, 'non-member must not sync');
b.close();
console.log('✓ live sync: viewers read-only, outsiders refused');

// --- search respects project access ---
await sleep(3000); // let the room save
const hits = (q, who) => who.ok('GET', `/api/workspaces/${ws.id}/search?q=${q}`);
assert.equal((await hits('zebrafi', alice)).length, 1);
assert.equal((await hits('zebrafi', bob)).length, 1, 'viewer finds it');
await alice.ok('PUT', `/api/projects/${secret.id}/members/${(await bob.ok('GET', '/api/me')).user.id}`, { role: null });
assert.equal((await hits('zebrafi', bob)).length, 0, 'removed member no longer finds it');
await alice.ok('PUT', `/api/projects/${secret.id}/members/${(await bob.ok('GET', '/api/me')).user.id}`, { role: 'viewer' });
console.log('✓ search scoped to visible projects');

// --- files ---
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const up = await alice.ok('POST', `/api/pages/${sPage.id}/files`, png, { 'content-type': 'image/png', 'x-filename': encodeURIComponent('tiny ü.png') });
assert.equal(up.name, 'tiny ü.png');
assert.ok([...dav.files.keys()].some((k) => k.startsWith(`/alice-acme/cloud-doc/${ws.id}/files/${up.id}-`)), "stored in the workspace's folder of its storage");
assert.deepEqual([...(await bob.ok('GET', up.url))], [...png]);
const part = await bob.call('GET', up.url, undefined, { range: 'bytes=2-5' });
assert.equal(part.status, 206);
assert.deepEqual([...part.data], [...png.subarray(2, 6)]);
await bob.expect(403, 'POST', `/api/pages/${sPage.id}/files`, png);
await carol.expect(404, 'GET', up.url);
assert.equal((await bob.ok('GET', `/api/pages/${sPage.id}/files`))[0].id, up.id);
// quota: Bob's workspace sits on a shared storage that lets him keep 20 bytes
const bobProject = (await bob.ok('GET', `/api/workspaces/${bobWs.id}/projects`))[0];
const bobPage = await bob.ok('POST', `/api/projects/${bobProject.id}/pages`, {});
const bobFile = await bob.ok('POST', `/api/pages/${bobPage.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'a.png' });
assert.ok([...dav.files.keys()].some((k) => k.startsWith(`/shared/cloud-doc/${bobWs.id}/files/${bobFile.id}-`)), "stored in the admin's shared storage");
await bob.expect(413, 'POST', `/api/pages/${bobPage.id}/files`, png);
assert.equal((await alice.ok('GET', '/api/admin/shared-storages'))[0].grants[0].used, png.length, 'usage counts against the allocation');
await alice.expect(409, 'DELETE', `/api/storages/${acme.id}`); // still holds files
await alice.expect(409, 'DELETE', `/api/files/${up.id}`); // its page uses it: confirm first
await alice.ok('DELETE', `/api/files/${up.id}?force=1`).then(() => alice.expect(404, 'GET', up.url));
assert.ok(![...dav.files.keys()].some((k) => k.includes(up.id)), 'file removed from storage');
await bob.ok('DELETE', `/api/files/${bobFile.id}?force=1`);
assert.equal((await alice.ok('GET', '/api/admin/shared-storages'))[0].grants[0].used, 0);
const up2 = await alice.ok('POST', `/api/pages/${sPage.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'tiny.png' });
console.log('✓ files: per-user storage, range reads, quota, delete');

// --- comments ---
const t = await alice.ok('POST', `/api/pages/${sPage.id}/comments`, { body: 'Is the date final?', quote: 'Kickoff checklist' });
await bob.expect(403, 'POST', `/api/pages/${sPage.id}/comments`, { body: 'viewer comment' });
await alice.ok('PUT', `/api/projects/${secret.id}/members/${(await bob.ok('GET', '/api/me')).user.id}`, { role: 'commenter' });
const reply = await bob.ok('POST', `/api/pages/${sPage.id}/comments`, { body: 'Yes, Monday.', threadId: t.id });
await bob.expect(403, 'PATCH', `/api/comments/${t.id}`, { body: 'edited by bob' });
await bob.ok('PATCH', `/api/comments/${reply.id}`, { body: 'Yes, Monday 9am.' });
await bob.ok('PATCH', `/api/comments/${t.id}`, { resolved: true });
const list = await alice.ok('GET', `/api/pages/${sPage.id}/comments`);
assert.equal(list.length, 2);
assert.ok(list.find((x) => x.id === t.id).resolved_at, 'thread resolved');
assert.equal(list.find((x) => x.id === reply.id).body, 'Yes, Monday 9am.');
assert.equal(list.find((x) => x.id === t.id).quote, 'Kickoff checklist');
// a reply can answer another reply
const child = await alice.ok('POST', `/api/pages/${sPage.id}/comments`, { body: 'Thanks!', threadId: t.id, parentId: reply.id });
assert.equal(child.parent_id, reply.id);
await alice.expect(404, 'POST', `/api/pages/${sPage.id}/comments`, { body: 'x', threadId: t.id, parentId: 'nope' });
assert.equal((await alice.ok('GET', `/api/pages/${sPage.id}/comments`)).find((x) => x.id === child.id).parent_id, reply.id);
// open pages hear about new comments
const heard = new Promise((resolve) => a.provider.on('custom-message', (m) => JSON.parse(m).type === 'comments' && resolve(true)));
await bob.ok('DELETE', `/api/comments/${reply.id}`);
assert.equal(await Promise.race([heard, sleep(3000).then(() => false)]), true, 'comment change broadcast to the page');
assert.ok(!(await alice.ok('GET', `/api/pages/${sPage.id}/comments`)).some((x) => x.id === child.id), 'deleting a reply deletes the replies to it');
console.log('✓ comments: threads, quotes, replies, resolve, own-edit only, live notice');

// --- MCP tokens: authenticated discovery, permission-checked reads and writes, revocation ---
const aliceMcp = await alice.ok('POST', '/api/mcp-tokens', { name: 'API test' });
assert.match(aliceMcp.token, /^cdm_[A-Za-z0-9_-]{40,64}$/);
assert.equal((await alice.ok('GET', '/api/mcp-tokens'))[0].name, 'API test');
const mcpCall = async (token, body) => {
  const response = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
};
assert.equal((await mcpCall('invalid', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
const initialized = await mcpCall(aliceMcp.token, {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'api-test', version: '1' } },
});
assert.equal(initialized.data.result.protocolVersion, '2025-11-25');
const listedTools = await mcpCall(aliceMcp.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
assert.ok(listedTools.data.result.tools.some((tool) => tool.name === 'edit_article'));
const callMcpTool = async (token, id, name, args) => mcpCall(token, {
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
});
const articleRead = await callMcpTool(aliceMcp.token, 3, 'read_article', { pageId: sPage.id });
assert.match(articleRead.data.result.content[0].text, /zebrafish/);
const mcpTitle = `MCP title ${run}`;
const editedArticle = await callMcpTool(aliceMcp.token, 4, 'edit_article', {
  pageId: sPage.id, title: mcpTitle, appendContent: `MCP appended ${run}`,
});
assert.equal(editedArticle.data.result.isError, undefined);
assert.equal(JSON.parse(editedArticle.data.result.content[0].text).title, mcpTitle);
assert.equal((await alice.ok('GET', `/api/pages/${sPage.id}`)).page.title, mcpTitle);
const mcpDiscussion = await callMcpTool(aliceMcp.token, 5, 'add_comment', {
  pageId: sPage.id, body: `MCP discussion ${run}`,
});
assert.equal(JSON.parse(mcpDiscussion.data.result.content[0].text).body, `MCP discussion ${run}`);
assert.ok((await alice.ok('GET', `/api/pages/${sPage.id}/comments`)).some((comment) => comment.body === `MCP discussion ${run}`));
const bobMcp = await bob.ok('POST', '/api/mcp-tokens', { name: 'Viewer test' });
const deniedEdit = await callMcpTool(bobMcp.token, 6, 'edit_article', { pageId: sPage.id, appendContent: 'not allowed' });
assert.equal(deniedEdit.data.result.isError, true, 'MCP writes enforce project roles');
await callMcpTool(aliceMcp.token, 7, 'edit_article', { pageId: sPage.id, title: 'Launch plan' });
await bob.ok('DELETE', `/api/mcp-tokens/${bobMcp.id}`);
await alice.ok('DELETE', `/api/mcp-tokens/${aliceMcp.id}`);
assert.equal((await mcpCall(aliceMcp.token, { jsonrpc: '2.0', id: 8, method: 'tools/list' })).status, 401);
console.log('✓ MCP: per-user bearer tokens, tool discovery, permission-checked reads/writes, revocation');

// --- history (snapshots in the saver's storage) ---
await bob.expect(403, 'POST', `/api/pages/${sPage.id}/versions`);
const v1 = await alice.ok('POST', `/api/pages/${sPage.id}/versions`);
write(a.doc, 'Added after v1');
a.doc.getMap('meta').set('title', 'Launch plan v2');
await sleep(600);
const versions = await bob.ok('GET', `/api/pages/${sPage.id}/versions`);
assert.ok(versions.some((v) => v.id === v1.id && v.kind === 'manual' && v.created_by_name === 'Alice'));
const snap = await bob.ok('GET', `/api/pages/${sPage.id}/versions/${v1.id}/content`);
const sdoc = new Y.Doc();
Y.applyUpdate(sdoc, snap);
assert.match(text(sdoc), /zebrafish/);
assert.doesNotMatch(text(sdoc), /Added after v1/);
await bob.expect(403, 'POST', `/api/pages/${sPage.id}/versions/${v1.id}/restore`);
const watcher = await bob.connect(sPage.id);
await alice.ok('POST', `/api/pages/${sPage.id}/versions/${v1.id}/restore`);
await sleep(800);
assert.doesNotMatch(text(a.doc), /Added after v1/, 'restore reached the editor live');
assert.doesNotMatch(text(watcher.doc), /Added after v1/, 'restore reached other viewers live');
assert.equal(a.doc.getMap('meta').get('title'), 'Launch plan');
assert.ok((await alice.ok('GET', `/api/pages/${sPage.id}/versions`)).some((v) => v.kind === 'before-restore'), 'pre-restore copy kept');
watcher.close();
assert.ok([...dav.files.keys()].some((k) => k === `/alice-acme/cloud-doc/${ws.id}/${sPage.id}/history/${v1.id}.ydoc`), "snapshot in the saver's storage");
// without storage, asking for a snapshot says what to do
await dave.ok('POST', '/api/auth/login', { email: dave.email, password: 'correct horse battery' });
// Dave has no storage of his own, but this workspace has storages assigned, which members use.
await dave.ok('POST', `/api/pages/${gPage.id}/versions`);
await dave.ok('POST', `/api/pages/${gPage.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'd.png' });
console.log('✓ history: manual snapshot in storage, preview bytes, live restore with backup');

// --- share links ---
await bob.expect(403, 'POST', `/api/pages/${sPage.id}/shares`, { role: 'viewer' });
const link = await alice.ok('POST', `/api/pages/${sPage.id}/shares`, { role: 'viewer', includeSubpages: true });
await anon.expect(401, 'GET', `/api/pages/${sPage.id}`);
const opened = await anon.ok('GET', `/api/share/${link.token}`);
assert.equal(opened.role, 'viewer');
assert.deepEqual(opened.pages.map((p) => p.id).sort(), [sPage.id, sChild.id].sort());
assert.equal((await anon.ok('GET', `/api/pages/${sChild.id}`)).role, 'viewer');
const sharedView = await anon.ok('GET', `/api/pages/${sChild.id}`);
assert.ok(sharedView.path.every((p) => [sPage.id, sChild.id].includes(p.id)) && sharedView.project === null, 'no project details through a link');
await anon.expect(401, 'GET', `/api/pages/${sOther.id}`);
assert.deepEqual([...(await anon.ok('GET', up2.url))], [...png], 'images readable through the link');
await anon.expect(401, 'POST', `/api/pages/${sPage.id}/comments`, { body: 'anon' });
await anon.expect(403, 'GET', `/api/pages/${sPage.id}/comments`); // a published page doesn't show the discussion
await anon.expect(403, 'GET', `/api/pages/${sPage.id}/versions`); // nor its history
await anon.expect(403, 'GET', `/api/pages/${sPage.id}/versions/${v1.id}/content`);
// guests read a snapshot over HTTP: no live connection at all
const guestStatus = await new Promise((resolve) => {
  const sock = new WebSocket(`${BASE.replace('http', 'ws')}/parties/page-room/${sPage.id}`, { headers: { cookie: anon.cookieHeader } });
  sock.on('unexpected-response', (_req, res) => resolve(res.statusCode));
  sock.on('open', () => { sock.close(); resolve(101); });
  sock.on('error', () => {});
});
assert.equal(guestStatus, 401, 'a guest gets no live connection');
const guestCopy = new Y.Doc();
Y.applyUpdate(guestCopy, await anon.ok('GET', `/api/pages/${sPage.id}/snapshot`));
assert.match(text(guestCopy), /./, 'but can read the page through the link');
await anon.expect(401, 'GET', `/api/pages/${sOther.id}/snapshot`);
// commenter link for a signed-in outsider
const cLink = await alice.ok('POST', `/api/pages/${sPage.id}/shares`, { role: 'commenter', includeSubpages: false });
await carol.ok('GET', `/api/share/${cLink.token}`);
await carol.ok('POST', `/api/pages/${sPage.id}/comments`, { body: 'Outside view: looks good' });
assert.ok((await carol.ok('GET', `/api/pages/${sPage.id}/comments`)).length > 0, 'commenter link shows the discussion');
await carol.expect(403, 'GET', `/api/pages/${sPage.id}/versions`);
await carol.expect(403, 'GET', `/api/pages/${sPage.id}/comment-members`);
const eLink = await alice.ok('POST', `/api/pages/${sPage.id}/shares`, { role: 'editor', includeSubpages: false });
await carol.ok('GET', `/api/share/${eLink.token}`);
await carol.expect(403, 'POST', `/api/pages/${sPage.id}/versions`);
await carol.expect(403, 'POST', `/api/pages/${sPage.id}/versions/${v1.id}/restore`);
await carol.expect(403, 'POST', `/api/pages/${sPage.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'share.png' });
await alice.ok('DELETE', `/api/shares/${eLink.token}`);
await carol.ok('GET', `/api/share/${cLink.token}`);
await carol.expect(404, 'GET', `/api/pages/${sChild.id}`); // link didn't include subpages
// edit links need a project admin
const general2 = await bob.ok('POST', `/api/projects/${general.id}/pages`, {});
await bob.expect(403, 'POST', `/api/pages/${general2.id}/shares`, { role: 'editor' });
await bob.ok('POST', `/api/pages/${general2.id}/shares`, { role: 'commenter' });
await alice.ok('DELETE', `/api/shares/${link.token}`);
await anon.expect(404, 'GET', `/api/share/${link.token}`);
await anon.expect(401, 'GET', `/api/pages/${sPage.id}`);
console.log('✓ share links: public read, subpages, commenter for outsiders, revoke');

// --- share links as ready-made pages for signed-out visitors ---
{
  const made = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  const hidden = await alice.ok('POST', `/api/projects/${general.id}/pages`, { parentId: made.id });
  const editing = await alice.connect(made.id);
  const block = (type, text, marks, attrs = {}) => {
    const container = new Y.XmlElement('blockContainer');
    const content = new Y.XmlElement(type);
    for (const [k, v] of Object.entries(attrs)) content.setAttribute(k, v);
    const words = new Y.XmlText();
    words.insert(0, text, marks);
    content.insert(0, [words]);
    container.insert(0, [content]);
    return container;
  };
  const group = new Y.XmlElement('blockGroup');
  editing.doc.getXmlFragment('document-store').insert(0, [group]);
  group.insert(0, [
    block('heading', 'Findings', {}, { level: 1 }),
    block('paragraph', '<script>alert(1)</script> & more', { bold: true }),
    block('paragraph', 'a link', { link: { href: 'javascript:alert(2)' } }),
    block('bulletListItem', 'first'),
    block('bulletListItem', 'second'),
  ]);
  editing.doc.getMap('meta').set('title', 'Public <note>');
  await sleep(2600);
  const share = await alice.ok('POST', `/api/pages/${made.id}/shares`, { role: 'viewer', includeSubpages: true });
  const visit = (path, cookie = '') => fetch(BASE + path, { headers: { cookie }, redirect: 'manual' });
  const isApp = async (res) => (await res.text()).includes('<div id="root">');

  const first = await visit(`/s/${share.token}`);
  const html = await first.text();
  assert.match(html, /<h1>Public &#60;note&#62;<\/h1>/);
  assert.match(html, /<h2>Findings<\/h2>.*<strong>&#60;script&#62;alert\(1\)&#60;\/script&#62; &#38; more<\/strong>.*<ul><li>first<\/li><li>second<\/li><\/ul>/s);
  assert.doesNotMatch(html, /<script|javascript:|id="root"/);
  assert.match(first.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(first.headers.get('cache-control'), /no-store/);
  assert.match(first.headers.get('set-cookie'), new RegExp(share.token));
  assert.match((await visit(`/s/${share.token}/${hidden.id}`)).headers.get('server-timing') ?? '', /share;/, 'a subpage has its own page');
  assert.match((await visit(`/s/${share.token}`)).headers.get('server-timing'), /share;desc=cached/);
  // signed in, or asking for it: the app
  assert.ok(await isApp(await visit(`/s/${share.token}`, alice.cookieHeader)));
  assert.ok(await isApp(await visit(`/s/${share.token}?app=1`)));
  // a page the link doesn't cover, or that was closed to it, is never drawn
  assert.ok(await isApp(await visit(`/s/${share.token}/${sOther.id}`)));
  await alice.ok('PATCH', `/api/pages/${hidden.id}/share-role`, { role: 'none' });
  assert.ok(await isApp(await visit(`/s/${share.token}/${hidden.id}`)));
  assert.doesNotMatch(await (await visit(`/s/${share.token}`)).text(), new RegExp(hidden.id), 'nor listed');
  // an edit shows at the next visit after it is saved
  group.insert(group.length, [block('paragraph', 'added later')]);
  await sleep(2600);
  assert.match(await (await visit(`/s/${share.token}`)).text(), /added later/);
  // something only the app can show: the app
  group.insert(group.length, [block('paragraph', 'red', {}, { textColor: 'red' })]);
  await sleep(2600);
  assert.ok(await isApp(await visit(`/s/${share.token}`)));
  group.delete(group.length - 1, 1);
  await sleep(2600);
  assert.match(await (await visit(`/s/${share.token}`)).text(), /added later/);
  // removing text, with nothing else changing, is saved like any other edit
  group.delete(group.length - 1, 1);
  await sleep(2600);
  assert.doesNotMatch(await (await visit(`/s/${share.token}`)).text(), /added later/, 'a deletion is saved');
  // a removed link stops at once, although the page is still cached
  await alice.ok('DELETE', `/api/shares/${share.token}`);
  const gone = await visit(`/s/${share.token}`);
  assert.equal(gone.headers.get('set-cookie'), null);
  assert.ok(await isApp(gone));
  assert.ok(await isApp(await visit('/s/no-such-link')));
  editing.close();
}
console.log('✓ share links: ready-made pages for guests, escaped, permission-checked every time, the app for the rest');

// --- release audit: new endpoints, hardening ---
{
  // a private project never shows up in the sidebar tree, nor do its pages
  const aliceTree = await alice.ok('GET', `/api/workspaces/${ws.id}/tree`);
  assert.ok(aliceTree.projects.some((p) => p.id === secret.id), 'admin sees the private project');
  const secretPage = await alice.ok('POST', `/api/projects/${secret.id}/pages`, {});
  const carolWs = await carol.ok('GET', '/api/me');
  const carolTree = carolWs.workspaces?.some((w) => w.id === ws.id) ? await carol.ok('GET', `/api/workspaces/${ws.id}/tree`) : null;
  if (carolTree) assert.ok(!carolTree.projects.some((p) => p.id === secret.id) && !JSON.stringify(carolTree.pages).includes(secretPage.id), 'tree hides private projects');
  await alice.ok('PUT', `/api/projects/${secret.id}/members/${(await bob.ok('GET', '/api/me')).user.id}`, { role: null });
  const bobTree = await bob.ok('GET', `/api/workspaces/${ws.id}/tree`);
  assert.ok(!bobTree.projects.some((p) => p.id === secret.id) && !JSON.stringify(bobTree.pages).includes(secretPage.id), 'removed member sees nothing of the private project in the tree');

  // admin-only usage stats
  await bob.expect(403, 'GET', '/api/admin/stats');
  const stats = await alice.ok('GET', '/api/admin/stats');
  assert.ok(Array.isArray(stats.users) && stats.users.some((u) => u.requests_24h > 0), 'usage counts requests per user');
  assert.ok(stats.users.every((u) => !('password_hash' in u)), 'no secrets in stats');

  // inbox bundles the three lists
  const inbox = await bob.ok('GET', '/api/inbox');
  assert.ok(Array.isArray(inbox.notifications));
  await new Client('anon').expect(401, 'GET', '/api/inbox');

  // highlight style: author or admin only; values validated
  const hp = await bob.ok('POST', `/api/projects/${general.id}/pages`, {});
  const hl = await bob.ok('POST', `/api/pages/${hp.id}/comments`, { body: '', quote: 'text', quoteColor: 'yellow', quoteShape: 'highlight' });
  await bob.ok('PATCH', `/api/comments/${hl.id}`, { quoteColor: 'blue', quoteShape: 'underline' });
  assert.equal((await bob.ok('GET', `/api/pages/${hp.id}/comments`)).find((c) => c.id === hl.id).quote_shape, 'underline');
  await bob.expect(400, 'PATCH', `/api/comments/${hl.id}`, { quoteColor: 'javascript:alert(1)' });
  await bob.expect(400, 'PATCH', `/api/comments/${hl.id}`, { quoteShape: 'x' });
  await carol.expect(404, 'PATCH', `/api/comments/${hl.id}`, { quoteColor: 'red' });

  // private threads: replies and mentions keep the thread visible to who needs it, and unmentioned commenters cannot hijack it
  const priv = await alice.ok('POST', `/api/pages/${hp.id}/comments`, { body: 'for @Bob only', visibility: 'mentioned', mentionIds: [(await bob.ok('GET', '/api/me')).user.id] });
  assert.ok((await bob.ok('GET', `/api/pages/${hp.id}/comments`)).some((c) => c.id === priv.id), 'mentioned member sees the private thread');
  assert.ok(!(await alice.ok('GET', `/api/pages/${hp.id}/comments`)).every((c) => c.id !== priv.id), 'author sees it');
  await dave.expect(404, 'POST', `/api/pages/${hp.id}/comments`, { body: 'sneak in', threadId: priv.id });
  await dave.expect(404, 'PATCH', `/api/comments/${priv.id}`, { resolved: true });
  assert.ok(!(await dave.ok('GET', `/api/pages/${hp.id}/comments`)).some((c) => c.id === priv.id), 'unmentioned member cannot inject into private thread');

  // uploaded HTML/SVG can't run script in the app's origin
  const html = await alice.ok('POST', `/api/pages/${sPage.id}/files`, new TextEncoder().encode('<script>alert(1)</script>'), { 'content-type': 'text/html', 'x-filename': 'x.html' });
  const served = await fetch(BASE + html.url, { headers: { cookie: alice.cookieHeader } });
  assert.match(served.headers.get('content-disposition') ?? '', /^attachment/, 'html downloads instead of displaying');
  assert.match(served.headers.get('content-security-policy') ?? '', /sandbox/, 'files carry a sandbox policy');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  const svg = await alice.ok('POST', `/api/pages/${sPage.id}/files`, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), { 'content-type': 'image/svg+xml', 'x-filename': 'x.svg' });
  assert.match((await fetch(BASE + svg.url, { headers: { cookie: alice.cookieHeader } })).headers.get('content-disposition') ?? '', /^attachment/, 'svg downloads too');

  // cross-origin mutating API calls are blocked (including non-JSON uploads and sandboxed Origin: null)
  assert.equal((await fetch(`${BASE}/api/pages/${sPage.id}/files`, { method: 'POST', headers: { cookie: alice.cookieHeader, origin: 'https://evil.example', 'content-type': 'text/plain', 'content-length': '1', 'x-filename': 'a.txt' }, body: 'a' })).status, 403);
  assert.equal((await fetch(`${BASE}/api/pages/${sPage.id}/files`, { method: 'POST', headers: { cookie: alice.cookieHeader, origin: 'null', 'content-type': 'text/plain', 'content-length': '1', 'x-filename': 'a.txt' }, body: 'a' })).status, 403);
  assert.equal((await fetch(`${BASE}/api/settings/profile`, { method: 'PATCH', headers: { cookie: alice.cookieHeader, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'X' }) })).status, 403);

  // bad logins lock only the offending IP + email, never another IP for the same account
  const brute = new Client('brute');
  for (let i = 0; i < 10; i++) {
    assert.equal((await brute.call('POST', '/api/auth/login', { email: alice.email, password: `wrong-${i}` }, { 'cf-connecting-ip': '198.51.100.60' })).status, 401);
  }
  assert.equal((await brute.call('POST', '/api/auth/login', { email: alice.email, password: 'correct horse battery' }, { 'cf-connecting-ip': '198.51.100.60' })).status, 429);
  assert.equal((await brute.call('POST', '/api/auth/login', { email: alice.email, password: 'correct horse battery' }, { 'cf-connecting-ip': '198.51.100.61' })).status, 200);
  await brute.call('POST', '/api/auth/logout');

  // API answers are never cached; a cross-site socket is refused
  const cache = await fetch(BASE + '/api/auth/status');
  assert.equal(cache.headers.get('cache-control'), 'no-store');
  const refused = await new Promise((resolve) => {
    const sock = new WebSocket(BASE.replace('http', 'ws') + `/parties/page-room/${hp.id}`, { headers: { origin: 'https://evil.example', cookie: alice.cookieHeader } });
    sock.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    sock.on('open', () => { sock.close(); resolve(101); });
    sock.on('error', () => {});
  });
  assert.equal(refused, 403, 'cross-site live connection refused');

  console.log('✓ release audit: tree/stats/inbox access, highlight styles, private threads, file sandboxing, headers');
}

// --- knowledge graph: inline links, Obsidian [./note.md] citations, and clean #keywords ---
{
  const targetPage = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  const wikiPage = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  const citePage = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  const lt = await alice.connect(targetPage.id);
  lt.doc.getMap('meta').set('title', 'Architecture Spec');
  const lw = await alice.connect(wikiPage.id);
  lw.doc.getMap('meta').set('title', 'Glossary');
  const lc = await alice.connect(citePage.id);
  lc.doc.getMap('meta').set('title', 'Overview');
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  p.insert(0, [t]);
  lc.doc.getXmlFragment('document-store').push([p]);
  t.insert(0, 'Linked note', { link: { href: `/w/${ws.id}/p/${sPage.id}` } });
  t.insert(t.length, ' plus [./Architecture Spec.md] and [[Glossary]] #roadmap https://example.com/#ignored #42');
  await sleep(2500);
  lt.close();
  lw.close();
  lc.close();
  await sleep(300);
  const g = await alice.ok('GET', `/api/workspaces/${ws.id}/graph`);
  assert.ok(g.nodes.some((n) => n.id === citePage.id && n.kind === 'article'), 'cited article appears');
  assert.ok(g.edges.some((e) => e.source === citePage.id && e.target === sPage.id && e.kind === 'references'), 'Yjs inline link creates reference edge');
  assert.ok(g.edges.some((e) => e.source === citePage.id && e.target === targetPage.id && e.kind === 'references'), 'Obsidian [./note.md] citation creates reference edge');
  assert.ok(g.edges.some((e) => e.source === citePage.id && e.target === wikiPage.id && e.kind === 'references'), '[[note]] wikilink creates reference edge');
  assert.ok(g.nodes.some((n) => n.id === 'keyword:roadmap' && n.kind === 'keyword'), 'article #keyword appears');
  assert.ok(g.edges.some((e) => e.source === citePage.id && e.target === 'keyword:roadmap' && e.kind === 'tagged'), 'article connects to #keyword');
  assert.ok(!g.nodes.some((n) => n.id === 'keyword:ignored' || n.id === 'keyword:42'), 'URL #anchors and numeric #42 are not treated as keywords');
  console.log('✓ knowledge graph: inline links, [./note.md] citations, wikilinks and #keywords');
}

// --- workspace files: shared between pages, kept when a page goes, asked about when deleted ---
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // a second page that uses up2 too (page content is what says so, recorded when the page is saved)
  const page2 = gPage;
  const live2 = await alice.connect(page2.id);
  const frag = live2.doc.getXmlFragment('document-store');
  const block = new Y.XmlElement('image');
  block.setAttribute('url', up2.url);
  frag.insert(0, [block]);
  const onlyHere = await alice.ok('POST', `/api/pages/${sPage.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'only-here.png' });
  for (let i = 0; i < 40; i++) {
    const listed = (await alice.ok('GET', `/api/workspaces/${ws.id}/files`)).files.find((f) => f.id === up2.id);
    if (listed?.used_count >= 2) break;
    await sleep(750);
  }
  const listing = (await alice.ok('GET', `/api/workspaces/${ws.id}/files`)).files;
  assert.equal(listing.find((f) => f.id === up2.id).used_count, 2, 'a page that uses the file is recorded');
  assert.deepEqual(listing.find((f) => f.id === up2.id).used_in.map((p) => p.id).sort(), [sPage.id, page2.id].sort());
  const bobListing = (await bob.ok('GET', `/api/workspaces/${ws.id}/files`)).files;
  assert.equal(bobListing.find((f) => f.id === up2.id).used_count, 1, 'file counts do not reveal uses in private projects');
  assert.deepEqual(bobListing.find((f) => f.id === up2.id).used_in.map((p) => p.id), [page2.id]);
  assert.equal(listing.find((f) => f.id === onlyHere.id).used_count, 1);
  // Carol isn't in this workspace; Bob can't see files that only private pages use
  await carol.expect(404, 'GET', `/api/workspaces/${ws.id}/files`);
  // deleting a page: the preview says which files go with it and which are shared
  const preview = await alice.ok('GET', `/api/pages/${sPage.id}/delete-preview`);
  assert.equal(preview.pages, 2, 'the subpage counts');
  assert.equal(preview.files.find((f) => f.id === up2.id).shared, true);
  assert.equal(preview.files.find((f) => f.id === onlyHere.id).shared, false);
  // a file in use is not deleted by accident
  const warn = await alice.call('DELETE', `/api/files/${up2.id}`);
  assert.equal(warn.status, 409);
  assert.ok(warn.data.used_in.length === 2, 'the refusal says where it is used');
  // delete the page and its unshared files; the shared one stays
  const gone = await alice.ok('DELETE', `/api/pages/${sPage.id}?files=delete`);
  assert.deepEqual(gone, { filesDeleted: 3, filesKept: 1 }); // only-here.png and the html and svg uploads go; up2 is shared
  await alice.expect(404, 'GET', `/api/pages/${sChild.id}`);
  await alice.expect(404, 'GET', onlyHere.url);
  assert.ok(![...dav.files.keys()].some((k) => k.includes(onlyHere.id)), 'unshared file removed from storage');
  assert.deepEqual([...(await alice.ok('GET', up2.url))], [...png], 'the shared file survives the page');
  assert.equal((await alice.ok('GET', `/api/workspaces/${ws.id}/files`)).files.find((f) => f.id === up2.id).used_count, 1);
  assert.ok(![...dav.files.keys()].some((k) => k.includes(`/${sPage.id}/history/`)), 'history removed with the page');
  // by default a deleted page leaves its files in the workspace
  const lone = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  const loneFile = await alice.ok('POST', `/api/pages/${lone.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'lone.png' });
  assert.deepEqual(await alice.ok('DELETE', `/api/pages/${lone.id}?forever=1`), { filesDeleted: 0, filesKept: 0 });
  assert.deepEqual([...(await alice.ok('GET', loneFile.url))], [...png], 'kept when the page is deleted');
  const unused = (await alice.ok('GET', `/api/workspaces/${ws.id}/files`)).files.find((f) => f.id === loneFile.id);
  assert.equal(unused.used_count, 0, 'listed as unused');
  await bob.expect(403, 'DELETE', `/api/files/${loneFile.id}`).catch(() => bob.expect(404, 'DELETE', `/api/files/${loneFile.id}`));
  await alice.ok('DELETE', `/api/files/${loneFile.id}`); // nothing uses it: no warning
  live2.close();
  // deleting a whole workspace clears its folder in the storage
  const bobPage2 = await bob.ok('POST', `/api/projects/${bobProject.id}/pages`, {});
  await bob.ok('POST', `/api/pages/${bobPage2.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'b.png' });
  assert.ok([...dav.files.keys()].some((k) => k.startsWith(`/shared/cloud-doc/${bobWs.id}/`)));
  await bob.ok('DELETE', `/api/workspaces/${bobWs.id}`);
  assert.ok(![...dav.files.keys()].some((k) => k.startsWith(`/shared/cloud-doc/${bobWs.id}/`)), "a deleted workspace's files leave the storage");
  await alice.ok('DELETE', `/api/admin/shared-storages/${shared.id}/grants/${bob.id}`);
  await alice.ok('DELETE', `/api/admin/shared-storages/${shared.id}`);
  console.log('✓ workspace files: shared between pages, kept or deleted with the page, warned when in use');
}

// --- free-plan economy: live mode, quiet highlight moves ---
{
  const proj = (await alice.ok('GET', `/api/workspaces/${ws.id}/projects`)).find((x) => x.name === 'General') ?? general;
  const pg = await alice.ok('POST', `/api/projects/${proj.id}/pages`, {});
  const modes = (provider) => {
    const seen = [];
    provider.on('custom-message', (m) => { const n = JSON.parse(m); if (n.type === 'mode') seen.push(n.live); });
    return seen;
  };
  let aModes;
  const a1 = await alice.connect(pg.id, (p) => (aModes = modes(p)));
  await sleep(500);
  assert.deepEqual(aModes, [false], 'one writer is quiet');
  let bModes;
  const b1 = await bob.connect(pg.id, (p) => (bModes = modes(p)));
  await sleep(700);
  assert.deepEqual(bModes, [true], 'a newcomer is told the room is live at once');
  assert.equal(aModes.at(-1), true, 'two writers are live');
  b1.close();
  await sleep(1000);
  assert.equal(aModes.at(-1), false, 'back to quiet when the second writer leaves');
  // highlight moves: one request, editors only, no live notice, unchanged rows untouched
  write(a1.doc, 'hello world');
  const th = await alice.ok('POST', `/api/pages/${pg.id}/comments`, { body: 'look', quote: 'world', quoteStart: 6, quoteEnd: 11 });
  const notices = [];
  a1.provider.on('custom-message', (m) => notices.push(JSON.parse(m).type));
  await alice.ok('PATCH', `/api/pages/${pg.id}/anchors`, { anchors: [{ id: th.id, start: 8, end: 13, quote: 'world' }, { id: 'nope', start: 1, end: 2 }] });
  const moved = (await alice.ok('GET', `/api/pages/${pg.id}/comments`)).find((c) => c.id === th.id);
  assert.deepEqual([moved.quote_start, moved.quote_end], [8, 13]);
  await sleep(500);
  assert.ok(!notices.includes('comments'), 'moving a highlight does not make everyone reload');
  await carol.call('PATCH', `/api/pages/${pg.id}/anchors`, { anchors: [] }).then((r) => assert.ok(r.status >= 400, 'outsiders cannot move highlights'));
  a1.close();
  console.log('✓ live mode follows the number of writers; highlight moves are one quiet request');
}

// --- migrate a workspace between storages, back it up, restore it ---
{
  const proj = (await alice.ok('GET', `/api/workspaces/${ws.id}/projects`))[0];
  const pg = await alice.ok('POST', `/api/projects/${proj.id}/pages`, {});
  const up = await alice.ok('POST', `/api/pages/${pg.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'moveme.png' });
  const live = await alice.connect(pg.id);
  live.doc.getMap('meta').set('title', 'Backup me');
  const img = new Y.XmlElement('image');
  img.setAttribute('url', up.url);
  live.doc.getXmlFragment('document-store').push([img]);
  write(live.doc, 'precious words');
  await alice.ok('POST', `/api/pages/${pg.id}/comments`, { body: `see ![](${up.url})`, quote: 'precious', quoteStart: 0, quoteEnd: 8 });
  await alice.ok('POST', `/api/pages/${pg.id}/versions`);
  await sleep(3000); // the room saves and indexes
  // migrate acme -> home
  let r = await alice.ok('POST', `/api/workspaces/${ws.id}/migrate`, { toStorageId: home.id, removeOld: true, start: true, skip: [] });
  for (let i = 0; !r.done && i < 50; i++) r = await alice.ok('POST', `/api/workspaces/${ws.id}/migrate`, { toStorageId: home.id, removeOld: true, start: false, skip: [] });
  assert.ok(r.done && r.failed.length === 0, 'everything moved');
  assert.deepEqual((await alice.ok('GET', `/api/workspaces/${ws.id}/storages`)).assigned, [home.id], 'bound to the new storage');
  assert.deepEqual([...(await alice.ok('GET', up.url))], [...png], 'file readable from the new storage');
  assert.ok([...dav.files.keys()].some((k) => k.includes(`/alice/cloud-doc/${ws.id}/files/${up.id}`)), 'copy is in the new storage');
  assert.ok(![...dav.files.keys()].some((k) => k.includes(`/alice-acme/cloud-doc/${ws.id}/files/${up.id}`)), 'old copy removed');
  await bob.expect(403, 'POST', `/api/workspaces/${ws.id}/migrate`, { toStorageId: home.id, start: true });
  // back up to home
  let b = await alice.ok('POST', `/api/workspaces/${ws.id}/backup`, { storageId: home.id });
  const folder = b.folder;
  for (let i = 0; !b.done && i < 80; i++) b = await alice.ok('POST', `/api/workspaces/${ws.id}/backup`, { storageId: home.id, folder, state: b.state });
  assert.ok(b.done, 'backup finished');
  if (process.env.DEBUG_BACKUP) console.log([...dav.files.entries()].filter(([k]) => k.includes(`/cloud-doc-backups/${folder}/`)).map(([k, v]) => `${k.split(folder + '/')[1]} (${v.body.length} B)`).join('\n'));
  assert.ok([...dav.files.keys()].some((k) => k.endsWith(`/cloud-doc-backups/${folder}/manifest.json`)));
  const listed = await alice.ok('GET', `/api/storages/${home.id}/backups`);
  assert.ok(listed.some((x) => x.folder === folder && x.complete), 'listed as a complete backup');
  await bob.expect(400, 'POST', `/api/workspaces/${ws.id}/backup`, { storageId: home.id }).catch(() => undefined);
  // restore as a new workspace
  let im = await alice.ok('POST', '/api/import', { storageId: home.id, folder, targetStorageId: home.id });
  for (let i = 0; !im.done && i < 80; i++) im = await alice.ok('POST', '/api/import', { storageId: home.id, folder, targetStorageId: home.id, state: im.state });
  assert.ok(im.done);
  assert.deepEqual(im.state.failed, [], 'nothing failed');
  const newWid = im.state.workspaceId;
  const tree = await alice.ok('GET', `/api/workspaces/${newWid}/tree`);
  const restored = Object.values(tree.pages).flat().find((p) => p.title === 'Backup me');
  assert.ok(restored, 'the page came back with its title');
  const rl = await alice.connect(restored.id);
  assert.match(text(rl.doc), /precious words/);
  const newImg = rl.doc.getXmlFragment('document-store').toArray().find((n) => n instanceof Y.XmlElement && n.nodeName === 'image');
  const newUrl = newImg.getAttribute('url');
  assert.notEqual(newUrl, up.url, 'the image now points at the restored file');
  assert.deepEqual([...(await alice.ok('GET', newUrl))], [...png], 'restored file is readable');
  const cs = await alice.ok('GET', `/api/pages/${restored.id}/comments`);
  assert.equal(cs.length, 1);
  assert.ok(cs[0].body.includes(newUrl), 'comment links follow the new file');
  assert.equal((await alice.ok('GET', `/api/pages/${restored.id}/versions`)).length >= 1, true, 'history came back');
  rl.close();
  live.close();
  await alice.ok('DELETE', `/api/workspaces/${newWid}`);
  console.log('✓ migrate between storages, back up to a storage, restore as a new workspace');
}

// --- export/import at scale: many steps, nesting, missing files, safety ---
{
  const big = await alice.ok('POST', '/api/workspaces', { name: `Big ${run}`, storageId: home.id });
  await alice.ok('POST', `/api/workspaces/${big.id}/members`, { email: bob.email, role: 'member' });
  const proj = (await alice.ok('GET', `/api/workspaces/${big.id}/projects`))[0];
  // 30 pages in a 3-level tree: 5 roots, each with 4 children, the first child with a grandchild
  const created = [];
  for (let r = 0; r < 5; r++) {
    const root = await alice.ok('POST', `/api/projects/${proj.id}/pages`, { parentId: null });
    created.push(root);
    for (let c = 0; c < 4; c++) created.push(await alice.ok('POST', `/api/projects/${proj.id}/pages`, { parentId: root.id }));
  }
  const kid = created[1];
  const grand = [];
  for (let g = 0; g < 5; g++) grand.push(await alice.ok('POST', `/api/projects/${proj.id}/pages`, { parentId: kid.id }));
  const pages = [...created, ...grand];
  const first = pages[0];
  // 14 files on the first page; one is referenced from a link mark in the text
  const files = [];
  for (let i = 0; i < 14; i++) files.push(await alice.ok('POST', `/api/pages/${first.id}/files`, png, { 'content-type': 'image/png', 'x-filename': `f${i}.png` }));
  const live = await alice.connect(first.id);
  live.doc.getMap('meta').set('title', 'Root with links');
  const para = new Y.XmlElement('paragraph');
  const linked = new Y.XmlText();
  para.insert(0, [linked]);
  live.doc.getXmlFragment('document-store').push([para]);
  linked.insert(0, 'download', { link: { href: files[3].url } });
  // 70 comments (3 pages of export), some replies
  const roots = [];
  for (let i = 0; i < 40; i++) roots.push(await alice.ok('POST', `/api/pages/${first.id}/comments`, { body: `c${i}`, quote: 'x', quoteStart: i, quoteEnd: i + 1 }));
  for (let i = 0; i < 30; i++) await alice.ok('POST', `/api/pages/${first.id}/comments`, { body: `r${i}`, threadId: roots[i % 40].id });
  // 8 history versions
  for (let i = 0; i < 8; i++) await alice.ok('POST', `/api/pages/${first.id}/versions`);
  await sleep(2500);
  // one file whose bytes are gone from the storage
  const lost = files[5];
  for (const k of [...dav.files.keys()]) if (k.includes(`/${lost.id}-`)) dav.files.delete(k);

  // Saving a page can add an automatic version beside the eight asked for, so count what is really there.
  const versionCount = (await alice.ok('GET', `/api/pages/${first.id}/versions`)).length;
  assert.ok(versionCount >= 8, 'the asked-for versions exist');

  const steps = { pages: 0, comments: 0, files: 0, versions: 0, finish: 0 };
  let b = await alice.ok('POST', `/api/workspaces/${big.id}/backup`, { storageId: home.id });
  assert.deepEqual(b.totals, { pages: 30, comments: 70, files: 14, versions: versionCount }, 'totals counted up front');
  const folder = b.folder;
  while (!b.done) {
    steps[b.state.phase]++; if (process.env.DEBUG_BACKUP) console.log(JSON.stringify({ ...b.state, skipped: undefined }));
    b = await alice.ok('POST', `/api/workspaces/${big.id}/backup`, { storageId: home.id, folder, state: b.state });
    assert.ok(Object.values(steps).reduce((x, y) => x + y) < 100, 'export terminates');
  }
  assert.ok(steps.pages >= 3 && steps.comments >= 3 && steps.files >= 3 && steps.versions >= 2, `chunked into several steps ${JSON.stringify(steps)}`);
  assert.equal(b.skipped.length, 1, 'the unreadable file is reported, not fatal');
  assert.equal(b.skipped[0].id, lost.id);
  const manifest = JSON.parse(new TextDecoder().decode(dav.files.get([...dav.files.keys()].find((k) => k.endsWith(`${folder}/manifest.json`))).body));
  assert.deepEqual(manifest.counts, { pages: 30, comments: 70, files: 14, versions: versionCount });
  assert.equal(manifest.complete, true);

  // safety on export
  await bob.expect(403, 'POST', `/api/workspaces/${big.id}/backup`, { storageId: home.id });
  await alice.expect(400, 'POST', `/api/workspaces/${big.id}/backup`, { storageId: home.id, folder: '../etc' });
  await bob.expect(400, 'POST', '/api/import', { storageId: home.id, folder, targetStorageId: home.id }); // not Bob's storage
  await alice.expect(400, 'POST', '/api/import', { storageId: home.id, folder: '../x', targetStorageId: home.id });
  await alice.expect(422, 'POST', '/api/import', { storageId: home.id, folder: 'does-not-exist', targetStorageId: home.id }).catch(() => undefined);

  // import it, twice (same name): both work and don't collide
  const importIt = async (extra = {}) => {
    let im = await alice.ok('POST', '/api/import', { storageId: home.id, folder, targetStorageId: home.id, ...extra });
    const wid = im.state.workspaceId;
    let n = 0;
    while (!im.done) {
      im = await alice.ok('POST', '/api/import', { storageId: home.id, folder, targetStorageId: home.id, state: im.state });
      assert.ok(++n < 100, 'import terminates');
    }
    return { wid, im };
  };
  const one = await importIt({ restoreMembers: true });
  const two = await importIt();
  assert.notEqual(one.wid, two.wid);
  assert.equal(one.im.state.failed.length, 1, 'only the file that was lost fails');
  assert.match(one.im.state.failed[0].error, /not in the backup/);
  const names = (await alice.ok('GET', '/api/me')).workspaces.map((w) => w.name);
  assert.equal(new Set(names).size, names.length, 'restored workspaces get distinct names');

  const treeOf = async (wid) => Object.values((await alice.ok('GET', `/api/workspaces/${wid}/tree`)).pages).flat();
  const orig = await treeOf(big.id);
  const back = await treeOf(one.wid);
  assert.equal(back.length, 30, 'every page came back');
  const depth = (list, p) => (p.parent_id ? 1 + depth(list, list.find((x) => x.id === p.parent_id)) : 0);
  const shape = (list) => list.map((p) => depth(list, p)).sort().join('');
  assert.equal(shape(back), shape(orig), 'the tree has the same shape');
  assert.ok(back.every((p) => !orig.some((o) => o.id === p.id)), 'restored pages have their own ids');
  const root = back.find((p) => p.title === 'Root with links');
  assert.ok(root, 'titles survive');
  assert.equal((await alice.ok('GET', `/api/pages/${root.id}/comments`)).length, 70, 'all comments, replies included');
  const cs = await alice.ok('GET', `/api/pages/${root.id}/comments`);
  assert.equal(cs.filter((c) => c.thread_id !== c.id).length, 30);
  assert.ok(cs.filter((c) => c.thread_id !== c.id).every((c) => cs.some((t) => t.id === c.thread_id)), 'replies stay in their threads');
  assert.equal((await alice.ok('GET', `/api/pages/${root.id}/versions`)).length >= 8, true, 'history came back');
  const rl = await alice.connect(root.id);
  const textNode = rl.doc.getXmlFragment('document-store').toArray()[0].toArray()[0];
  const href = textNode.toDelta()[0].attributes.link.href;
  assert.ok(href.startsWith('/api/files/') && href !== files[3].url, 'the link mark points at the restored file');
  assert.deepEqual([...(await alice.ok('GET', href))], [...png]);
  rl.close();
  const members = (await alice.ok('GET', `/api/workspaces/${one.wid}/members`)).members.map((m) => m.email);
  assert.ok(members.includes(bob.email), 'members restored when asked');
  assert.ok(!(await alice.ok('GET', `/api/workspaces/${two.wid}/members`)).members.some((m) => m.email === bob.email), 'and not when not asked');

  // the copy stands on its own: delete the original workspace and read the restored file
  live.close();
  await alice.ok('DELETE', `/api/workspaces/${big.id}`);
  assert.deepEqual([...(await alice.ok('GET', href))], [...png], 'restored files survive deleting the original');
  // an unfinished backup (no manifest) is refused
  for (const k of [...dav.files.keys()]) if (k.endsWith(`${folder}/manifest.json`)) dav.files.delete(k);
  await alice.expect(404, 'POST', '/api/import', { storageId: home.id, folder, targetStorageId: home.id }).catch(() => undefined);
  const listed = await alice.ok('GET', `/api/storages/${home.id}/backups`);
  assert.ok(listed.some((x) => x.folder === folder && !x.complete), 'a folder without a manifest is listed as unfinished');
  await alice.ok('DELETE', `/api/workspaces/${one.wid}`);
  await alice.ok('DELETE', `/api/workspaces/${two.wid}`);
  console.log('✓ export/import at scale: chunked steps, nesting, replies, history, links, missing file, safety');
}

// --- storage address: server URL + folder path, checked and created ---
{
  const form = { name: 'Split', baseUrl: dav.url, path: 'made/by/test', username: dav.user, password: dav.pass };
  let r = await alice.ok('POST', '/api/storages/test', form);
  assert.equal(r.ok, false);
  assert.equal(r.missing, true, 'a missing folder is reported as such, not as an error');
  assert.ok(![...dav.dirs].some((d) => d.includes('/made/')), 'testing alone creates nothing');
  r = await alice.ok('POST', '/api/storages/test', { ...form, create: true });
  assert.ok(r.ok && r.created, 'the folder is created on request');
  assert.ok([...dav.dirs].some((d) => d.startsWith('/made/by/test')), 'every level exists');
  r = await alice.ok('POST', '/api/storages/test', form);
  assert.ok(r.ok && !r.created, 'now it is just connected');
  assert.match((await alice.ok('POST', '/api/storages/test', { ...form, password: 'nope' })).message, /username or password/);
  assert.match((await alice.ok('POST', '/api/storages/test', { ...form, baseUrl: `${dav.url}/no-such-server-root` })).message, /Server URL not found/);
  // saving creates the folder too, and the address comes back split
  const saved = await alice.ok('POST', '/api/users/me/storages', { ...form, path: 'saved/on/create' });
  assert.ok([...dav.dirs].some((d) => d.startsWith('/saved/on/create')), 'saving makes the folder');
  assert.equal(saved.baseUrl, dav.url);
  assert.equal(saved.path, 'saved/on/create');
  assert.equal(saved.url, `${dav.url}/saved/on/create`);
  await alice.expect(400, 'POST', '/api/users/me/storages', { ...form, path: '../escape' });
  await alice.expect(400, 'POST', '/api/users/me/storages', { ...form, password: 'wrong', path: 'x/y' });
  // editing the folder moves the address; the old whole-URL form still works
  const moved = await alice.ok('PATCH', `/api/storages/${saved.id}`, { path: 'saved/elsewhere' });
  assert.equal(moved.path, 'saved/elsewhere');
  assert.ok([...dav.dirs].some((d) => d.startsWith('/saved/elsewhere')));
  const legacy = await alice.ok('POST', '/api/users/me/storages', { name: 'Whole', url: `${dav.url}/alice`, username: dav.user, password: dav.pass });
  assert.equal(legacy.path, '');
  assert.ok((await alice.ok('POST', `/api/storages/${legacy.id}/test`, {})).ok);
  // the admin's shared storages use the same address handling
  const sh = await alice.ok('POST', '/api/admin/shared-storages', { name: 'Shared split', baseUrl: dav.url, path: 'shared/made', username: dav.user, password: dav.pass });
  assert.ok([...dav.dirs].some((d) => d.startsWith('/shared/made')));
  await alice.ok('DELETE', `/api/admin/shared-storages/${sh.id}`);
  for (const id of [saved.id, legacy.id]) await alice.ok('DELETE', `/api/storages/${id}`);
  console.log('✓ storage address: server URL + folder, checked, created on test or save');
}

// --- admin R2 S3 storage, live workspace sync, storage check/scan and live restore ---
{
  const s3 = await startS3();
  await bob.expect(403, 'POST', '/api/users/me/storages', {
    kind: 'r2_s3',
    name: 'Bob R2',
    baseUrl: s3.url,
    path: 'bob',
    username: s3.accessKey,
    password: s3.secretKey,
  });
  const r2 = await alice.ok('POST', '/api/admin/shared-storages', {
    kind: 'r2_s3',
    name: 'Admin R2 Bucket',
    baseUrl: s3.url,
    path: 'org-prefix',
    username: s3.accessKey,
    password: s3.secretKey,
  });
  assert.equal(r2.kind, 'r2_s3');
  assert.equal(r2.hasPassword, true);
  assert.equal('password' in r2, false, 'S3 secret key is never returned');
  assert.equal((await alice.ok('POST', `/api/admin/shared-storages/${r2.id}/test`, {})).ok, true);
  await alice.ok('PUT', `/api/admin/shared-storages/${r2.id}/grants/${alice.id}`, { limitBytes: null });

  const r2Ws = await alice.ok('POST', '/api/workspaces', { name: `R2Live ${run}`, storageId: r2.id });
  const r2Proj = (await alice.ok('GET', `/api/workspaces/${r2Ws.id}/projects`))[0];
  const r2Page = await alice.ok('POST', `/api/projects/${r2Proj.id}/pages`, {});
  const live = await alice.connect(r2Page.id);
  live.doc.getMap('meta').set('title', 'R2 Synced Article');
  write(live.doc, 'Stored in R2 for full recovery #r2sync');
  await alice.ok('POST', `/api/pages/${r2Page.id}/comments`, { body: 'Synced discussion on R2' });
  await alice.ok('POST', `/api/pages/${r2Page.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'r2pic.png' });
  await sleep(300);
  live.close();

  const syncRes = await alice.ok('POST', `/api/workspaces/${r2Ws.id}/sync-storage`, { offset: 0 });
  assert.equal(syncRes.done, true);
  assert.ok(s3.objects.has(`org-prefix/cloud-doc/${r2Ws.id}/workspace.json`), 'workspace metadata synced to R2');
  assert.ok(s3.objects.has(`org-prefix/cloud-doc/${r2Ws.id}/pages/${r2Page.id}.ydoc`), 'article .ydoc synced to R2');
  assert.ok(s3.objects.has(`org-prefix/cloud-doc/${r2Ws.id}/pages/${r2Page.id}.comments.json`), 'comments synced to R2');

  const scan = await alice.ok('GET', `/api/storages/${r2.id}/scan`);
  assert.equal(scan.check.ok, true);
  const foundLive = scan.items.find((x) => x.kind === 'live' && x.folder === r2Ws.id);
  assert.ok(foundLive && foundLive.complete && foundLive.counts.pages === 1 && foundLive.counts.files === 1, 'storage scan finds synced workspace');

  let im = await alice.ok('POST', '/api/import', { kind: 'live', storageId: r2.id, folder: r2Ws.id, targetStorageId: r2.id });
  for (let i = 0; !im.done && i < 40; i++) {
    im = await alice.ok('POST', '/api/import', { kind: 'live', storageId: r2.id, folder: r2Ws.id, targetStorageId: r2.id, state: im.state });
  }
  assert.equal(im.done, true);
  assert.deepEqual(im.state.failed, []);
  const restoredWsId = im.state.workspaceId;
  const restoredTree = await alice.ok('GET', `/api/workspaces/${restoredWsId}/tree`);
  const restoredPg = Object.values(restoredTree.pages).flat().find((p) => p.title === 'R2 Synced Article');
  assert.ok(restoredPg, 'restored workspace has synced article');
  const rl = await alice.connect(restoredPg.id);
  assert.match(text(rl.doc), /Stored in R2 for full recovery/);
  rl.close();
  const restoredComments = await alice.ok('GET', `/api/pages/${restoredPg.id}/comments`);
  assert.equal(restoredComments.length, 1);
  assert.equal(restoredComments[0].body, 'Synced discussion on R2');
  const restoredFiles = await alice.ok('GET', `/api/pages/${restoredPg.id}/files`);
  assert.equal(restoredFiles.length, 1);
  assert.deepEqual([...(await alice.ok('GET', restoredFiles[0].url))], [...png], 'restored R2 file readable');

  // Multi-user tenant isolation on the SAME shared storage
  await alice.ok('PUT', `/api/admin/shared-storages/${r2.id}/grants/${bob.id}`, { limitBytes: null });
  const bobR2Ws = await bob.ok('POST', '/api/workspaces', { name: `Bob R2 ${run}`, storageId: r2.id });
  const bobR2Proj = (await bob.ok('GET', `/api/workspaces/${bobR2Ws.id}/projects`))[0];
  const bobR2Page = await bob.ok('POST', `/api/projects/${bobR2Proj.id}/pages`, {});
  const bobLive = await bob.connect(bobR2Page.id);
  bobLive.doc.getMap('meta').set('title', 'Bob Private Note');
  write(bobLive.doc, 'Secret content belonging only to Bob');
  await sleep(250);
  bobLive.close();
  await bob.ok('POST', `/api/workspaces/${bobR2Ws.id}/sync-storage`, { offset: 0 });

  const bobScan = await bob.ok('GET', `/api/storages/${r2.id}/scan`);
  assert.ok(bobScan.items.some((x) => x.folder === bobR2Ws.id), 'Bob sees his own synced workspace');
  assert.equal(bobScan.items.some((x) => x.folder === r2Ws.id || x.folder === restoredWsId), false, 'Bob cannot see Alice workspaces on shared storage');

  const aliceScan2 = await alice.ok('GET', `/api/storages/${r2.id}/scan`);
  assert.ok(aliceScan2.items.some((x) => x.folder === r2Ws.id), 'Alice sees her own synced workspace');
  assert.equal(aliceScan2.items.some((x) => x.folder === bobR2Ws.id), false, 'Alice cannot see Bob workspace on shared storage');

  await bob.expect(403, 'POST', '/api/import', { kind: 'live', storageId: r2.id, folder: r2Ws.id, targetStorageId: r2.id });
  await alice.expect(403, 'POST', '/api/import', { kind: 'live', storageId: r2.id, folder: bobR2Ws.id, targetStorageId: r2.id });

  await bob.ok('DELETE', `/api/workspaces/${bobR2Ws.id}`);
  await alice.ok('DELETE', `/api/admin/shared-storages/${r2.id}/grants/${bob.id}`);

  // D1 & DO usage metrics + cold DO offload to storage & transparent lazy re-hydration
  const statsBefore = await alice.ok('GET', '/api/admin/stats');
  assert.ok(statsBefore.d1 && statsBefore.d1.bytes > 0 && statsBefore.d1.rows.pages >= 2, 'admin stats report D1 usage');
  assert.ok(statsBefore.durableObjects && statsBefore.durableObjects.warmRooms >= 1, 'admin stats report DO room count');
  await bob.expect(403, 'POST', '/api/admin/maintenance/offload-cold', { minIdleDays: 0 });

  let offloadedTotal = 0;
  let freedTotal = 0;
  for (let i = 0; i < 15; i++) {
    const off = await alice.ok('POST', '/api/admin/maintenance/offload-cold', { minIdleDays: 0 });
    offloadedTotal += off.offloadedPages;
    freedTotal += off.freedBytes;
    if (off.offloadedPages === 0 || off.remainingWarm === 0) break;
  }
  assert.ok(offloadedTotal >= 1 && freedTotal > 0, 'cold DO pages moved to object storage');
  const statsAfter = await alice.ok('GET', '/api/admin/stats');
  assert.ok(statsAfter.durableObjects.coldRooms >= 1 && statsAfter.durableObjects.coldBytes > 0, 'cold offloaded pages tracked in stats');

  // Snapshot read serves directly from storage without breaking, and opening live re-hydrates transparently
  const coldSnap = await alice.ok('GET', `/api/pages/${restoredPg.id}/snapshot`);
  assert.ok(coldSnap.byteLength > 0, 'cold page snapshot serves from storage');
  const rehydrated = await alice.connect(restoredPg.id);
  assert.match(text(rehydrated.doc), /Stored in R2 for full recovery/, 'cold page re-hydrates seamlessly on open');
  write(rehydrated.doc, 'Edited after cold re-hydration');
  await sleep(300);
  rehydrated.close();
  const afterEdit = await alice.connect(restoredPg.id);
  assert.match(text(afterEdit.doc), /Edited after cold re-hydration/, 'edit after cold re-hydration persists');
  afterEdit.close();

  await alice.ok('DELETE', `/api/workspaces/${restoredWsId}`);
  await alice.ok('DELETE', `/api/workspaces/${r2Ws.id}`);
  assert.equal([...s3.objects.keys()].filter((k) => k.includes(r2Ws.id)).length, 0, 'workspace delete cleans R2 prefix');
  await alice.ok('DELETE', `/api/admin/shared-storages/${r2.id}/grants/${alice.id}`);
  await alice.ok('DELETE', `/api/admin/shared-storages/${r2.id}`);
  s3.close();
  console.log('✓ admin R2 S3 storage, tenant isolation, auto-sync rate limit, DO/D1 stats & cold offload');
}

// --- workspace limits: a limited playground that can't be abused ---
{
  const lim = await alice.ok('POST', '/api/workspaces', { name: `Playground ${run}`, storageId: home.id });
  await alice.ok('POST', `/api/workspaces/${lim.id}/members`, { email: bob.email, role: 'member' });
  const proj = (await alice.ok('GET', `/api/workspaces/${lim.id}/projects`))[0];
  const usage = () => alice.ok('GET', `/api/workspaces/${lim.id}/usage`);
  const bytes = (n) => new Uint8Array(n).fill(7);
  const upload = (page, n, name = 'x.bin') => alice.call('POST', `/api/pages/${page}/files`, bytes(n), { 'content-type': 'application/octet-stream', 'x-filename': name });

  // only the instance admin sets limits; owners can see usage, plain members can't
  await bob.expect(403, 'PUT', `/api/workspaces/${lim.id}/limits`, { storageLimit: 5000 });
  await bob.expect(403, 'GET', `/api/workspaces/${lim.id}/usage`);
  await alice.expect(400, 'PUT', `/api/workspaces/${lim.id}/limits`, { storageLimit: -5 });
  await alice.expect(400, 'PUT', `/api/workspaces/${lim.id}/limits`, { maxPages: 'lots' });
  assert.deepEqual(await alice.ok('PUT', `/api/workspaces/${lim.id}/limits`, { storageLimit: 5000, maxPages: 4 }), { storageLimit: 5000, maxPages: 4, maxComments: null });
  assert.equal((await usage()).storageLimit, 5000);

  // storage: two 2000-byte files fit, a third doesn't, and nothing is left behind by the refusal
  const pg = await alice.ok('POST', `/api/projects/${proj.id}/pages`, {});
  const f1 = await upload(pg.id, 2000, 'one.bin');
  assert.equal(f1.status, 201);
  assert.equal((await upload(pg.id, 2000, 'two.bin')).status, 201);
  const refused = await upload(pg.id, 2000, 'three.bin');
  assert.equal(refused.status, 413);
  assert.match(refused.data.error, /storage limit/);
  assert.equal((await usage()).files, 4000, 'a refused upload is not counted');
  assert.equal((await usage()).fileCount, 2);
  assert.ok(![...dav.files.keys()].some((k) => k.includes('three.bin')), 'and leaves nothing in the storage');

  // abuse: many uploads at once can't squeeze past the limit (1000 bytes free, 600-byte files)
  const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => upload(pg.id, 600, `burst-${i}.bin`)));
  const got = burst.filter((r) => r.status === 201).length;
  const after = await usage();
  assert.ok(after.bytes <= 5000, `parallel uploads stay within the limit (used ${after.bytes} of 5000)`);
  assert.equal(after.files, 4000 + got * 600, 'and what is counted is exactly what was accepted');
  assert.ok(got <= 1 && burst.every((r) => r.status === 201 || r.status === 413));
  // rolled-back uploads leave no blobs behind
  assert.equal([...dav.files.keys()].filter((k) => k.includes(`/${lim.id}/files/`)).length, after.fileCount, 'every stored blob has a row');

  // deleting frees room
  await alice.ok('DELETE', `/api/files/${f1.data.id}?force=1`);
  assert.equal((await upload(pg.id, 1900, 'again.bin')).status, 201);

  // history counts too: with the workspace exactly full, a named version is refused
  const nowUsed = (await usage()).bytes;
  await alice.ok('PUT', `/api/workspaces/${lim.id}/limits`, { storageLimit: nowUsed });
  const ver = await alice.call('POST', `/api/pages/${pg.id}/versions`);
  assert.equal(ver.status, 413, 'a new history version is refused when the workspace is full');
  await alice.ok('PUT', `/api/workspaces/${lim.id}/limits`, { storageLimit: nowUsed + 100000 });
  assert.equal((await alice.call('POST', `/api/pages/${pg.id}/versions`)).status, 201, 'and accepted once there is room');
  assert.ok((await usage()).history > 0, 'history is part of what the workspace uses');

  // pages: the limit holds, also against a burst
  await alice.ok('PUT', `/api/workspaces/${lim.id}/limits`, { storageLimit: null, maxPages: 6 });
  const made = await Promise.all(Array.from({ length: 10 }, () => alice.call('POST', `/api/projects/${proj.id}/pages`, {})));
  assert.ok(made.every((r) => r.status === 201 || r.status === 403));
  assert.equal((await usage()).pages, 6, 'never more pages than the limit, even when created at once');
  assert.equal((await alice.call('POST', `/api/projects/${proj.id}/pages`, {})).status, 403);

  // no limit again
  await alice.ok('PUT', `/api/workspaces/${lim.id}/limits`, { storageLimit: null, maxPages: null });
  assert.equal((await alice.call('POST', `/api/projects/${proj.id}/pages`, {})).status, 201);
  assert.equal((await upload(pg.id, 3000)).status, 201);

  // one file may not weigh more than the instance's cap
  await bob.expect(403, 'PUT', '/api/admin/settings', { maxFileBytes: 100 });
  assert.equal((await alice.ok('PUT', '/api/admin/settings', { maxFileBytes: 1500 })).maxFileBytes, 1500);
  assert.equal((await upload(pg.id, 2000)).status, 413);
  assert.equal((await upload(pg.id, 1000)).status, 201);
  await alice.ok('PUT', '/api/admin/settings', { maxFileBytes: null });
  assert.equal((await upload(pg.id, 2000)).status, 201);

  // limits a NEW workspace starts with (the playground's defaults)
  const set = await alice.ok('PUT', '/api/admin/settings', { defaultStorageLimit: 7777, defaultMaxPages: 9 });
  assert.deepEqual([set.defaultStorageLimit, set.defaultMaxPages], [7777, 9]);
  const fresh = await alice.ok('POST', '/api/workspaces', { name: `Fresh ${run}`, storageId: home.id });
  const freshUsage = await alice.ok('GET', `/api/workspaces/${fresh.id}/usage`);
  assert.deepEqual([freshUsage.storageLimit, freshUsage.maxPages], [7777, 9], 'a new workspace starts with the default limits');
  assert.equal((await usage()).storageLimit, null, 'existing workspaces keep their own');
  await alice.ok('PUT', '/api/admin/settings', { defaultStorageLimit: null, defaultMaxPages: null });
  const free = await alice.ok('POST', '/api/workspaces', { name: `Free ${run}`, storageId: home.id });
  assert.equal((await alice.ok('GET', `/api/workspaces/${free.id}/usage`)).storageLimit, null);
  for (const w of [lim, fresh, free]) await alice.ok('DELETE', `/api/workspaces/${w.id}`);
  console.log('✓ workspace limits: storage, history and pages enforced, parallel bursts held, file cap, defaults for new workspaces');
}

// --- read-only projects: a demo project nobody but admins edits, other projects open to every member ---
{
  const w = await alice.ok('POST', '/api/workspaces', { name: `Demo space ${run}`, storageId: home.id });
  await alice.ok('POST', `/api/workspaces/${w.id}/members`, { email: bob.email, role: 'member' });
  const general = (await alice.ok('GET', `/api/workspaces/${w.id}/projects`))[0];
  const demo = await alice.ok('POST', `/api/workspaces/${w.id}/projects`, { name: 'Demo', readOnly: true });
  assert.equal(demo.readOnly, true);
  const seen = (await bob.ok('GET', `/api/workspaces/${w.id}/projects`)).find((x) => x.id === demo.id);
  assert.deepEqual([seen.readOnly, seen.role], [true, 'viewer'], 'a member only reads a read-only project');
  assert.equal((await bob.ok('GET', `/api/workspaces/${w.id}/projects`)).find((x) => x.id === general.id).role, 'editor', 'and edits the others');
  assert.equal((await bob.call('POST', `/api/projects/${general.id}/pages`, {})).status, 201);
  assert.equal((await bob.call('POST', `/api/projects/${demo.id}/pages`, {})).status, 403, 'a member cannot add to the demo project');
  const demoPage = await alice.ok('POST', `/api/projects/${demo.id}/pages`, {}); // the workspace owner can
  // live editing is refused too
  const owner = await alice.connect(demoPage.id);
  const reader = await bob.connect(demoPage.id);
  write(reader.doc, 'bob was here');
  await sleep(700);
  assert.doesNotMatch(text(owner.doc), /bob was here/, "a member's edit to the demo project is ignored");
  assert.equal((await bob.call('POST', `/api/pages/${demoPage.id}/files`, new Uint8Array(10), { 'content-type': 'application/octet-stream', 'x-filename': 'x.bin' })).status, 403, 'and so are uploads');
  owner.close();
  reader.close();
  const editorShare = await alice.ok('POST', `/api/pages/${demoPage.id}/shares`, { role: 'editor' });
  await bob.ok('GET', `/api/share/${editorShare.token}`);
  assert.equal((await bob.call('POST', `/api/pages/${demoPage.id}/comments`, { body: 'share bypass attempt' })).status, 403, 'a share link cannot bypass a read-only project');
  // only an admin of the project changes it
  await bob.expect(403, 'PATCH', `/api/projects/${demo.id}`, { readOnly: false });
  await alice.ok('PATCH', `/api/projects/${demo.id}`, { readOnly: false });
  assert.equal((await bob.call('POST', `/api/projects/${demo.id}/pages`, {})).status, 201, 'editable again once the lock is off');
  await alice.ok('PATCH', `/api/projects/${demo.id}`, { readOnly: true });
  assert.equal((await bob.call('POST', `/api/projects/${demo.id}/pages`, {})).status, 403);

  // --- history: usage and clearing ---
  const hp = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  for (let i = 0; i < 3; i++) await alice.ok('POST', `/api/pages/${hp.id}/versions`);
  const used = await alice.ok('GET', `/api/pages/${hp.id}/history-usage`);
  assert.equal(used.versions, 3);
  assert.ok(used.bytes > 0 && used.workspaceBytes >= used.bytes, "history is counted in the page's and the workspace's use");
  await carol.expect(404, 'GET', `/api/pages/${hp.id}/history-usage`);
  const list = await alice.ok('GET', `/api/pages/${hp.id}/versions`);
  await alice.ok('DELETE', `/api/pages/${hp.id}/versions/${list[0].id}`);
  assert.equal((await alice.ok('GET', `/api/pages/${hp.id}/history-usage`)).versions, 2, 'one version can be deleted');
  assert.ok(![...dav.files.keys()].some((k) => k.includes(list[0].id)), 'and leaves the storage');
  const autoClear = await alice.ok('DELETE', `/api/pages/${hp.id}/versions?scope=auto`);
  assert.equal(autoClear.deleted, 0, 'clearing the automatic versions keeps the named ones');
  await carol.expect(404, 'DELETE', `/api/pages/${hp.id}/versions?scope=all`);
  let cleared = await alice.ok('DELETE', `/api/pages/${hp.id}/versions?scope=all`);
  for (let i = 0; cleared.remaining > 0 && i < 20; i++) cleared = await alice.ok('DELETE', `/api/pages/${hp.id}/versions?scope=all`);
  assert.equal((await alice.ok('GET', `/api/pages/${hp.id}/history-usage`)).versions, 0, 'clear all empties the history');
  assert.ok(![...dav.files.keys()].some((k) => k.includes(`/${hp.id}/history/`)), 'and frees the storage');
  await alice.ok('DELETE', `/api/workspaces/${w.id}`);
  console.log('✓ read-only projects (live edits and uploads refused, lock only for admins); history usage and clearing');
}

// --- request limits per person ---
{
  const settings = '/api/admin/settings';
  assert.equal((await alice.ok('GET', settings)).ratePerMinute, 600, 'a sensible limit is on by default');
  await alice.expect(400, 'PUT', settings, { ratePerMinute: -1 });
  await bob.expect(403, 'PUT', settings, { ratePerMinute: 5 });
  // a page's address draws the page, so it counts too
  const own = await alice.ok('POST', '/api/workspaces', { name: `Limits ${run}`, storageId: home.id });
  const [ownProject] = await alice.ok('GET', `/api/workspaces/${own.id}/projects`);
  const ownPage = await alice.ok('POST', `/api/projects/${ownProject.id}/pages`, {});
  const typing = await alice.connect(ownPage.id);
  typing.doc.getMap('meta').set('title', 'Counted');
  await sleep(600);
  await alice.ok('POST', `/api/workspaces/${own.id}/members`, { email: bob.email, role: 'member' });
  typing.close();
  const address = () => fetch(`${BASE}/w/${own.id}/p/${ownPage.id}`, { headers: { cookie: bob.cookieHeader } });
  assert.ok((await (await address()).text()).includes('id="first-view"'));
  await alice.ok('PUT', settings, { ratePerMinute: 25 });
  const opened = [];
  for (let i = 0; i < 40; i++) {
    const r = await address();
    opened.push({ status: r.status, text: await r.text() });
  }
  assert.ok(opened.every((r) => r.status === 200 && r.text.includes('<div id="root">')), 'the app always opens');
  const drew = opened.filter((r) => r.text.includes('id="first-view"')).length;
  assert.ok(drew <= 25, `drawn only within the limit (${drew} of 40)`);
  const burst = await Promise.all(Array.from({ length: 60 }, () => bob.call('GET', '/api/me')));
  assert.ok(burst.filter((r) => r.status === 200).length <= 25, 'a member is held to the per-minute limit');
  assert.ok(burst.filter((r) => r.status === 429).length >= 35, 'the rest are told to slow down');
  const raw = await fetch(`${BASE}/api/me`, { headers: { cookie: bob.cookieHeader } });
  assert.equal(raw.status, 429);
  assert.ok(Number(raw.headers.get('retry-after')) > 0, 'with how long to wait');
  assert.ok((await Promise.all(Array.from({ length: 80 }, () => alice.call('GET', '/api/me')))).every((r) => r.status === 200), 'the admin is not limited');
  const guests = await Promise.all(
    Array.from({ length: 100 }, () => anon.call('GET', '/api/auth/status', undefined, { 'cf-connecting-ip': '198.51.100.2' }))
  );
  assert.ok(guests.some((r) => r.status === 429), 'guests are limited by address');
  // per hour
  await alice.ok('PUT', settings, { ratePerMinute: 0, ratePerHour: 15 });
  const hourly = [];
  for (let i = 0; i < 30; i++) hourly.push((await carol.call('GET', '/api/me')).status);
  assert.ok(hourly.includes(429) && hourly.indexOf(429) <= 16, 'the hourly limit cuts a person off');
  // back to the defaults
  await alice.ok('PUT', settings, { ratePerMinute: null, ratePerHour: null });
  assert.equal((await alice.ok('GET', settings)).ratePerMinute, 600);
  assert.equal((await bob.call('GET', '/api/me')).status, 200);
  assert.equal((await carol.call('GET', '/api/me')).status, 200);
  assert.ok((await (await address()).text()).includes('id="first-view"'), 'and pages are drawn again');
  console.log('✓ request limits: per minute and per hour, guests by address, admin exempt, retry-after');
}

// --- the requests that look the session up along with their data ---
{
  const ws = await alice.ok('POST', '/api/workspaces', { name: `Sessions ${run}`, storageId: home.id });
  const project = (await alice.ok('GET', `/api/workspaces/${ws.id}/projects`))[0];
  const page = await alice.ok('POST', `/api/projects/${project.id}/pages`, { title: 'private' });
  const paths = ['/api/me', '/api/inbox', `/api/workspaces/${ws.id}/tree`, `/api/pages/${page.id}`, `/api/pages/${page.id}/snapshot`];
  const status = async (headers, path) => (await fetch(`${BASE}${path}`, { headers })).status;
  const signedIn = { cookie: alice.cookieHeader };
  for (const path of paths) {
    assert.equal(await status(signedIn, path), 200, `signed in: ${path}`);
    assert.equal(await status({}, path), 401, `no session: ${path}`);
    assert.equal(await status({ cookie: 'wiki_session=made-up' }, path), 401, `made-up session: ${path}`);
  }
  for (const path of paths.slice(2)) assert.equal(await status({ cookie: bob.cookieHeader }, path), 404, `not a member: ${path}`);
  const again = new Client('alice-again');
  await again.ok('POST', '/api/auth/login', { email: (await alice.ok('GET', '/api/me')).user.email, password: 'correct horse battery' });
  const old = { cookie: again.cookieHeader };
  await again.call('POST', '/api/auth/logout');
  for (const path of paths) assert.equal(await status(old, path), 401, `signed out: ${path}`);
  // read, change, read: what comes back is never from before the change (also with the read cache on)
  const names = async () => (await alice.ok('GET', `/api/workspaces/${ws.id}/tree`)).projects.map((p) => p.name);
  for (const name of ['first', 'second', 'third']) {
    await alice.ok('PATCH', `/api/projects/${project.id}`, { name });
    for (let i = 0; i < 2; i++) assert.ok((await names()).includes(name), `the tree shows the change: ${name}`);
    assert.equal((await alice.ok('GET', `/api/pages/${page.id}`)).project.name, name);
  }
  console.log('✓ page-opening requests refuse missing, made-up and signed-out sessions, and non-members');
}

// --- open registration for a limited playground ---
{
  const settings = '/api/admin/settings';
  const pw = await alice.ok('POST', '/api/workspaces', { name: `Playground ${run}`, storageId: home.id });
  const demo = await alice.ok('POST', `/api/workspaces/${pw.id}/projects`, { name: 'Demo', readOnly: true });
  const general = (await alice.ok('GET', `/api/workspaces/${pw.id}/projects`)).find((p) => p.name === 'General');
  const signupBody = (who) => ({ email: `${who}-${run}@example.com`, name: who, password: 'correct horse battery' });
  await alice.expect(400, 'PUT', settings, { openRegistration: true }); // nowhere for new accounts to go
  await bob.expect(403, 'PUT', settings, { openRegistration: true });
  await alice.expect(404, 'PUT', settings, { playgroundWorkspace: 'no-such-workspace' });
  await alice.ok('PUT', settings, { playgroundWorkspace: pw.id });
  assert.equal((await anon.ok('GET', '/api/auth/status')).openSignup, false, 'closed until switched on');
  assert.equal((await anon.call('POST', '/api/auth/signup', signupBody('early'))).status, 403);
  assert.equal((await alice.ok('PUT', settings, { openRegistration: true })).openRegistration, true);
  assert.equal((await anon.ok('GET', '/api/auth/status')).openSignup, true, 'the sign-in page offers it');

  const pat = new Client('pat');
  const made = await pat.call('POST', '/api/auth/signup', signupBody('pat'));
  assert.equal(made.status, 201, 'anyone can sign up without a link');
  assert.equal(made.data.user.role, 'member');
  const me = await pat.ok('GET', '/api/me');
  assert.deepEqual(me.workspaces.map((x) => x.id), [pw.id], 'and lands in the playground workspace');
  assert.equal(me.canCreateWorkspaces, false);
  await pat.expect(403, 'POST', '/api/workspaces', { name: 'my own', storageId: home.id });
  const patProjects = await pat.ok('GET', `/api/workspaces/${pw.id}/projects`);
  assert.equal(patProjects.find((p) => p.id === demo.id).role, 'viewer', 'the demo project is read-only for them');
  assert.equal(patProjects.find((p) => p.id === general.id).role, 'viewer', 'all playground projects are read-only for members');
  assert.equal((await pat.call('POST', `/api/projects/${demo.id}/pages`, {})).status, 403);
  assert.equal((await pat.call('POST', `/api/projects/${general.id}/pages`, {})).status, 403);
  assert.equal((await pat.call('POST', `/api/workspaces/${pw.id}/projects`, { name: 'Pat project' })).status, 403, 'playground members cannot create editable projects');
  assert.equal((await pat.ok('GET', `/api/workspaces/${pw.id}/tree`)).canCreateProjects, false);
  const playgroundPage = await alice.ok('POST', `/api/projects/${general.id}/pages`, {});
  const playgroundOwner = await alice.connect(playgroundPage.id);
  const playgroundReader = await pat.connect(playgroundPage.id);
  write(playgroundReader.doc, 'pat was here');
  await sleep(700);
  assert.doesNotMatch(text(playgroundOwner.doc), /pat was here/, 'a playground member cannot edit other projects');
  playgroundOwner.close();
  playgroundReader.close();
  await pat.expect(403, 'GET', '/api/admin/users');

  // a cap on accounts
  const accounts = (await alice.ok('GET', settings)).accounts;
  await alice.ok('PUT', settings, { playgroundMaxUsers: accounts });
  assert.equal((await anon.ok('GET', '/api/auth/status')).openSignup, false, 'the cap closes it');
  assert.equal((await anon.call('POST', '/api/auth/signup', signupBody('late'))).status, 403);
  await alice.ok('PUT', settings, { playgroundMaxUsers: null });

  // one address can only make a few accounts an hour
  const results = [];
  for (const who of ['p2', 'p3', 'p4', 'p5', 'p6', 'p7']) results.push((await new Client(who).call('POST', '/api/auth/signup', signupBody(who))).status);
  assert.deepEqual(results.filter((x) => x === 201).length, 4, 'five sign-ups an hour from one address (one was used above)');
  assert.ok(results.includes(429));

  // switched off: closed again, existing accounts still work
  await alice.ok('PUT', settings, { openRegistration: false });
  assert.equal((await alice.call('POST', '/api/auth/signup', signupBody('after'))).status, 403);
  assert.equal((await pat.call('GET', '/api/me')).status, 200);
  // taking the workspace away closes it too
  await alice.ok('PUT', settings, { openRegistration: true });
  await alice.ok('PUT', settings, { playgroundWorkspace: null });
  const closed = await alice.ok('GET', settings);
  assert.deepEqual([closed.openRegistration, closed.playgroundWorkspace], [false, null]);
  console.log('✓ open registration: switch, playground workspace, members only, cap, per-address limit, off again');
}

// --- room for many pages: comment limit, bounded search text, oversize pages, lazy page tree ---
{
  const settings = '/api/admin/settings';
  const wsx = await alice.ok('POST', '/api/workspaces', { name: `Scale ${run}`, storageId: home.id });
  const projx = (await alice.ok('GET', `/api/workspaces/${wsx.id}/projects`))[0];
  const usage = () => alice.ok('GET', `/api/workspaces/${wsx.id}/usage`);

  // comments: capped per workspace, also against a burst
  const cpage = await alice.ok('POST', `/api/projects/${projx.id}/pages`, {});
  await alice.ok('PUT', `/api/workspaces/${wsx.id}/limits`, { maxComments: 5 });
  const made = await Promise.all(Array.from({ length: 12 }, (_, i) => alice.call('POST', `/api/pages/${cpage.id}/comments`, { body: `burst ${i}` })));
  assert.ok(made.every((r) => r.status === 201 || r.status === 403));
  assert.equal((await usage()).comments, 5, 'exactly as many comments as the limit, even when posted at once');
  assert.equal((await alice.call('POST', `/api/pages/${cpage.id}/comments`, { body: 'one too many' })).status, 403);
  await alice.ok('PUT', `/api/workspaces/${wsx.id}/limits`, { maxComments: null });
  assert.equal((await alice.call('POST', `/api/pages/${cpage.id}/comments`, { body: 'fine again' })).status, 201);
  assert.equal((await alice.ok('PUT', settings, { defaultMaxComments: 40 })).defaultMaxComments, 40);
  const withDefault = await alice.ok('POST', '/api/workspaces', { name: `Defaulted ${run}`, storageId: home.id });
  assert.equal((await alice.ok('GET', `/api/workspaces/${withDefault.id}/usage`)).maxComments, 40, 'new workspaces start with the default comment limit');
  await alice.ok('PUT', settings, { defaultMaxComments: null });
  await alice.ok('DELETE', `/api/workspaces/${withDefault.id}`);

  // search text: only the first 100 KB of a page is indexed
  const big = await alice.ok('POST', `/api/projects/${projx.id}/pages`, {});
  const live = await alice.connect(big.id);
  write(live.doc, `findable${run}early`);
  for (let i = 0; i < 130; i++) write(live.doc, `${'lorem ipsum dolor '.repeat(55)}`);
  write(live.doc, `unreachable${run}late`);
  let early = [];
  for (let i = 0; i < 20 && !early.length; i++) {
    await sleep(1000);
    early = await alice.ok('GET', `/api/workspaces/${wsx.id}/search?q=findable${run}early`);
  }
  assert.equal(early.length, 1, 'text near the top of a long page is searchable');
  assert.equal((await alice.ok('GET', `/api/workspaces/${wsx.id}/search?q=unreachable${run}late`)).length, 0, 'text past the first 100 KB is not indexed');
  live.close();

  // a page past the size limit stops taking edits from editors, and everyone is told; admins can still trim it, and
  // restoring an earlier version lifts the lock
  await alice.ok('POST', `/api/workspaces/${wsx.id}/members`, { email: bob.email, role: 'member' });
  assert.equal((await alice.ok('PUT', settings, { maxPageBytes: 20000 })).maxPageBytes, 20000);
  const fat = await alice.ok('POST', `/api/projects/${projx.id}/pages`, {});
  const before = await alice.ok('POST', `/api/pages/${fat.id}/versions`);
  const notices = [];
  const watch = (p) => p.on('custom-message', (m) => { const n = JSON.parse(m); if (n.type === 'oversize') notices.push(n.over); });
  const admin = await alice.connect(fat.id, watch);   // the workspace owner: an admin of every page
  const editor = await bob.connect(fat.id);            // a member with edit access
  write(admin.doc, 'x'.repeat(30000));
  for (let i = 0; i < 20 && !notices.includes(true); i++) await sleep(500);
  assert.ok(notices.includes(true), 'the room says the page is too big');
  const attempt = await bob.connect(fat.id); // a client typing into the locked page: its edits are dropped (the real editor locks itself on the notice)
  write(attempt.doc, 'edit by an editor after the limit');
  await sleep(800);
  assert.doesNotMatch(text(admin.doc), /edit by an editor/, 'an editor can no longer add to it');
  attempt.close();
  write(admin.doc, 'trim by an admin');
  await sleep(1000);
  assert.match(text(editor.doc), /trim by an admin/, 'but an admin still can, so it can be cut down');
  const noticesNew = [];
  const late = await bob.connect(fat.id, (p) => p.on('custom-message', (m) => { const n = JSON.parse(m); if (n.type === 'oversize') noticesNew.push(n); }));
  await sleep(700);
  assert.ok(noticesNew.length && noticesNew[0].over && noticesNew[0].limit === 20000, 'someone arriving later is told at once');
  await alice.ok('POST', `/api/pages/${fat.id}/versions/${before.id}/restore`);
  for (let i = 0; i < 20 && !notices.includes(false); i++) await sleep(500);
  assert.ok(notices.includes(false), 'restoring an earlier version lifts the lock');
  const again = await bob.connect(fat.id);
  write(again.doc, 'edit after the restore');
  await sleep(1200);
  assert.match(text(admin.doc), /edit after the restore/, 'and editors can edit again');
  admin.close(); editor.close(); late.close(); again.close();
  await alice.ok('PUT', settings, { maxPageBytes: null });

  // lazy page tree: past the threshold only the top level is sent, with the children of what is open
  assert.equal((await alice.ok('PUT', settings, { treeLazyOver: 6 })).treeLazyOver, 6);
  const tproj = await alice.ok('POST', `/api/workspaces/${wsx.id}/projects`, { name: 'Tree' });
  const roots = [];
  for (let i = 0; i < 3; i++) roots.push(await alice.ok('POST', `/api/projects/${tproj.id}/pages`, { parentId: null }));
  const kids = [];
  for (let i = 0; i < 4; i++) kids.push(await alice.ok('POST', `/api/projects/${tproj.id}/pages`, { parentId: roots[0].id }));
  const grand = await alice.ok('POST', `/api/projects/${tproj.id}/pages`, { parentId: kids[1].id });
  const treeOf = (qs = '') => alice.ok('GET', `/api/workspaces/${wsx.id}/tree${qs}`);
  const top = await treeOf();
  const inTree = (t) => t.pages[tproj.id];
  assert.equal(top.partial, true, 'a big workspace sends its tree in parts');
  assert.deepEqual(inTree(top).filter((p) => p.parent_id).length, 0, 'at first only the top level');
  assert.equal(inTree(top).find((p) => p.id === roots[0].id).has_children, 1, 'each page says whether it has children');
  assert.equal(inTree(top).find((p) => p.id === roots[1].id).has_children, 0);
  const opened = await treeOf(`?open=${roots[0].id}`);
  assert.deepEqual(inTree(opened).filter((p) => p.parent_id === roots[0].id).length, 4, 'opening a page brings its children');
  assert.equal(inTree(opened).some((p) => p.id === grand.id), false);
  const toGrand = await treeOf(`?focus=${grand.id}`);
  assert.ok([roots[0].id, kids[1].id].every((id) => inTree(toGrand).some((p) => p.id === id)) && inTree(toGrand).filter((p) => p.parent_id === kids[1].id).length === 1, 'the page being read has its way down opened');
  // titles, searched on the server
  const t1 = await alice.connect(roots[2].id);
  t1.doc.getMap('meta').set('title', `100% Alpha ${run}`);
  const t2 = await alice.connect(kids[3].id);
  t2.doc.getMap('meta').set('title', `Alphabet soup ${run}`);
  let titleHits = [];
  for (let i = 0; i < 20 && titleHits.length < 2; i++) {
    await sleep(700);
    titleHits = await alice.ok('GET', `/api/workspaces/${wsx.id}/search?source=titles&q=${encodeURIComponent(`alpha`)}`);
  }
  assert.equal(titleHits.filter((h) => h.title.includes(run)).length, 2, 'titles are found anywhere in the title');
  const pct = await alice.ok('GET', `/api/workspaces/${wsx.id}/search?source=titles&q=${encodeURIComponent('100%')}`);
  assert.deepEqual(pct.map((h) => h.title), [`100% Alpha ${run}`], 'a % in the search is just a character');
  assert.equal((await alice.ok('GET', `/api/workspaces/${wsx.id}/search?source=titles&q=${encodeURIComponent('%')}`)).filter((h) => h.title.includes(run)).length, 1, 'and so is a bare %');
  t1.close(); t2.close();
  await alice.ok('PUT', settings, { treeLazyOver: null });
  assert.equal((await treeOf()).partial, false, 'a small workspace sends everything');
  await alice.ok('DELETE', `/api/workspaces/${wsx.id}`);
  console.log('✓ room for many pages: comment limit, bounded search text, oversize pages read-only, lazy tree, title search');
}

// --- user custom avatar ---
{
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  await alice.expect(400, 'PATCH', '/api/settings/profile', { avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' });
  await alice.ok('PATCH', '/api/settings/profile', { avatar: pngDataUrl });
  const meAfter = await alice.ok('GET', '/api/me');
  assert.match(meAfter.user.avatar, new RegExp(`^/api/users/${alice.id}/avatar\\?v=\\d+$`));
  await anon.expect(401, 'GET', meAfter.user.avatar);
  const avatarRes = await fetch(BASE + meAfter.user.avatar, { headers: { cookie: bob.cookieHeader } });
  assert.equal(avatarRes.status, 200);
  assert.equal(avatarRes.headers.get('content-type'), 'image/png');
  assert.equal(avatarRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await alice.ok('GET', '/api/admin/users')).find((u) => u.id === alice.id).avatar, meAfter.user.avatar);
  assert.equal((await alice.ok('GET', `/api/workspaces/${ws.id}/members`)).members.find((u) => u.id === alice.id).avatar, meAfter.user.avatar);
  await alice.ok('PATCH', '/api/settings/profile', { avatar: '' });
  assert.equal((await alice.ok('GET', '/api/me')).user.avatar, '');
  await alice.expect(404, 'GET', `/api/users/${alice.id}/avatar`);
  console.log('✓ custom user avatar: upload validation, authenticated binary fetch, member/admin listings, remove');
}

// --- cross-project and cross-workspace article copy and move ---
{
  const wsA = await alice.ok('POST', '/api/workspaces', { name: `Move Src ${run}`, storageId: home.id });
  const wsB = await alice.ok('POST', '/api/workspaces', { name: `Move Dst ${run}`, storageId: acme.id });
  const projA1 = (await alice.ok('GET', `/api/workspaces/${wsA.id}/projects`))[0];
  const projA2 = await alice.ok('POST', `/api/workspaces/${wsA.id}/projects`, { name: 'Target A2', defaultRole: 'editor' });
  const projB1 = (await alice.ok('GET', `/api/workspaces/${wsB.id}/projects`))[0];

  const srcRoot = await alice.ok('POST', `/api/projects/${projA1.id}/pages`, { parentId: null });
  const srcChild = await alice.ok('POST', `/api/projects/${projA1.id}/pages`, { parentId: srcRoot.id });
  const connRoot = await alice.connect(srcRoot.id);
  connRoot.doc.getMap('meta').set('title', 'Portable Guide');
  write(connRoot.doc, `TransferBody${run}`);
  const uploadRes = await fetch(`${BASE}/api/pages/${srcRoot.id}/files`, {
    method: 'POST',
    headers: {
      cookie: alice.cookieHeader,
      'x-filename': encodeURIComponent('note.txt'),
      'content-type': 'text/plain',
      'content-length': '12',
    },
    body: 'hello world!',
  });
  assert.equal(uploadRes.status, 201);
  const srcFile = await uploadRes.json();
  await sleep(600);
  connRoot.close();

  const connChild = await alice.connect(srcChild.id);
  connChild.doc.getMap('meta').set('title', 'Portable Child');
  await sleep(600);
  connChild.close();

  // Bob (not a member of wsA/wsB) cannot copy or move Alice's page
  await bob.expect(404, 'POST', `/api/pages/${srcRoot.id}/copy`, { projectId: projB1.id });
  await bob.expect(404, 'PATCH', `/api/pages/${srcRoot.id}`, { projectId: projB1.id, parentId: null });

  // Copy subtree across workspaces into wsB
  const copied = await alice.ok('POST', `/api/pages/${srcRoot.id}/copy`, { projectId: projB1.id, parentId: null, includeSubpages: true });
  assert.equal(copied.workspaceId, wsB.id);
  assert.equal(copied.projectId, projB1.id);
  assert.equal(copied.copiedCount, 2);
  const bTree = await alice.ok('GET', `/api/workspaces/${wsB.id}/tree`);
  const bPages = bTree.pages[projB1.id];
  assert.ok(bPages.some((p) => p.id === copied.page.id && p.title === 'Portable Guide'));
  assert.ok(bPages.some((p) => p.parent_id === copied.page.id && p.title === 'Portable Child'));
  const copiedFiles = await alice.ok('GET', `/api/pages/${copied.page.id}/files`);
  assert.equal(copiedFiles.length, 1);
  assert.notEqual(copiedFiles[0].id, srcFile.id, 'cross-workspace copy clones referenced files');
  const dlCopied = await alice.call('GET', copiedFiles[0].url);
  assert.equal(dlCopied.status, 200);
  assert.equal(new TextDecoder().decode(dlCopied.data), 'hello world!');

  // Same-project copy appends " (copy)"
  const dup = await alice.ok('POST', `/api/pages/${srcRoot.id}/copy`, { projectId: projA1.id, parentId: null, includeSubpages: false });
  assert.equal(dup.copiedCount, 1);
  assert.equal(dup.page.title, 'Portable Guide (copy)');

  // Move subtree across projects in the same workspace (A1 -> A2)
  await alice.ok('PATCH', `/api/pages/${srcRoot.id}`, { projectId: projA2.id, parentId: null });
  const aTreeMid = await alice.ok('GET', `/api/workspaces/${wsA.id}/tree`);
  assert.ok(!aTreeMid.pages[projA1.id].some((p) => p.id === srcRoot.id));
  assert.ok(aTreeMid.pages[projA2.id].some((p) => p.id === srcRoot.id));
  assert.ok(aTreeMid.pages[projA2.id].some((p) => p.id === srcChild.id));

  // Move subtree across workspaces (wsA -> wsB)
  const movedWs = await alice.ok('PATCH', `/api/pages/${srcRoot.id}`, { projectId: projB1.id, parentId: null });
  assert.equal(movedWs.workspace_id, wsB.id);
  const aTreeEnd = await alice.ok('GET', `/api/workspaces/${wsA.id}/tree`);
  assert.ok(!aTreeEnd.pages[projA2.id].some((p) => p.id === srcRoot.id));
  const bTreeEnd = await alice.ok('GET', `/api/workspaces/${wsB.id}/tree`);
  assert.ok(bTreeEnd.pages[projB1.id].some((p) => p.id === srcRoot.id));
  assert.ok(bTreeEnd.pages[projB1.id].some((p) => p.id === srcChild.id));
  const bHits = await alice.ok('GET', `/api/workspaces/${wsB.id}/search?q=${encodeURIComponent(`TransferBody${run}`)}&source=pages`);
  assert.ok(bHits.some((h) => h.id === srcRoot.id), 'moved article search index updated for target workspace');

  await alice.ok('DELETE', `/api/workspaces/${wsA.id}`);
  await alice.ok('DELETE', `/api/workspaces/${wsB.id}`);
  console.log('✓ copy & move articles across projects and workspaces (including subpages and cloned files)');
}

// --- admin contact email, and recovery mode ---
{
  assert.equal((await anon.ok('GET', '/api/auth/status')).adminEmail, alice.email, 'defaults to the admin email until overridden or cleared');
  await bob.expect(403, 'GET', '/api/admin/settings');
  await bob.expect(403, 'PUT', '/api/admin/settings', { adminEmail: 'x@example.com' });
  await alice.expect(400, 'PUT', '/api/admin/settings', { adminEmail: 'not an email' });
  await alice.expect(400, 'PUT', '/api/admin/settings', { adminEmail: 'a@b.co, c@d.co' });
  assert.equal((await alice.ok('PUT', '/api/admin/settings', { adminEmail: ` help-${run}@example.com ` })).adminEmail, `help-${run}@example.com`);
  assert.equal((await anon.ok('GET', '/api/auth/status')).adminEmail, `help-${run}@example.com`, 'the sign-in page can show it to anyone');
  assert.equal((await alice.ok('PUT', '/api/admin/settings', { adminEmail: '' })).adminEmail, '');
  assert.equal((await anon.ok('GET', '/api/auth/status')).adminEmail, '', 'and it can be removed');
  await alice.ok('PUT', '/api/admin/settings', { adminEmail: `help-${run}@example.com` });

  const secret = process.env.RECOVERY_SECRET;
  const status = await anon.ok('GET', '/api/auth/status');
  const newPassword = 'a brand new password';
  if (!secret) {
    assert.equal(status.recovery, false);
    assert.equal((await alice.ok('GET', '/api/admin/settings')).recoveryEnabled, false);
    await anon.expect(404, 'POST', '/api/auth/recover', { secret: 'anything at all, long enough', email: alice.email, newPassword });
    console.log('✓ admin contact email on the sign-in page; recovery mode is off without a secret');
  } else {
    assert.equal(status.recovery, true);
    assert.equal((await alice.ok('GET', '/api/admin/settings')).recoveryEnabled, true);
    await anon.expect(401, 'POST', '/api/auth/recover', { secret: 'the wrong secret entirely', email: alice.email, newPassword });
    await anon.expect(400, 'POST', '/api/auth/recover', { secret, email: alice.email, newPassword: 'short' });
    await anon.expect(404, 'POST', '/api/auth/recover', { secret, email: bob.email, newPassword }); // Bob is not an admin
    const oldCookie = alice.cookieHeader;
    const back = await alice.ok('POST', '/api/auth/recover', { secret, email: alice.email, newPassword });
    assert.equal(back.user.email, alice.email);
    assert.equal(back.user.role, 'admin');
    assert.equal((await fetch(`${BASE}/api/me`, { headers: { cookie: oldCookie } })).status, 401, 'the old sessions are ended');
    await anon.expect(401, 'POST', '/api/auth/login', { email: alice.email, password: 'correct horse battery' });
    await anon.ok('POST', '/api/auth/login', { email: alice.email, password: newPassword });
    assert.equal((await alice.ok('GET', '/api/me')).user.id, alice.id, 'recovery signs the admin in');
    // guessing the secret is limited per IP, without locking out another IP
    for (let i = 0; i < 5; i++) await anon.expect(401, 'POST', '/api/auth/recover', { secret: `wrong guess number ${i}`, email: alice.email, newPassword });
    await anon.expect(429, 'POST', '/api/auth/recover', { secret, email: alice.email, newPassword });
    const recoverOther = new Client('recover-other');
    assert.equal((await recoverOther.call('POST', '/api/auth/recover', { secret, email: alice.email, newPassword }, { 'cf-connecting-ip': '198.51.100.62' })).status, 200);
    await recoverOther.call('POST', '/api/auth/logout');
    console.log('✓ admin contact email on the sign-in page; recovery mode: secret checked, password reset, sessions ended, guesses limited');
  }
}

// --- page metadata & Yjs snapshot timestamp caching ---
{
  const p = await alice.ok('POST', `/api/projects/${general.id}/pages`, { title: 'Cached page' });
  const r1 = await fetch(`${BASE}/api/pages/${p.id}`, { headers: { cookie: alice.cookieHeader } });
  assert.equal(r1.status, 200);
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1, 'page GET includes ETag');
  assert.match(r1.headers.get('cache-control') ?? '', /no-cache/);
  const pageData1 = await r1.json();

  const r304 = await fetch(`${BASE}/api/pages/${p.id}`, {
    headers: { cookie: alice.cookieHeader, 'if-none-match': etag1 },
  });
  assert.equal(r304.status, 304, 'matching page ETag returns 304');

  const s1 = await fetch(`${BASE}/api/pages/${p.id}/snapshot?v=${pageData1.page.updated_at}`, {
    headers: { cookie: alice.cookieHeader },
  });
  assert.equal(s1.status, 200);
  const snapEtag1 = s1.headers.get('etag');
  assert.ok(snapEtag1, 'snapshot GET includes ETag');
  assert.match(s1.headers.get('cache-control') ?? '', /immutable/);

  const s304 = await fetch(`${BASE}/api/pages/${p.id}/snapshot?v=${pageData1.page.updated_at}`, {
    headers: { cookie: alice.cookieHeader, 'if-none-match': snapEtag1 },
  });
  assert.equal(s304.status, 304, 'matching snapshot ETag returns 304');

  await sleep(10);
  const aLive = await alice.connect(p.id);
  aLive.doc.getXmlFragment('document-store').insert(0, [new Y.XmlElement('paragraph')]);
  await sleep(700);
  aLive.close();

  let r2;
  for (let i = 0; i < 20; i++) {
    r2 = await fetch(`${BASE}/api/pages/${p.id}`, {
      headers: { cookie: alice.cookieHeader, 'if-none-match': etag1 },
    });
    if (r2.status === 200) break;
    await sleep(150);
  }
  assert.equal(r2.status, 200, 'stale ETag after live edit returns 200');
  const pageData2 = await r2.json();
  assert.ok(pageData2.page.updated_at > pageData1.page.updated_at, 'updated_at advances after doc edit');
  assert.notEqual(r2.headers.get('etag'), etag1, 'page ETag changes after edit');
  console.log('✓ page metadata & snapshot caching: ETag, 304, immutable versioned snapshots, timestamp invalidation');
}

// --- remote URL download into workspace storage ---
{
  const http = await import('node:http');
  const remotePdf = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');
  const srv = http.createServer((req, res) => {
    if (req.url === '/spec.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': remotePdf.byteLength });
      return res.end(remotePdf);
    }
    if (req.url === '/pic') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.byteLength });
      return res.end(png);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const p = await alice.ok('POST', `/api/projects/${general.id}/pages`, { title: 'Remote downloads' });
    await alice.expect(400, 'POST', `/api/pages/${p.id}/files/remote`, { url: 'ftp://example.com/file.pdf' });
    await alice.expect(400, 'POST', `/api/pages/${p.id}/files/remote`, { url: 'http://169.254.169.254/latest/meta-data/' });
    const fPdf = await alice.ok('POST', `/api/pages/${p.id}/files/remote`, { url: `http://127.0.0.1:${port}/spec.pdf` });
    assert.equal(fPdf.name, 'spec.pdf');
    assert.equal(fPdf.mime, 'application/pdf');
    assert.deepEqual([...(await alice.ok('GET', fPdf.url))], [...remotePdf]);
    const fImg = await alice.ok('POST', `/api/pages/${p.id}/files/remote`, { url: `http://127.0.0.1:${port}/pic` });
    assert.equal(fImg.name, 'pic.png');
    assert.equal(fImg.mime, 'image/png');
    assert.deepEqual([...(await alice.ok('GET', fImg.url))], [...png]);
    console.log('✓ remote download: URL validation, PDF & image downloaded to storage');
  } finally {
    srv.close();
  }
}

// --- security & efficiency audit regressions ---
{
  // 1. Personal WebDAV URL & username hidden from other workspace members
  const bobWsStorages = await bob.ok('GET', `/api/workspaces/${ws.id}/storages`);
  const foreignBound = bobWsStorages.storages.find((s) => s.id === home.id || s.id === acme.id);
  assert.ok(foreignBound, 'bound owner storage appears by id/name');
  assert.equal(foreignBound.url, undefined, 'other member cannot see owner WebDAV URL');
  assert.equal(foreignBound.username, undefined, 'other member cannot see owner WebDAV username');
  assert.equal(foreignBound.hasPassword, undefined);
  assert.equal(foreignBound.kind, undefined);

  // 2. Removed workspace member loses read & manage access even to files they uploaded
  const memberWs = await alice.ok('POST', '/api/workspaces', { name: `MemRevoke ${run}`, storageId: home.id });
  await alice.ok('POST', `/api/workspaces/${memberWs.id}/members`, { email: bob.email, role: 'member' });
  const memberProj = (await alice.ok('GET', `/api/workspaces/${memberWs.id}/projects`))[0];
  const memberPg = await bob.ok('POST', `/api/projects/${memberProj.id}/pages`, { title: 'Bob temp' });
  const bobTempFile = await bob.ok('POST', `/api/pages/${memberPg.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'bob.png' });
  assert.equal((await bob.call('GET', bobTempFile.url)).status, 200);
  await alice.ok('DELETE', `/api/workspaces/${memberWs.id}/members/${bob.id}`);
  assert.equal((await bob.call('GET', bobTempFile.url)).status, 404, 'removed member cannot read their uploaded file');
  assert.equal((await bob.call('DELETE', `/api/files/${bobTempFile.id}`)).status, 404, 'removed member cannot delete their uploaded file');

  // 3. Cross-workspace file cloning IDOR blocked: bob cannot clone a file from alice-only workspace into his own workspace
  const bobOwnSt = await bob.ok('POST', '/api/users/me/storages', { name: 'Bob Own', url: davUrl('bob'), username: dav.user, password: dav.pass });
  const bobOwnWs = await bob.ok('POST', '/api/workspaces', { name: `BobOwn ${run}`, storageId: bobOwnSt.id });
  const bobOwnProj = (await bob.ok('GET', `/api/workspaces/${bobOwnWs.id}/projects`))[0];
  const privPg = await alice.ok('POST', `/api/projects/${memberProj.id}/pages`, { title: 'Alice private file host' });
  const privFile = await alice.ok('POST', `/api/pages/${privPg.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'priv.png' });
  const attackPg = await alice.ok('POST', `/api/projects/${general.id}/pages`, { title: 'Shared carrier' });
  await alice.ok('PUT', `/api/projects/${general.id}/members/${bob.id}`, { role: 'editor' });
  const attackLive = await bob.connect(attackPg.id);
  const attackImg = new Y.XmlElement('image');
  attackImg.setAttribute('url', privFile.url);
  attackLive.doc.getXmlFragment('document-store').insert(0, [attackImg]);
  await sleep(600);
  attackLive.close();
  const copiedAttack = await bob.ok('POST', `/api/pages/${attackPg.id}/copy`, { projectId: bobOwnProj.id, parentId: null });
  assert.ok(copiedAttack.page.id);
  assert.equal((await bob.ok('GET', `/api/workspaces/${bobOwnWs.id}/files`)).files.length, 0, 'cross-workspace foreign file is not cloned');
  assert.equal((await bob.call('GET', privFile.url)).status, 404, 'bob still cannot access foreign file');

  // 4. STORAGE_KEY oracle closed: test endpoint treats client-supplied encrypted-looking strings as literal passwords
  const oracleProbe = await bob.ok('POST', '/api/storages/test', {
    kind: 'webdav',
    url: davUrl('bob'),
    username: dav.user,
    password: 'v1:deadbeef:notciphertext',
  });
  assert.equal(oracleProbe.ok, false);
  assert.match(oracleProbe.message, /Wrong username or password/i);

  // 5. Share-link outsider restrictions: no copyPage, listShares, delete-preview, mentioned-only comments, or member notifications
  const auditPg = await alice.ok('POST', `/api/projects/${general.id}/pages`, { title: 'Share guard' });
  const shareTok = await alice.ok('POST', `/api/pages/${auditPg.id}/shares`, { role: 'commenter', includeSubpages: false });
  await carol.ok('GET', `/api/share/${shareTok.token}`);
  await carol.expect(403, 'POST', `/api/pages/${auditPg.id}/copy`, { projectId: general.id, parentId: null });
  await carol.expect(403, 'GET', `/api/pages/${auditPg.id}/shares`);
  await carol.expect(403, 'GET', `/api/pages/${auditPg.id}/delete-preview`);
  await carol.expect(403, 'POST', `/api/pages/${auditPg.id}/comments`, {
    body: '@Bob secret',
    visibility: 'mentioned',
    mentionIds: [bob.id],
  });
  const sharedCmt = await carol.ok('POST', `/api/pages/${auditPg.id}/comments`, {
    body: '@Bob outsider ping check',
    mentionIds: [bob.id],
  });
  assert.ok(sharedCmt.id);
  const bobNotifsAfterShare = await bob.ok('GET', '/api/notifications');
  assert.ok(
    !bobNotifsAfterShare.some((n) => n.comment_id === sharedCmt.id),
    'share-link commenter cannot trigger mention notifications to workspace members'
  );

  // 6. Private-project mention isolation: member without project access cannot be mentioned or receive notifications
  const hiddenProj = await alice.ok('POST', `/api/workspaces/${ws.id}/projects`, { name: `Hidden ${run}`, defaultRole: null });
  const hiddenPg = await alice.ok('POST', `/api/projects/${hiddenProj.id}/pages`, { title: 'Private mention target' });
  const hiddenMembers = await alice.ok('GET', `/api/pages/${hiddenPg.id}/comment-members`);
  assert.ok(!hiddenMembers.some((m) => m.id === bob.id), 'non-project member omitted from comment-members');
  const hiddenCmt = await alice.ok('POST', `/api/pages/${hiddenPg.id}/comments`, {
    body: `Hello @${bob.name} (${bob.email})`,
    mentionIds: [bob.id],
  });
  const bobNotifsPrivate = await bob.ok('GET', '/api/notifications');
  assert.ok(!bobNotifsPrivate.some((n) => n.comment_id === hiddenCmt.id), 'non-project member receives no notification for private project');

  // 7. Executable upload served as attachment with nosniff
  const jsUp = await alice.ok('POST', `/api/pages/${auditPg.id}/files`, Buffer.from('alert(1)'), {
    'content-type': 'application/javascript',
    'x-filename': 'payload.js',
  });
  const jsRes = await fetch(`${BASE}${jsUp.url}`, { headers: { cookie: alice.cookieHeader } });
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-disposition') ?? '', /^attachment;/i);
  assert.equal(jsRes.headers.get('x-content-type-options'), 'nosniff');

  // 8. Long search query bounded cleanly
  const longQuery = Array.from({ length: 40 }, (_, i) => `term${i}`).join(' ');
  const longSearch = await alice.call('GET', `/api/workspaces/${ws.id}/search?q=${encodeURIComponent(longQuery)}`);
  assert.equal(longSearch.status, 200);

  // 9. Backup import rejects negative item size & invalid traversal key cleanly
  const badFolder = `bad-import-${run}`;
  const davAuth = { authorization: `Basic ${btoa(`${dav.user}:${dav.pass}`)}` };
  for (const dir of ['cloud-doc-backups', `cloud-doc-backups/${badFolder}`, `cloud-doc-backups/${badFolder}/meta`]) {
    await fetch(`${dav.url}/alice/${dir}/`, { method: 'MKCOL', headers: davAuth });
  }
  await fetch(`${dav.url}/alice/cloud-doc-backups/${badFolder}/manifest.json`, {
    method: 'PUT',
    headers: { ...davAuth, 'content-type': 'application/json' },
    body: JSON.stringify({
      format: 'cloud-doc-backup',
      version: 1,
      exportedAt: Date.now(),
      ownerId: alice.id,
      ownerEmail: alice.email,
      workspace: { id: 'bad-ws', name: `Bad ${run}` },
      projects: [{ id: 'p1', name: 'General', default_role: 'editor' }],
      counts: { pages: 0, comments: 0, files: 2, versions: 0 },
      complete: true,
    }),
  });
  await fetch(`${dav.url}/alice/cloud-doc-backups/${badFolder}/meta/files-0.json`, {
    method: 'PUT',
    headers: { ...davAuth, 'content-type': 'application/json' },
    body: JSON.stringify({
      rows: [
        { id: 'f-neg', name: 'neg.bin', mime: 'application/octet-stream', size: -10, refs: [] },
        { id: '../escape', name: 'esc.bin', mime: 'application/octet-stream', size: 1, refs: [] },
      ],
      next: null,
    }),
  });
  await fetch(`${dav.url}/alice/cloud-doc-backups/${badFolder}/meta/versions-0.json`, {
    method: 'PUT',
    headers: { ...davAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ rows: [], next: null }),
  });
  const badStart = await alice.ok('POST', '/api/import', { storageId: home.id, folder: badFolder, targetStorageId: home.id });
  let badCur = await alice.ok('POST', '/api/import', {
    storageId: home.id,
    folder: badFolder,
    targetStorageId: home.id,
    state: { ...badStart.state, phase: 'files', seq: 0 },
  });
  for (let i = 0; !badCur.done && i < 10; i++) {
    badCur = await alice.ok('POST', '/api/import', {
      storageId: home.id,
      folder: badFolder,
      targetStorageId: home.id,
      state: badCur.state,
    });
  }
  assert.ok(badCur.done);
  assert.equal(badCur.state.done.files, 0, 'negative-size and path-traversal backup files are rejected');
  assert.equal(badCur.state.failed.length, 2);

  await alice.ok('DELETE', `/api/workspaces/${badStart.state.workspaceId}`);
  await alice.ok('DELETE', `/api/workspaces/${memberWs.id}`);
  await bob.ok('DELETE', `/api/workspaces/${bobOwnWs.id}`);
  console.log('✓ audit regressions: WebDAV privacy, member file revocation, cross-ws clone IDOR, share & mention isolation, attachment header, import validation');
}

// --- workspace appearance styles + project/workspace scoped shares with per-doc permissions ---
{
  const styleWs = await alice.ok('POST', '/api/workspaces', { name: `Styled ${run}`, storageId: home.id });
  await alice.ok('POST', `/api/workspaces/${styleWs.id}/members`, { email: bob.email, role: 'member' });
  await bob.expect(403, 'PATCH', `/api/workspaces/${styleWs.id}`, { style: { font: 'serif' } });
  const updatedWs = await alice.ok('PATCH', `/api/workspaces/${styleWs.id}`, {
    style: { font: 'serif', margin: 'narrow', banner: 'sunset', background: 'warm' },
  });
  assert.deepEqual(updatedWs.style, { font: 'serif', margin: 'narrow', banner: 'sunset', background: 'warm' });
  const aliceMeWs = (await alice.ok('GET', '/api/me')).workspaces.find((w) => w.id === styleWs.id);
  assert.deepEqual(aliceMeWs.style, updatedWs.style, 'GET /api/me returns persisted workspace style');

  const projA = (await alice.ok('GET', `/api/workspaces/${styleWs.id}/projects`))[0];
  const projB = await alice.ok('POST', `/api/workspaces/${styleWs.id}/projects`, { name: `Second ${run}`, defaultRole: 'editor' });
  const docA = await alice.ok('POST', `/api/projects/${projA.id}/pages`, { title: 'Public Overview' });
  const docB = await alice.ok('POST', `/api/projects/${projA.id}/pages`, { title: 'Internal Notes' });
  const docBChild = await alice.ok('POST', `/api/projects/${projA.id}/pages`, { parentId: docB.id, title: 'Internal Child' });
  const docC = await alice.ok('POST', `/api/projects/${projA.id}/pages`, { title: 'Read Only Page' });
  const docProjB = await alice.ok('POST', `/api/projects/${projB.id}/pages`, { title: 'Project B Doc' });

  // Page GET carries workspaceStyle
  const docAInfo = await alice.ok('GET', `/api/pages/${docA.id}`);
  assert.deepEqual(docAInfo.workspaceStyle, updatedWs.style);

  // Per-document permissions live on each document and apply across all shared links
  await alice.ok('PATCH', `/api/pages/${docA.id}/share-role`, { role: 'commenter' });
  await alice.ok('PATCH', `/api/pages/${docB.id}/share-role`, { role: 'none' });
  // Non-admin editor Bob cannot assign 'editor' share permission on a doc, whereas admin Alice can
  await bob.expect(403, 'PATCH', `/api/pages/${docProjB.id}/share-role`, { role: 'editor' });
  await alice.ok('PATCH', `/api/pages/${docProjB.id}/share-role`, { role: 'editor' });

  // Project share honors document permissions (docA=commenter, docB+docBChild=none)
  const projShare = await alice.ok('POST', `/api/projects/${projA.id}/shares`, { role: 'viewer' });
  const projShare2 = await alice.ok('POST', `/api/projects/${projA.id}/shares`, { role: 'viewer' });
  assert.equal((await alice.ok('GET', `/api/projects/${projA.id}/shares`)).length, 2);

  const anonOpened = await anon.ok('GET', `/api/share/${projShare.token}`);
  assert.equal(anonOpened.scopeType, 'project');
  assert.deepEqual(anonOpened.workspaceStyle, updatedWs.style);
  assert.ok(anonOpened.pages.some((p) => p.id === docA.id), 'docA visible in project share');
  assert.ok(!anonOpened.pages.some((p) => p.id === docB.id || p.id === docBChild.id), 'hidden parent & child omitted from share');
  await anon.expect(401, 'GET', `/api/pages/${docB.id}`);
  await anon.expect(401, 'GET', `/api/pages/${docBChild.id}`);
  await anon.expect(200, 'GET', `/api/pages/${docA.id}`);

  // Second URL automatically inherits the exact same document permissions
  const anonOpened2 = await anon.ok('GET', `/api/share/${projShare2.token}`);
  assert.ok(!anonOpened2.pages.some((p) => p.id === docB.id), 'second share URL inherits docB=none');

  // Signed-in outsider Carol inherits commenter on docA, viewer on docC, and 404 on docB
  const carolProjOpen = await carol.ok('GET', `/api/share/${projShare.token}`);
  assert.equal(carolProjOpen.pages.find((p) => p.id === docA.id).shareRole, 'commenter');
  assert.equal(carolProjOpen.pages.find((p) => p.id === docC.id).shareRole, 'viewer');
  await carol.ok('POST', `/api/pages/${docA.id}/comments`, { body: 'Comment allowed via document share permission' });
  await carol.expect(403, 'POST', `/api/pages/${docC.id}/comments`, { body: 'Blocked on inherited viewer doc' });
  await carol.expect(404, 'GET', `/api/pages/${docB.id}`);

  // Workspace share: admin creates, non-admin member blocked; exposes multiple projects + honors same document permissions
  await bob.expect(403, 'POST', `/api/workspaces/${styleWs.id}/shares`, { role: 'viewer' });
  const wsShare = await alice.ok('POST', `/api/workspaces/${styleWs.id}/shares`, { role: 'viewer' });
  assert.equal((await alice.ok('GET', `/api/workspaces/${styleWs.id}/shares`)).length, 1);
  const carolWsOpen = await carol.ok('GET', `/api/share/${wsShare.token}`);
  assert.equal(carolWsOpen.scopeType, 'workspace');
  assert.equal(carolWsOpen.projects.length, 2);
  assert.ok(carolWsOpen.pages.some((p) => p.id === docA.id) && carolWsOpen.pages.some((p) => p.id === docProjB.id));
  assert.ok(!carolWsOpen.pages.some((p) => p.id === docB.id || p.id === docBChild.id));
  assert.equal(carolWsOpen.pages.find((p) => p.id === docProjB.id).shareRole, 'editor');
  assert.equal((await carol.ok('GET', `/api/pages/${docProjB.id}`)).role, 'editor');

  // Updating document permission back to 'inherit' immediately exposes docB across all share URLs
  await alice.ok('PATCH', `/api/pages/${docB.id}/share-role`, { role: 'inherit' });
  await carol.expect(200, 'GET', `/api/pages/${docB.id}`);
  const afterWsOpen = await carol.ok('GET', `/api/share/${wsShare.token}`);
  assert.ok(afterWsOpen.pages.some((p) => p.id === docB.id), 'docB visible again across share links after reset to inherit');

  await alice.ok('DELETE', `/api/shares/${projShare.token}`);
  await alice.ok('DELETE', `/api/shares/${projShare2.token}`);
  await alice.ok('DELETE', `/api/shares/${wsShare.token}`);
  await alice.ok('DELETE', `/api/workspaces/${styleWs.id}`);
  console.log('✓ workspace appearance styles + project & workspace shares with fine-grained per-doc permissions');
}

// --- Chrome extension token auth, CORS & PDF note sync ---
{
  const extOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const preflight = await fetch(`${BASE}/api/auth/token`, {
    method: 'OPTIONS',
    headers: { origin: extOrigin },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), extOrigin);

  // Normal cross-origin website must still be blocked on mutations
  const evil = await fetch(`${BASE}/api/auth/token`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ email: alice.email, password: 'correct horse battery' }),
  });
  assert.equal(evil.status, 403);

  const loginRes = await fetch(`${BASE}/api/auth/token`, {
    method: 'POST',
    headers: { origin: extOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: alice.email, password: 'correct horse battery' }),
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.headers.get('access-control-allow-origin'), extOrigin);
  const auth = await loginRes.json();
  assert.ok(typeof auth.token === 'string' && auth.token.length > 20);
  assert.equal(auth.user.email, alice.email);

  const extCall = async (method, path, body, headers = {}) => {
    const isBinary = body instanceof Uint8Array;
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        origin: extOrigin,
        authorization: `Bearer ${auth.token}`,
        ...(body !== undefined && !isBinary ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : isBinary ? body : JSON.stringify(body),
    });
    const ct = res.headers.get('content-type') ?? '';
    const data = res.status === 204
      ? null
      : ct.includes('json')
        ? await res.json().catch(() => null)
        : new Uint8Array(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, data };
  };

  const extPage = await extCall('POST', `/api/projects/${general.id}/pages`, { title: `Ext PDF Notes ${run}` });
  assert.equal(extPage.status, 201);
  assert.equal(extPage.data.title, `Ext PDF Notes ${run}`);

  const pdfBytes = new TextEncoder().encode('%PDF-1.4\n%fake\n');
  const uploaded = await extCall('POST', `/api/pages/${extPage.data.id}/files`, pdfBytes, {
    'content-type': 'application/pdf',
    'x-filename': 'paper.pdf',
  });
  assert.equal(uploaded.status, 201);

  const embedded = await extCall('POST', `/api/pages/${extPage.data.id}/blocks/pdf`, {
    url: uploaded.data.url,
    name: uploaded.data.name,
  });
  assert.equal(embedded.status, 201);

  const fp = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const hl = await extCall('POST', `/api/pages/${extPage.data.id}/comments`, {
    body: 'Synced extension note',
    quote: 'Important theorem',
    quotePage: 2,
    quoteRects: [[0.1, 0.2, 0.5, 0.03]],
    quotePdfUrl: uploaded.data.url,
    quotePdfFingerprint: fp,
    quoteColor: 'blue',
    quoteShape: 'underline',
  });
  assert.equal(hl.status, 201);
  assert.equal(hl.data.quote_pdf_url, uploaded.data.url);
  assert.equal(hl.data.quote_pdf_fingerprint, fp);
  assert.equal(hl.data.quote_color, 'blue');
  assert.equal(hl.data.quote_shape, 'underline');

  const hlReply = await extCall('POST', `/api/pages/${extPage.data.id}/comments`, {
    body: 'Synced extension reply',
    threadId: hl.data.id,
  });
  assert.equal(hlReply.status, 201);
  assert.equal(hlReply.data.thread_id, hl.data.id);

  const appended = await extCall('POST', `/api/pages/${extPage.data.id}/append`, {
    content: 'Summary line from extension',
  });
  assert.equal(appended.status, 200);
  assert.equal(appended.data.appended, true);

  // Read & update page main body while preserving the embedded PDF block
  const readBody = await extCall('GET', `/api/pages/${extPage.data.id}/body`);
  assert.equal(readBody.status, 200);
  assert.equal(readBody.data.canEdit, true);
  assert.equal(readBody.data.preservedMediaCount, 1);
  assert.ok(readBody.data.content.includes('Summary line from extension'));

  const updatedBody = await extCall('PUT', `/api/pages/${extPage.data.id}/body`, {
    title: 'Renamed PDF Notes Page',
    content: 'Edited first paragraph\n\nEdited third paragraph',
  });
  assert.equal(updatedBody.status, 200);
  assert.equal(updatedBody.data.title, 'Renamed PDF Notes Page');
  assert.equal(updatedBody.data.content, 'Edited first paragraph\n\nEdited third paragraph');
  assert.equal(updatedBody.data.preservedMediaCount, 1, 'embedded PDF block must be preserved after editing body');

  const reReadBody = await extCall('GET', `/api/pages/${extPage.data.id}/body`);
  assert.equal(reReadBody.status, 200);
  assert.equal(reReadBody.data.title, 'Renamed PDF Notes Page');
  assert.equal(reReadBody.data.content, 'Edited first paragraph\n\nEdited third paragraph');
  assert.equal(reReadBody.data.preservedMediaCount, 1);

  // Incremental Yjs CRDT sync used by the standalone BlockNote editor
  const snapRes = await extCall('GET', `/api/pages/${extPage.data.id}/snapshot`);
  assert.equal(snapRes.status, 200);
  const extDoc = new Y.Doc();
  Y.applyUpdate(extDoc, snapRes.data);
  const baseSv = Y.encodeStateVector(extDoc);
  extDoc.transact(() => {
    extDoc.getMap('meta').set('title', 'BlockNote Synced Title');
    const frag = extDoc.getXmlFragment('document-store');
    const group = frag.get(0);
    const container = new Y.XmlElement('blockContainer');
    container.setAttribute('id', `ext-b-${run}`);
    const para = new Y.XmlElement('paragraph');
    para.insert(0, [new Y.XmlText('Rich Yjs paragraph')]);
    container.insert(0, [para]);
    group.insert(0, [container]);
  });
  const deltaB64 = Buffer.from(Y.encodeStateAsUpdate(extDoc, baseSv)).toString('base64');
  const svB64 = Buffer.from(Y.encodeStateVector(extDoc)).toString('base64');
  extDoc.destroy();

  const syncRes = await extCall('POST', `/api/pages/${extPage.data.id}/sync`, { update: deltaB64, stateVector: svB64 });
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.data.ok, true);
  assert.equal(syncRes.data.title, 'BlockNote Synced Title');

  const postSyncBody = await extCall('GET', `/api/pages/${extPage.data.id}/body`);
  assert.equal(postSyncBody.status, 200);
  assert.equal(postSyncBody.data.title, 'BlockNote Synced Title');
  assert.ok(postSyncBody.data.content.includes('Rich Yjs paragraph'));
  assert.equal(postSyncBody.data.preservedMediaCount, 1);

  // Verify the web session sees the synced note, reply, fingerprint, and attached file
  const commentsOnServer = await alice.ok('GET', `/api/pages/${extPage.data.id}/comments`);
  assert.ok(commentsOnServer.some((c) => c.id === hl.data.id && c.body === 'Synced extension note' && c.quote_pdf_fingerprint === fp));
  assert.ok(commentsOnServer.some((c) => c.id === hlReply.data.id && c.thread_id === hl.data.id && c.body === 'Synced extension reply'));

  // Verify PDF-notes manager endpoint lists the PDF note session
  const pdfNotesRes = await extCall('GET', `/api/workspaces/${ws.id}/pdf-notes`);
  assert.equal(pdfNotesRes.status, 200);
  const foundNoteGroup = pdfNotesRes.data.find((g) => g.page_id === extPage.data.id && g.quote_pdf_fingerprint === fp);
  assert.ok(foundNoteGroup, 'workspace pdf-notes manager lists the PDF note group');
  assert.equal(foundNoteGroup.note_count, 1);
  assert.equal(foundNoteGroup.file_name, 'paper.pdf');

  // Upload & embed scraped HTML page block + bookmark item with keywords
  const htmlClip = await extCall('POST', `/api/pages/${extPage.data.id}/files`, new TextEncoder().encode('<!doctype html><html><body><h1>Clipped</h1></body></html>'), {
    'content-type': 'text/html; charset=utf-8',
    'x-filename': encodeURIComponent('clipped-page.html'),
  });
  assert.equal(htmlClip.status, 201);
  assert.equal(htmlClip.data.mime, 'text/html');

  const embeddedHtml = await extCall('POST', `/api/pages/${extPage.data.id}/blocks/html`, {
    url: htmlClip.data.url,
    name: htmlClip.data.name,
    sourceUrl: 'https://example.com/article',
    keywords: ['research', '#ai'],
  });
  assert.equal(embeddedHtml.status, 201);
  assert.equal(embeddedHtml.data.inserted, true);
  assert.deepEqual(embeddedHtml.data.keywords, ['research', 'ai']);

  const bookmarked = await extCall('POST', `/api/pages/${extPage.data.id}/blocks/bookmark`, {
    url: 'https://example.com/bookmark-target',
    title: 'Example Bookmark',
    note: 'Important reference',
    keywords: 'reading, ai',
  });
  assert.equal(bookmarked.status, 201);
  assert.equal(bookmarked.data.inserted, true);
  assert.deepEqual(bookmarked.data.keywords, ['reading', 'ai']);

  // the same address again, however it is written, isn't added twice
  const save = (pageId, extra) => extCall('POST', `/api/pages/${pageId}/blocks/bookmark`, { url: 'http://example.com/bookmark-target/?utm_source=x#part', title: 'Another title', ...extra });
  let again = await save(extPage.data.id, {});
  assert.deepEqual([again.status, again.data.duplicate, again.data.updated, again.data.conflict], [200, true, false, false]);
  again = await save(extPage.data.id, { keywords: 'ai, later', note: 'A different note' });
  assert.deepEqual([again.data.updated, again.data.conflict], [true, true], 'new keywords are added; the note is a conflict');
  assert.deepEqual([again.data.existing.note, again.data.existing.title, again.data.existing.keywords], ['Important reference', 'Example Bookmark', ['reading', 'ai', 'later']]);
  again = await save(extPage.data.id, { note: 'A different note', replaceNote: true });
  assert.deepEqual([again.data.updated, again.data.conflict, again.data.existing.note], [true, false, 'A different note']);
  const info = await extCall('GET', `/api/pages/${extPage.data.id}`);
  const wid = info.data.project.workspace_id;
  const marked = async () => (await extCall('GET', `/api/workspaces/${wid}/clips?kind=bookmark`)).data.clips.filter((c) => c.url.includes('bookmark-target'));
  assert.deepEqual((await marked()).map((c) => [c.note, c.keywords.join()]), [['A different note', 'reading,ai,later']], 'one entry, up to date');
  // saved to another page of the workspace: still the one bookmark
  const otherPage = await extCall('POST', `/api/projects/${info.data.project.id}/pages`, {});
  again = await save(otherPage.data.id, {});
  assert.deepEqual([again.data.duplicate, again.data.pageId], [true, extPage.data.id]);
  const looked = await extCall('GET', `/api/workspaces/${wid}/bookmarks/lookup?url=${encodeURIComponent('https://EXAMPLE.com/bookmark-target')}`);
  assert.equal(looked.data.bookmark.pageId, extPage.data.id);
  assert.equal((await extCall('GET', `/api/workspaces/${wid}/bookmarks/lookup?url=${encodeURIComponent('https://example.com/bookmark-target?id=2')}`)).data.bookmark, null, 'a real parameter makes it another address');

  // Upload a normal unclipped .html file + post normal text/image notes -> verify neither leaks into Scraped HTML or pdf-notes?includeHtml=1
  const normalHtmlAttach = await extCall('POST', `/api/pages/${extPage.data.id}/files`, new TextEncoder().encode('<!doctype html><html><body>Regular attachment</body></html>'), {
    'content-type': 'text/html; charset=utf-8',
    'x-filename': encodeURIComponent('normal-attachment.html'),
  });
  assert.equal(normalHtmlAttach.status, 201);
  await extCall('POST', `/api/pages/${extPage.data.id}/comments`, {
    body: 'Normal text note',
    quote: 'hello',
    quoteStart: 0,
    quoteEnd: 5,
  });
  await extCall('POST', `/api/pages/${extPage.data.id}/comments`, {
    body: 'Normal image note',
    quote: 'diagram',
    quotePdfUrl: '/api/files/00000000-0000-0000-0000-000000000001/diagram.png',
    quoteStart: 0,
    quoteEnd: 0,
  });

  const clipsAll = await extCall('GET', `/api/workspaces/${ws.id}/clips`);
  assert.equal(clipsAll.status, 200);
  assert.equal(clipsAll.data.clips.length, 2);
  assert.ok(!clipsAll.data.clips.some((c) => c.file_name === 'normal-attachment.html'), 'unclipped HTML file does not appear in scraped HTML clips');
  assert.ok(clipsAll.data.keywords.some((k) => k.keyword === 'ai' && k.count === 2));

  const pdfNotesWithHtml = await extCall('GET', `/api/workspaces/${ws.id}/pdf-notes?includeHtml=1`);
  assert.equal(pdfNotesWithHtml.status, 200);
  assert.ok(!pdfNotesWithHtml.data.some((g) => g.kind === 'html' && (g.preview_body === 'Normal text note' || g.preview_body === 'Normal image note')), 'normal text and image notes are never listed as HTML notes');

  const clipsFiltered = await extCall('GET', `/api/workspaces/${ws.id}/clips?kind=bookmark&keyword=reading&q=Example`);
  assert.equal(clipsFiltered.status, 200);
  assert.equal(clipsFiltered.data.clips.length, 1);
  assert.equal(clipsFiltered.data.clips[0].title, 'Example Bookmark');

  const clipsHtmlFiltered = await extCall('GET', `/api/workspaces/${ws.id}/clips?kind=html&keyword=research`);
  assert.equal(clipsHtmlFiltered.status, 200);
  assert.equal(clipsHtmlFiltered.data.clips.length, 1);

  // two saves at once make one
  const spare = await extCall('POST', `/api/projects/${info.data.project.id}/pages`, {});
  const both = await Promise.all([1, 2].map(() => extCall('POST', `/api/pages/${spare.data.id}/blocks/bookmark`, { url: 'https://example.com/twice', title: 'Twice' })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);

  const afterClipBody = await extCall('GET', `/api/pages/${extPage.data.id}/body`);
  assert.equal(afterClipBody.status, 200);
  assert.equal(afterClipBody.data.preservedMediaCount, 2, 'both PDF and HTML blocks are preserved');
  assert.ok(afterClipBody.data.content.includes('Example Bookmark'), 'bookmark title is indexed in page content');
  assert.ok(afterClipBody.data.content.includes('#reading'), 'bookmark keywords are indexed in page content');

  // Verify bookmark inserts a structured <bookmark> card element with separate title, url, keywords, and note
  const bmSnap = await extCall('GET', `/api/pages/${extPage.data.id}/snapshot`);
  assert.equal(bmSnap.status, 200);
  const bmDoc = new Y.Doc();
  Y.applyUpdate(bmDoc, bmSnap.data);
  const bookmarks = [];
  const collectBookmarks = (n) => {
    for (const c of n.toArray()) {
      if (c instanceof Y.XmlElement) {
        if (c.nodeName === 'bookmark') bookmarks.push(c.getAttributes());
        else collectBookmarks(c);
      }
    }
  };
  collectBookmarks(bmDoc.getXmlFragment('document-store'));
  bmDoc.destroy();
  const bmNode = bookmarks.find((b) => b.url === 'https://example.com/bookmark-target');
  assert.ok(bmNode, 'bookmark card block exists');
  assert.equal(bmNode.title, 'Example Bookmark', 'bookmark title excludes #keywords');
  assert.ok(String(bmNode.keywords ?? '').includes('reading'), 'keywords stored in bookmark metadata');

  // Logout revokes the bearer token
  const out = await extCall('POST', '/api/auth/logout');
  assert.equal(out.status, 204);
  const afterLogout = await extCall('GET', '/api/me');
  assert.equal(afterLogout.status, 401);

  await alice.ok('DELETE', `/api/pages/${extPage.data.id}?files=delete`);
  console.log('✓ extension token auth, CORS, PDF upload/embed, highlight note sync, and logout');
}

// --- security regressions: read-only files, per-page share limits, shared-storage import, moves, passwords ---
{
  const wsX = await alice.ok('POST', '/api/workspaces', { name: `Regress ${run}`, storageId: home.id });
  await alice.ok('POST', `/api/workspaces/${wsX.id}/members`, { email: bob.email, role: 'member' });
  const locked = await alice.ok('POST', `/api/workspaces/${wsX.id}/projects`, { name: 'Locked', readOnly: true });
  const lockedPage = await alice.ok('POST', `/api/projects/${locked.id}/pages`, {});
  const html = new TextEncoder().encode('<!doctype html><p>original</p>');
  const doc = await alice.ok('POST', `/api/pages/${lockedPage.id}/files`, html, { 'content-type': 'text/html', 'x-filename': 'a.html' });
  const conn = await alice.connect(lockedPage.id);
  const block = new Y.XmlElement('html');
  block.setAttribute('url', doc.url);
  conn.doc.getXmlFragment('document-store').push([block]);
  await sleep(2500);
  conn.close();
  await sleep(1500);
  assert.equal((await bob.call('PUT', `/api/files/${doc.id}`, new TextEncoder().encode('<p>defaced</p>'), { 'content-type': 'text/html' })).status, 403, 'a read-only member cannot overwrite a file');
  console.log('✓ regression: read-only members cannot overwrite HTML files');

  const open = (await alice.ok('GET', `/api/workspaces/${wsX.id}/projects`)).find((p) => p.name === 'General');
  const root = await alice.ok('POST', `/api/projects/${open.id}/pages`, {});
  const secret = await alice.ok('POST', `/api/projects/${open.id}/pages`, { parentId: root.id });
  const hidden = await alice.ok('POST', `/api/pages/${secret.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 's.png' });
  await alice.ok('PATCH', `/api/pages/${secret.id}/share-role`, { role: 'none' });
  const share = await alice.ok('POST', `/api/pages/${root.id}/shares`, { role: 'viewer', includeSubpages: true });
  const guest = new Client('guest');
  await guest.ok('GET', `/api/share/${share.token}`);
  assert.equal((await guest.call('GET', hidden.url)).status, 401, 'a file on a not-shared subpage stays private');
  console.log('✓ regression: share links respect per-page "not shared" for files');

  // a second storage entry naming the same folder must not lose files when the old one is "removed"
  const twin = await alice.ok('POST', '/api/users/me/storages', { name: 'Home again', url: davUrl('alice'), username: dav.user, password: dav.pass });
  let moved = await alice.ok('POST', `/api/workspaces/${wsX.id}/migrate`, { toStorageId: twin.id, removeOld: true, start: true });
  for (let i = 0; !moved.done && i < 40; i++) moved = await alice.ok('POST', `/api/workspaces/${wsX.id}/migrate`, { toStorageId: twin.id, removeOld: true });
  assert.deepEqual([...(await alice.ok('GET', hidden.url))], [...png], 'the file survived');
  console.log('✓ regression: moving between two entries for one folder keeps the files');

  const other = new Client('bob-again');
  await other.ok('POST', '/api/auth/login', { email: bob.email, password: 'correct horse battery' });
  const token = await other.ok('POST', '/api/mcp-tokens', { name: 'old' });
  assert.ok(token);
  await bob.ok('PATCH', '/api/settings/profile', { currentPassword: 'correct horse battery', newPassword: 'another long password' });
  assert.equal((await bob.call('GET', '/api/me')).status, 200, 'the session changing the password stays');
  await other.expect(401, 'GET', '/api/me');
  assert.deepEqual(await bob.ok('GET', '/api/mcp-tokens'), [], 'MCP tokens are revoked');
  console.log('✓ regression: a password change ends other sessions and MCP tokens');

  // more files than one request may delete from storage: the rest follow later
  const bulk = await alice.ok('POST', `/api/projects/${open.id}/pages`, {});
  const many = [];
  for (let i = 0; i < 25; i++) many.push(await alice.ok('POST', `/api/pages/${bulk.id}/files`, png, { 'content-type': 'image/png', 'x-filename': `bulk${i}.png` }));
  const stored = () => [...dav.files.keys()].filter((k) => many.some((f) => k.includes(f.id))).length;
  assert.equal(stored(), 25);
  assert.equal((await alice.ok('DELETE', `/api/pages/${bulk.id}?files=delete`)).filesDeleted, 25);
  // Up to 20 go with the request; the once-a-minute background pass may or may not have taken the rest yet.
  assert.ok(stored() <= 5, `most are gone at once (${stored()} left)`);
  for (const f of many) await alice.expect(404, 'GET', f.url);
  const spare = await alice.ok('POST', `/api/pages/${root.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'spare.png' });
  await alice.ok('DELETE', `/api/files/${spare.id}?force=1`);
  assert.equal(stored(), 0, 'the next deletion finishes the job');
  console.log('✓ regression: large deletions are worked off over several requests');
}

// --- error log and memory cleaning (admin) ---
{
  await bob.expect(403, 'GET', '/api/admin/errors');
  await bob.expect(403, 'DELETE', '/api/admin/errors');
  await bob.expect(403, 'POST', '/api/admin/clean');
  await alice.ok('DELETE', '/api/admin/errors');
  // a storage that stops answering is a server-side failure worth recording
  const gone = await startWebDav();
  await fetch(`${gone.url}/x/`, { method: 'MKCOL', headers: { authorization: `Basic ${btoa(`${gone.user}:${gone.pass}`)}` } });
  const flaky = await alice.ok('POST', '/api/users/me/storages', { name: 'Flaky', url: `${gone.url}/x`, username: gone.user, password: gone.pass });
  const wsE = await alice.ok('POST', '/api/workspaces', { name: `Errors ${run}`, storageId: flaky.id });
  const project = (await alice.ok('GET', `/api/workspaces/${wsE.id}/projects`))[0];
  const page = await alice.ok('POST', `/api/projects/${project.id}/pages`, {});
  const file = await alice.ok('POST', `/api/pages/${page.id}/files`, png, { 'content-type': 'image/png', 'x-filename': 'e.png' });
  gone.close();
  await sleep(500);
  for (let i = 0; i < 2; i++) assert.equal((await alice.call('GET', `${file.url}?token=secret`)).status, 502);
  await sleep(500);
  const logged = await alice.ok('GET', '/api/admin/errors');
  const entry = logged.find((e) => e.context === `GET ${file.url}`);
  assert.ok(entry, `the failed download is logged: ${JSON.stringify(logged)}`);
  assert.equal(entry.count, 2, 'repeats are counted in one entry');
  assert.ok(!JSON.stringify(logged).includes('secret'), 'query strings stay out of the log');
  const cleaned = await alice.ok('POST', '/api/admin/clean');
  assert.equal(typeof cleaned.expiredRows, 'number');
  assert.equal(typeof cleaned.queuedDeletes, 'number');
  assert.equal((await alice.ok('GET', '/api/me')).user.email, alice.email, 'the session survives cleaning');
  await alice.ok('DELETE', '/api/admin/errors');
  assert.deepEqual(await alice.ok('GET', '/api/admin/errors'), []);
  console.log('✓ error log and memory cleaning: admins only, repeats counted, secrets left out');
}

// --- trash and restore ---
{
  await fetch(`${dav.url}/trash/`, { method: 'MKCOL', headers: { authorization: `Basic ${btoa(`${dav.user}:${dav.pass}`)}` } });
  const binStore = await alice.ok('POST', '/api/users/me/storages', { name: 'Trash test', url: `${dav.url}/trash`, username: dav.user, password: dav.pass });
  const wsT = await alice.ok('POST', '/api/workspaces', { name: `Trash ${run}`, storageId: binStore.id });
  const [project] = await alice.ok('GET', `/api/workspaces/${wsT.id}/projects`);
  await alice.ok('POST', `/api/workspaces/${wsT.id}/members`, { email: bob.email, role: 'member' });
  const parent = await alice.ok('POST', `/api/projects/${project.id}/pages`, {});
  const child = await alice.ok('POST', `/api/projects/${project.id}/pages`, { parentId: parent.id });
  const share = await alice.ok('POST', `/api/pages/${parent.id}/shares`, { role: 'viewer' });
  const guest = new Client('guest');
  await guest.ok('GET', `/api/share/${share.token}`);
  assert.equal((await alice.ok('DELETE', `/api/pages/${parent.id}`)).trashed, true);
  await alice.expect(404, 'GET', `/api/pages/${parent.id}`);
  await alice.expect(404, 'GET', `/api/pages/${child.id}`);
  await bob.expect(404, 'GET', `/api/pages/${child.id}`);
  assert.ok([401, 404].includes((await guest.call('GET', `/api/pages/${parent.id}`)).status), 'a share link does not reach into the trash');
  const tree = await alice.ok('GET', `/api/workspaces/${wsT.id}/tree`);
  assert.ok(!tree.projects.some((p) => p.name === 'Trash'), 'the trash is not listed as a project');
  assert.equal(Object.values(tree.pages).flat().length, 0, 'trashed pages leave the tree');
  const listed = await bob.ok('GET', `/api/workspaces/${wsT.id}/trash`);
  assert.deepEqual(listed.map((r) => r.page_id), [parent.id], 'an editor of the project sees it, once, with its subpages inside');
  const restored = await bob.ok('POST', `/api/workspaces/${wsT.id}/trash/${parent.id}/restore`);
  assert.equal(restored.project_id, project.id);
  assert.equal((await alice.ok('GET', `/api/pages/${child.id}`)).page.parent_id, parent.id, 'subpages come back under it');
  await alice.ok('DELETE', `/api/pages/${child.id}`);
  await alice.ok('DELETE', `/api/workspaces/${wsT.id}/trash/${child.id}`);
  assert.deepEqual(await alice.ok('GET', `/api/workspaces/${wsT.id}/trash`), []);
  await alice.ok('DELETE', `/api/pages/${parent.id}`);
  await alice.ok('DELETE', `/api/workspaces/${wsT.id}`);
  console.log('✓ trash: hidden from everyone and every link, restorable with subpages, removable for good');
}

a.close();
dav.close();
console.log('\nAll API checks passed');
process.exit(0);
