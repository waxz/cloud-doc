// Builds and deploys the Cloudflare Pages project using `pages/wrangler.toml`.
// Runs `wrangler pages deploy` with `cwd = pages/` so Wrangler picks up
// `pages/wrangler.toml` (`WORKER` service binding, compatibility date/flags)
// rather than the root Worker `wrangler.toml`.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const extraArgs = process.argv.slice(2);

const build = spawnSync('npm', ['run', 'build:pages'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (build.status !== 0) process.exit(build.status ?? 1);

const wranglerBin = resolve('node_modules/.bin/wrangler' + (process.platform === 'win32' ? '.cmd' : ''));
const env = { ...process.env };
delete env.PWD;
delete env.INIT_CWD;

const deploy = spawnSync(wranglerBin, ['pages', 'deploy', 'dist', '--no-bundle', ...extraArgs], {
  cwd: resolve('pages'),
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(deploy.status ?? 1);
