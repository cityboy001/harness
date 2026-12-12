import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import ssh2 from 'ssh2';
import { create } from 'tar';
import { buildFrontend, frontendBuildInputs } from './build-cache.mjs';

const root = resolve(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const options = {
  help: { type: 'boolean', short: 'h' },
  credentials: { type: 'string', default: join(root, '服务器登录.txt') },
  'bind-address': { type: 'string', default: process.env.HARNESS_DEPLOY_BIND },
  'auto-bind': { type: 'boolean' },
  chromium: { type: 'string', default: process.env.BUILDER_TEST_CHROMIUM ??
    (windows ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/chromium') },
  'reuse-dependencies': { type: 'boolean' },
  'force-build': { type: 'boolean' },
  'skip-tests': { type: 'boolean' },
  'check-ssh': { type: 'boolean' },
  'build-only': { type: 'boolean' },
};

function run(command, args, settings = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...settings });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.stderr?.toString().trim();
    throw new Error(detail || [command, ...args].join(' ') + ' failed (' + (result.signal ?? result.status) + ').');
  }
  return result.stdout?.toString();
}

async function credentials(path) {
  const lines = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
  const entries = lines.map(line => /^[^:：=]*[:：=](.+)$/.exec(line)?.[1].trim());
  if (entries.length !== 3 || entries.some(value => !value)) {
    throw new Error('Expected three entries in the credentials file: address, username, password.');
  }
  const [host, username, password] = entries;
  return { host, username, password };
}

function windowsBindAddress() {
  if (!windows) throw new Error('--auto-bind is available on Windows. Use --bind-address on this system.');
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $physical = @(Get-NetAdapter -Physical | Where-Object Status -eq 'Up')
    $routes = Get-NetIPConfiguration | Where-Object {
      $_.InterfaceIndex -in $physical.ifIndex -and $_.IPv4DefaultGateway -and $_.IPv4Address
    } | Sort-Object @{Expression = { $_.NetIPv4Interface.InterfaceMetric }}
    foreach ($route in $routes) {
      $address = Get-NetIPAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 -AddressState Preferred |
        Where-Object { -not $_.SkipAsSource -and $_.IPAddress -notlike '169.254.*' } |
        Select-Object -First 1 -ExpandProperty IPAddress
      if ($address) { $address; break }
    }
  `;
  const address = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (!address) throw new Error('No active physical IPv4 adapter with a default gateway. Pass --bind-address with your local IPv4 address.');
  console.log('Using local IPv4 address ' + address + '.');
  return address;
}

async function buildAndTest(args, directory) {
  const env = {
    ...process.env,
    ...(windows && { TEMP: directory, TMP: directory }),
    BUILDER_TEST_CHROMIUM: resolve(args.chromium),
  };
  const npm = windows ? 'npm.cmd' : 'npm';
  const staged = windows && !args['reuse-dependencies'];
  const cwd = staged ? directory : root;
  const settings = { env, shell: windows, cwd };
  let installed = false;
  async function ensureDependencies() {
    if (installed || args['reuse-dependencies']) return;
    if (staged) {
      const inputs = args['skip-tests'] ? frontendBuildInputs : [...frontendBuildInputs, 'server', 'test', 'deploy/backup.mjs'];
      for (const name of inputs) {
        const source = join(root, name);
        if (await stat(source).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
          await cp(source, join(cwd, name), { recursive: true });
        }
      }
    }
    run(npm, ['ci'], settings);
    installed = true;
  }
  run('git', ['status', '--short']);
  const built = await buildFrontend(root, env, async () => {
    await ensureDependencies();
    run(npm, ['run', 'build'], settings);
    if (staged) {
      const output = join(root, 'dist');
      const previous = join(directory, 'previous-dist');
      const hadOutput = await rename(output, previous).then(() => true, error => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      });
      try {
        await cp(join(cwd, 'dist'), output, { recursive: true });
      } catch (error) {
        await rm(output, { recursive: true, force: true });
        if (hadOutput) await rename(previous, output);
        throw error;
      }
    }
  }, { force: args['force-build'] });
  if (!built) console.log('Reusing verified frontend build from dist.');
  if (!args['skip-tests']) {
    await ensureDependencies();
    if (staged && !built) await cp(join(root, 'dist'), join(cwd, 'dist'), { recursive: true });
    run(npm, ['test', '--', '--test-concurrency=1'], settings);
  }
}

export async function packageArchive(archive) {
  const output = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'server', 'src', 'test'], {
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  });
  const paths = [...new Set(output.split('\0').filter(Boolean))].sort();
  const files = [];
  for (const path of paths) {
    const info = await lstat(join(root, path)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (info?.isFile()) files.push(path);
  }
  await create({ file: archive, cwd: root, gzip: true, strict: true }, [...files, 'package.json', 'package-lock.json', 'dist', 'deploy/backup.mjs', 'deploy/prune-releases.mjs']);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  return hash.digest('hex');
}

function serverHostKeys(host, port, file) {
  const lookup = port === 22 ? host : '[' + host + ']:' + port;
  const result = spawnSync('ssh-keygen', ['-F', lookup, '-f', file], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || 'No verified SSH host key for ' + lookup + ' in ' + file + '.');
  }
  const keys = new Map();
  const revoked = new Set();
  for (const line of result.stdout.trim().split(/\r?\n/)) {
    if (line.startsWith('#')) continue;
    const fields = line.trim().split(/\s+/);
    const [marker] = fields;
    if (marker === '@revoked') {
      revoked.add(fields[3]);
    } else if (!marker.startsWith('@')) {
      const [, type, key] = fields;
      keys.set(key, type);
    }
  }

  const algorithms = new Set();
  for (const [key, type] of keys) {
    if (revoked.has(key)) {
      keys.delete(key);
      continue;
    }
    if (type === 'ssh-rsa') {
      algorithms.add('rsa-sha2-512');
      algorithms.add('rsa-sha2-256');
    } else {
      algorithms.add(type);
    }
  }
  if (!algorithms.size) throw new Error('No usable SSH host key for ' + lookup + ' in ' + file + '.');
  return {
    algorithms: { serverHostKey: [...algorithms] },
    hostVerifier: key => keys.has(key.toString('base64')),
  };
}

async function connectServer(login, bindAddress, knownHosts = join(homedir(), '.ssh', 'known_hosts'), readyTimeout = 20000) {
  const port = login.port ?? 22;
  const verification = serverHostKeys(login.host, port, knownHosts);
  const client = new ssh2.Client();
  const ready = Promise.race([
    once(client, 'ready'),
    once(client, 'close').then(() => { throw new Error('SSH closed before authentication completed.'); }),
  ]);
  client.on('error', error => console.error('SSH: ' + error.message));

  try {
    client.connect({
      ...login,
      port,
      localAddress: bindAddress,
      ...verification,
      readyTimeout,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
    });
    await ready;
    return client;
  } catch (error) {
    client.end();
    const source = bindAddress ? ' from ' + bindAddress : '';
    throw new Error('SSH login to ' + login.host + ':' + port + source + ' failed: ' + error.message, { cause: error });
  }
}

class ReleaseStatusUnknown extends Error {}

async function readReleaseResult(login, bindAddress, knownHosts, release, deadline) {
  const remaining = () => Math.max(1, deadline - Date.now());
  const client = await connectServer(login, bindAddress, knownHosts, Math.min(10000, remaining()));
  let timeout;
  try {
    const path = '/srv/ai-site-builder/.release-' + release + '/.deploy-result';
    const read = async () => {
      const channel = await promisify(client.exec.bind(client))('if [ -f ' + path + ' ]; then cat -- ' + path + '; fi');
      const closed = once(channel, 'close');
      let output = '';
      channel.on('data', chunk => { output += chunk.toString(); });
      const [status] = await closed;
      return status === 0 ? output.trim() : '';
    };
    const expired = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('SSH status check timed out.')), Math.min(10000, remaining()));
    });
    return await Promise.race([read(), expired]);
  } finally {
    clearTimeout(timeout);
    client.destroy();
  }
}

export async function recoverReleaseResult(readResult, release, digest, timeoutMs = 180000) {
  console.log('SSH 未收到发布结果，正在重连核对版本 ' + release + '…');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await readResult(deadline).catch(() => '');
    if (result === 'live ' + digest) {
      console.log('服务器已确认该版本通过上线验收。');
      return;
    }
    if (result === 'failed ' + digest) throw new Error('服务器确认版本 ' + release + ' 发布失败，请查看远端日志。');
    const remaining = deadline - Date.now();
    if (remaining > 0) await wait(Math.min(5000, remaining));
  }
  throw new ReleaseStatusUnknown('暂未确认版本 ' + release + ' 的结果。请先核对远端状态，再决定是否重跑。');
}

export async function publish(login, bindAddress, archive, release, digest, knownHosts) {
  if (!/^\d{8}T\d{6}Z$/.test(release) || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('Invalid release identifier or SHA-256.');
  }
  const script = (await readFile(join(import.meta.dirname, 'release.sh'), 'utf8')).replace(/\r\n/g, '\n');
  const client = await connectServer(login, bindAddress, knownHosts);
  let status;
  try {
    const name = basename(archive);
    const pending = name + '.part';
    let uploadTimer;
    try {
      const expired = new Promise((_, reject) => {
        uploadTimer = setTimeout(() => reject(new Error('SFTP upload timed out.')), 60000);
      });
      const upload = (async () => {
        const sftp = await promisify(client.sftp.bind(client))();
        await promisify(sftp.fastPut.bind(sftp))(archive, pending, {
          concurrency: 8, step: () => uploadTimer.refresh(),
        });
        await promisify(sftp.rename.bind(sftp))(pending, name);
        sftp.end();
      })();
      await Promise.race([upload, expired]);
    } finally {
      clearTimeout(uploadTimer);
    }
    console.log('Uploaded ' + name);

    try {
      const channel = await promisify(client.exec.bind(client))('bash -s -- ' + release + ' ' + digest);
      const closed = once(channel, 'close');
      channel.once('exit', code => { status = code; });
      channel.pipe(process.stdout, { end: false });
      channel.stderr.pipe(process.stderr, { end: false });
      channel.end(script);
      const [code] = await closed;
      status ??= code;
    } catch (error) {
      console.error('SSH: ' + error.message);
    }
  } finally {
    client.end();
  }
  if (status === 0) return;
  if (Number.isInteger(status)) throw new Error('Remote release ' + release + ' failed. See the server output above.');
  await recoverReleaseResult(deadline => readReleaseResult(login, bindAddress, knownHosts, release, deadline), release, digest);
}

async function main() {
  const { values: args } = parseArgs({ options });
  if (args.help) {
    console.log('Usage: node deploy/deploy.mjs [--credentials FILE] [--bind-address IP] [--chromium PATH]\n' +
      '                        [--reuse-dependencies] [--force-build] [--skip-tests] [--check-ssh] [--build-only] [--auto-bind]');
    return;
  }
  let login;
  let bindAddress;
  if (args['build-only'] && args['check-ssh']) throw new Error('Choose either --build-only or --check-ssh.');
  if (!args['build-only']) {
    login = await credentials(args.credentials);
    bindAddress = args['bind-address'] || (args['auto-bind'] ? windowsBindAddress() : undefined);
    const connection = await connectServer(login, bindAddress);
    connection.end();
    console.log('SSH login verified for ' + login.host + '.');
    if (args['check-ssh']) return;
  }
  if (!args['skip-tests']) {
    const chromium = await stat(resolve(args.chromium)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!chromium?.isFile()) throw new Error('Set --chromium to the path of an installed Chromium browser.');
  }
  const temporaryRoot = windows ? join(root, '.deploy-tmp') : tmpdir();
  if (windows) await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, 'builder-deploy-'));
  let release;
  try {
    await buildAndTest(args, directory);
    release = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
    const archive = join(directory, 'builder-' + release + '.tar.gz');
    const digest = await packageArchive(archive);
    console.log('Prepared release ' + release);
    if (args['build-only']) {
      console.log('Local build and archive check passed.');
      return;
    }
    await publish(login, bindAddress, archive, release, digest);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log('\n发布成功 · 版本 ' + release);
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    const unknown = error instanceof ReleaseStatusUnknown;
    console.error(unknown ? error.message : 'Deployment failed: ' + error.message);
    process.exitCode = unknown ? 2 : 1;
  }
}
