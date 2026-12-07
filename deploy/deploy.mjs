import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import ssh2 from 'ssh2';
import { create } from 'tar';
import { buildFrontend } from './build-cache.mjs';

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

async function buildAndTest(args) {
  const env = {
    ...process.env,
    BUILDER_TEST_CHROMIUM: resolve(args.chromium),
  };
  const npm = windows ? 'npm.cmd' : 'npm';
  const settings = { env, shell: windows };
  run('git', ['status', '--short']);
  if (!args['reuse-dependencies']) run(npm, ['ci'], settings);
  const built = await buildFrontend(root, env, () => run(npm, ['run', 'build'], settings), { force: args['force-build'] });
  if (!built) console.log('Reusing verified frontend build from dist.');
  if (!args['skip-tests']) run(npm, ['test', '--', '--test-concurrency=1'], settings);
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

async function connectServer(login, bindAddress, knownHosts = join(homedir(), '.ssh', 'known_hosts')) {
  const port = login.port ?? 22;
  const verification = serverHostKeys(login.host, port, knownHosts);
  const client = new ssh2.Client();
  const ready = once(client, 'ready');
  client.on('error', error => console.error('SSH: ' + error.message));

  try {
    client.connect({
      ...login,
      port,
      localAddress: bindAddress,
      ...verification,
      readyTimeout: 20000,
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

export async function publish(login, bindAddress, archive, release, digest, knownHosts) {
  if (!/^\d{8}T\d{6}Z$/.test(release) || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('Invalid release identifier or SHA-256.');
  }
  const script = (await readFile(join(import.meta.dirname, 'release.sh'), 'utf8')).replace(/\r\n/g, '\n');
  const client = await connectServer(login, bindAddress, knownHosts);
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

    const channel = await promisify(client.exec.bind(client))('bash -s -- ' + release + ' ' + digest);
    const closed = once(channel, 'close');
    channel.pipe(process.stdout, { end: false });
    channel.stderr.pipe(process.stderr, { end: false });
    channel.end(script);
    const [status] = await closed;
    if (status !== 0) throw new Error('Remote release ' + release + ' failed. See the server output above.');
  } finally {
    client.end();
  }
}

async function main() {
  const { values: args } = parseArgs({ options });
  if (args.help) {
    console.log('Usage: node deploy/deploy.mjs [--credentials FILE] [--bind-address IP] [--chromium PATH]\n' +
      '                        [--reuse-dependencies] [--force-build] [--skip-tests] [--check-ssh] [--auto-bind]');
    return;
  }
  const login = await credentials(args.credentials);
  const bindAddress = args['bind-address'] || (args['auto-bind'] ? windowsBindAddress() : undefined);
  const connection = await connectServer(login, bindAddress);
  connection.end();
  console.log('SSH login verified for ' + login.host + '.');
  if (args['check-ssh']) return;
  if (!args['skip-tests']) {
    const chromium = await stat(resolve(args.chromium)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!chromium?.isFile()) throw new Error('Set --chromium to the path of an installed Chromium browser.');
  }
  await buildAndTest(args);
  const release = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const directory = await mkdtemp(join(tmpdir(), 'builder-deploy-'));
  try {
    const archive = join(directory, 'builder-' + release + '.tar.gz');
    const digest = await packageArchive(archive);
    console.log('Prepared release ' + release);
    await publish(login, bindAddress, archive, release, digest);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log('\n发布成功 · 版本 ' + release);
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error('Deployment failed: ' + error.message);
    process.exitCode = 1;
  }
}
