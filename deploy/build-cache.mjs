import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const frontendBuildInputs = [
  'src', 'public', 'index.html', 'vite.config.ts', 'tsconfig.json',
  'package.json', 'package-lock.json', '.npmrc',
  '.env', '.env.local', '.env.production', '.env.production.local',
];

async function fingerprint(directory, paths, settings) {
  const hash = createHash('sha256').update(JSON.stringify(settings));
  async function add(path) {
    const absolute = join(directory, path);
    const info = await lstat(absolute).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) {
      hash.update(JSON.stringify([path, 'missing']));
    } else if (info.isDirectory()) {
      const names = (await readdir(absolute)).sort();
      hash.update(JSON.stringify([path, 'directory', names.length]));
      for (const name of names) if (!await add(path + '/' + name)) return false;
    } else if (info.isFile()) {
      const content = await readFile(absolute);
      hash.update(JSON.stringify([path, 'file', content.length])).update(content);
    } else {
      return false;
    }
    return true;
  }
  for (const path of paths) if (!await add(path)) return null;
  return hash.digest('hex');
}

export async function buildFrontend(directory, env, build, { force = false } = {}) {
  const stamp = join(directory, '.deploy-build.json');
  const settings = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    env: Object.keys(env).filter(key => /^(?:VITE_|BROWSERSLIST|NODE_ENV$|NODE_OPTIONS$|SOURCE_DATE_EPOCH$)/i.test(key))
      .sort().map(key => [key, env[key]]),
  };
  const input = await fingerprint(directory, frontendBuildInputs, settings);
  const saved = await readFile(stamp, 'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  });
  if (!force && input && saved?.input === input && saved.output &&
      saved.output === await fingerprint(directory, ['dist'], null)) return false;

  await rm(stamp, { force: true });
  await build();
  if (input && input === await fingerprint(directory, frontendBuildInputs, settings)) {
    const index = await lstat(join(directory, 'dist/index.html'));
    const output = index.isFile() && index.size > 0 && await fingerprint(directory, ['dist'], null);
    if (output) await writeFile(stamp, JSON.stringify({ input, output }));
  }
  return true;
}
