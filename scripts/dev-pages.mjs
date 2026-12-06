// Runs Cloud Doc locally as a Cloudflare Pages project.
//
// By default runs in local multi-worker mode (`cloud-doc-pages` + `cloud-doc-pages-do`)
// inside a temporary staging directory with an isolated `.wrangler/pages-state`
// store so:
//   1. `PageRoom` runs with Durable Object SQLite (`new_sqlite_classes`) enabled.
//   2. `cloud-doc-pages-do` never collides with `npm run dev` (`cloud-doc`) in
//      Wrangler's dev registry or `.wrangler/state` (preventing `SQLITE_BUSY`).
//
// Pass `--attach` when `npm run dev` (`cloud-doc`) is already running: forwards
// `/api/*`, `/parties/*`, and `/mcp` to that Worker via `WORKER` Service Binding
// (single SQLite owner, shared live documents).
//
// Options:
//   --port <port>          Port to listen on (default: 8788 or process.env.PORT)
//   --persist-to <dir>     Local D1/DO/R2 state directory (default: .wrangler/pages-state)
//   --attach               Forward API/sync/MCP via WORKER service binding to running `cloud-doc`
//   --skip-build           Skip running build-pages.mjs before starting dev
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
}

const port = flag('--port', process.env.PORT || '8788');
const persistTo = resolve(flag('--persist-to', '.wrangler/pages-state'));
const skipBuild = argv.includes('--skip-build');
const attach = argv.includes('--attach');

function runSync(cmd, args) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

runSync('node', ['scripts/ensure-storage-key.mjs', '--local']);
if (!skipBuild || !existsSync('pages/dist')) {
  runSync('node', ['scripts/build-pages.mjs']);
}

// Stage outside the repo root so Wrangler's dev config lookup cannot walk up
// to the root Worker `wrangler.toml`.
const stageDir = join(tmpdir(), `cloud-doc-pages-dev-${port}`);
const publicDir = join(stageDir, 'public');
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(publicDir, { recursive: true });
cpSync(resolve('pages/dist'), publicDir, { recursive: true });

if (attach) {
  console.log('[dev:pages] Attaching to running "cloud-doc" Worker via WORKER service binding.');
  writeFileSync(
    join(stageDir, 'wrangler.toml'),
    `name = "cloud-doc-pages"
pages_build_output_dir = "public"
compatibility_date = "2026-11-01"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]

[[services]]
binding = "WORKER"
service = "cloud-doc"
`
  );
} else {
  writeFileSync(
    join(stageDir, 'wrangler.toml'),
    `name = "cloud-doc-pages"
pages_build_output_dir = "public"
compatibility_date = "2026-11-01"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]

[[durable_objects.bindings]]
name = "PageRoom"
class_name = "PageRoom"
script_name = "cloud-doc-pages-do"

[[d1_databases]]
binding = "DB"
database_name = "cloud-doc"

[[r2_buckets]]
binding = "R2"
bucket_name = "cloud-doc"

[vars]
PASSWORD_ITERATIONS = "50000"
`
  );
  writeFileSync(
    join(stageDir, 'do-worker.toml'),
    `name = "cloud-doc-pages-do"
main = "public/_worker.js"
no_bundle = true
compatibility_date = "2026-11-01"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]

[[durable_objects.bindings]]
name = "PageRoom"
class_name = "PageRoom"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["PageRoom"]

[[d1_databases]]
binding = "DB"
database_name = "cloud-doc"

[[r2_buckets]]
binding = "R2"
bucket_name = "cloud-doc"

[vars]
PASSWORD_ITERATIONS = "50000"
`
  );
  if (existsSync('.dev.vars')) {
    copyFileSync('.dev.vars', join(stageDir, '.dev.vars'));
  }
}

const wranglerBin = resolve('node_modules/.bin/wrangler' + (process.platform === 'win32' ? '.cmd' : ''));
const env = { ...process.env };
delete env.PWD;
delete env.INIT_CWD;

const wranglerArgs = [
  'pages',
  'dev',
  '--ip',
  '127.0.0.1',
  '--port',
  String(port),
  ...(attach ? [] : ['-c', 'wrangler.toml', '-c', 'do-worker.toml', '--persist-to', persistTo]),
];

const child = spawn(wranglerBin, wranglerArgs, {
  cwd: stageDir,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => child.kill(sig));
}
child.on('exit', (code, signal) => {
  rmSync(stageDir, { recursive: true, force: true });
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
