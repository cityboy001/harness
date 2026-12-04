import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { legacyBitmapBytes, projectFilePath, textProjectFile } from './project-files.mjs';

export const snapshotRoot = 'project-files';
const prefix = 'fs:';
const segment = '(?:[a-f0-9]{32}|[a-f0-9]{64})';
const referencePattern = new RegExp('^' + prefix + segment +
  '/(?:revisions/' + segment + '|drafts/' + segment + '/' + segment + ')$');
const key = value => /^[a-f0-9]{32}$/.test(value)
  ? value : createHash('sha256').update(value).digest('hex');

export const isFileSnapshot = reference => typeof reference === 'string' && reference.startsWith(prefix);

export function snapshotPath(root, reference) {
  if (!referencePattern.test(reference)) {
    throw new Error('Invalid project file snapshot reference.');
  }
  return join(root, snapshotRoot, reference.slice(prefix.length));
}

const textEncoding = path => textProjectFile.test(path) ? 'utf8' : undefined;

export function openProjectSnapshots(root) {
  const projectPath = project => join(root, snapshotRoot, key(project));

  function save(reference, files, migration) {
    const destination = snapshotPath(root, reference);
    const parent = dirname(destination);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (migration && statSync(destination, { throwIfNoEntry: false })?.isDirectory()) return reference;
    const staging = mkdtempSync(join(parent, '.staging-'));
    try {
      for (const [path, content] of Object.entries(files)) {
        if (!projectFilePath.test(path) || (typeof content !== 'string' && !Buffer.isBuffer(content))) {
          throw new Error('Invalid project file: ' + path);
        }
        const target = join(staging, path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, legacyBitmapBytes(path, content) ?? content, { flag: 'wx', mode: 0o600, flush: true });
      }
      renameSync(staging, destination);
      return reference;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  function list(reference) {
    const folder = snapshotPath(root, reference);
    function walk(prefix) {
      return readdirSync(join(folder, prefix), { withFileTypes: true }).flatMap(entry => {
        const name = prefix + entry.name;
        if (entry.isDirectory()) return walk(name + '/');
        return entry.isFile() && projectFilePath.test(name) ? [name] : [];
      });
    }
    return walk('').sort();
  }

  return {
    saveRevision(project, revision, files, migration = false) {
      return save(prefix + key(project) + '/revisions/' + key(revision), files, migration);
    },
    saveDraft(project, message, revision, files, migration = false) {
      return save(prefix + key(project) + '/drafts/' + key(message) + '/' + key(revision), files, migration);
    },
    list,
    read(reference, path) {
      if (!projectFilePath.test(path)) return null;
      try {
        return readFileSync(join(snapshotPath(root, reference), path), textEncoding(path));
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EISDIR' && error.code !== 'ENOTDIR') throw error;
        return null;
      }
    },
    async readAsync(reference, path) {
      if (!projectFilePath.test(path)) return null;
      try {
        return await readFile(join(snapshotPath(root, reference), path), textEncoding(path));
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EISDIR' && error.code !== 'ENOTDIR') throw error;
        return null;
      }
    },
    load(reference) {
      const folder = snapshotPath(root, reference);
      return Object.fromEntries(list(reference).map(path => [path, readFileSync(join(folder, path), textEncoding(path))]));
    },
    removeProject(project) {
      rmSync(projectPath(project), { recursive: true, force: true });
    },
  };
}
