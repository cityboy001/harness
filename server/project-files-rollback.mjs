import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { encodeProjectFiles } from './project-files.mjs';
import { openProjectSnapshots } from './project-snapshots.mjs';

export function restoreProjectFilesToSqlite(root) {
  const db = new DatabaseSync(join(root, 'platform.sqlite'));
  const snapshots = openProjectSnapshots(root);
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
    const revisionUpdate = db.prepare('UPDATE revisions SET files = ? WHERE id = ?');
    const revisionBinary = db.prepare('INSERT INTO revision_binary_files VALUES (?, ?, ?)');
    for (const { id, files } of db.prepare("SELECT id, files FROM revisions WHERE files LIKE 'fs:%'").all()) {
      const { manifest, binaries } = encodeProjectFiles(snapshots.load(files));
      revisionUpdate.run(manifest, id);
      for (const [path, data] of binaries) revisionBinary.run(id, path, data);
    }
    const draftUpdate = db.prepare('UPDATE generation_runs SET draft_files = ? WHERE message_id = ?');
    const draftBinary = db.prepare('INSERT INTO draft_binary_files VALUES (?, ?, ?, ?)');
    for (const row of db.prepare("SELECT message_id, draft_id, draft_files FROM generation_runs WHERE draft_files LIKE 'fs:%'").all()) {
      const { manifest, binaries } = encodeProjectFiles(snapshots.load(row.draft_files));
      draftUpdate.run(manifest, row.message_id);
      for (const [path, data] of binaries) draftBinary.run(row.message_id, row.draft_id, path, data);
    }
    db.exec('COMMIT');
  } finally {
    // Closing an uncommitted connection rolls the transaction back.
    db.close();
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Usage: node server/project-files-rollback.mjs DATA_DIRECTORY');
  restoreProjectFilesToSqlite(process.argv[2]);
}
