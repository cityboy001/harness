import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { snapshotPath } from '../server/project-snapshots.mjs';

async function snapshot(source, destination) {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, destination);
  } finally {
    db.close();
  }
}

export async function captureBackup(state, target) {
  const platform = join(target, 'platform.sqlite');
  await snapshot(join(state, 'platform.sqlite'), platform);
  const catalog = new DatabaseSync(platform, { readOnly: true });
  let projects, sources;
  try {
    projects = catalog.prepare(`SELECT active_revision FROM projects WHERE active_revision IS NOT NULL
      UNION ALL SELECT id AS active_revision FROM shares WHERE initialized = 1 AND expires > ?`).all(Date.now());
    sources = catalog.prepare(`SELECT files AS reference FROM revisions WHERE files LIKE 'fs:%'
      UNION SELECT draft_files FROM generation_runs WHERE draft_files LIKE 'fs:%'`).all();
  } finally {
    catalog.close();
  }
  for (const { active_revision: revision } of projects) {
    if (!/^[0-9a-f]{32}$/.test(revision)) throw new Error('Invalid project database ID');
    const subfolder = join('previews', revision);
    await mkdir(join(target, subfolder), { recursive: true });
    await snapshot(join(state, subfolder, 'data.sqlite'), join(target, subfolder, 'data.sqlite'));
  }
  for (const { reference } of sources) {
    const destination = snapshotPath(target, reference);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await cp(snapshotPath(state, reference), destination, { recursive: true, errorOnExist: true, force: false });
  }
  await copyFile(join(state, 'credential.key'), join(target, 'credential.key')).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

const snapshotName = /^snapshot-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/;
const retainedSnapshots = 2;

export async function pruneBackups(directory) {
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && snapshotName.test(entry.name))
    .map(entry => entry.name)
    .sort().reverse();
  const kept = names.slice(0, retainedSnapshots);
  for (const name of kept) {
    const platform = await lstat(join(directory, name, 'platform.sqlite'));
    if (!platform.isFile() || platform.size === 0) throw new Error('Incomplete backup: ' + name);
  }
  for (const name of names.slice(retainedSnapshots)) {
    await rm(join(directory, name), { recursive: true, force: true });
  }
  return { kept, removed: names.length - kept.length };
}

async function runBackup(state, directory) {
  for (let attempt = 1; ; attempt++) {
    const target = await mkdtemp(join(directory, '.staging-'));
    try {
      await captureBackup(state, target);
      const timestamp = new Date().toISOString().replaceAll(':', '-');
      await rename(target, join(directory, 'snapshot-' + timestamp));
      break;
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      if (attempt === 3) throw error;
      await delay(attempt * 1000);
    }
  }
  console.log('Consistent SQLite and project file snapshots written.');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const pruneOnly = args.length === 1 && args[0] === '--prune-only';
  if (args.length && !pruneOnly) throw new Error('Usage: node deploy/backup.mjs [--prune-only]');
  const state = '/var/lib/ai-site-builder';
  const directory = '/var/backups/ai-site-builder';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!pruneOnly) await runBackup(state, directory);
  const { kept, removed } = await pruneBackups(directory);
  console.log('Kept ' + kept.length + ' snapshot(s); removed ' + removed + '.');
  for (const name of kept) console.log(name);
}
