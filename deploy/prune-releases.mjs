import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const directoryName = /^\.(release|rollback)-(\d{8}T\d{6}Z)$/;

async function file(path) {
  try { return await readFile(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function completed(app, id) {
  const stage = join(app, '.release-' + id);
  const expected = await file(join(stage, 'dist', 'index.html'));
  if (!expected?.length) return false;
  const publicIndex = await file(join(stage, 'public-index.html'));
  if (!publicIndex?.equals(expected)) return false;
  return Boolean((await file(join(app, '.rollback-' + id, 'dist', 'index.html')))?.length);
}

export async function pruneReleaseDirectories(directory, current) {
  const app = resolve(directory);
  if (!/^\d{8}T\d{6}Z$/.test(current)) throw new Error('Invalid current release identifier.');
  if (!(await lstat(app)).isDirectory()) throw new Error('Invalid application directory.');
  const releases = new Map();
  for (const entry of await readdir(app, { withFileTypes: true })) {
    const match = entry.isDirectory() && directoryName.exec(entry.name);
    if (!match) continue;
    const [, kind, id] = match;
    const pair = releases.get(id) ?? {};
    pair[kind] = entry.name;
    releases.set(id, pair);
  }
  if ([...releases.keys()].some(id => id > current)) {
    throw new Error('Found a release newer than ' + current + '. Confirm the current release before pruning.');
  }
  if (!releases.get(current)?.release || !releases.get(current)?.rollback || !await completed(app, current)) {
    throw new Error('Current release and rollback must be complete: ' + current);
  }
  const kept = [current];
  for (const id of [...releases.keys()].sort().reverse()) {
    if (id >= current || !releases.get(id).release || !releases.get(id).rollback) continue;
    if (await completed(app, id)) {
      kept.push(id);
      break;
    }
  }
  if (kept.length < 2) return { kept, removed: 0 };
  let removed = 0;
  for (const [id, pair] of releases) {
    if (kept.includes(id)) continue;
    for (const name of Object.values(pair)) {
      const path = join(app, name);
      if (!(await lstat(path)).isDirectory()) throw new Error('Release directory changed during cleanup: ' + name);
      await rm(path, { recursive: true, force: false });
      removed++;
    }
  }
  return { kept, removed };
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Usage: node deploy/prune-releases.mjs CURRENT_RELEASE');
  const { kept, removed } = await pruneReleaseDirectories('/srv/ai-site-builder', process.argv[2]);
  console.log('Kept release IDs: ' + kept.join(', ') + '; removed ' + removed + ' directories.');
}
