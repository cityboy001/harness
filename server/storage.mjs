import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeProjectFiles, legacyBitmapBytes } from './project-files.mjs';
import { isFileSnapshot, openProjectSnapshots } from './project-snapshots.mjs';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
export const token = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('hex');
export const sessionLifetime = 7 * 24 * 3600;

export async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return salt + ':' + (await derive(password, salt, 64)).toString('hex');
}

export async function checkPassword(password, stored) {
  const dummy = '0'.repeat(32) + ':' + '0'.repeat(128);
  const reference = Buffer.from(stored ?? dummy);
  const computed = Buffer.from(await hashPassword(password, (stored ?? dummy).split(':')[0]));
  return timingSafeEqual(reference, computed) && Boolean(stored);
}

export function openStore(root, encryptionKey) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!encryptionKey) {
    const path = join(root, 'credential.key');
    try {
      writeFileSync(path, token(), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    encryptionKey = readFileSync(path, 'utf8');
  }
  const key = createHash('sha256').update(encryptionKey).digest();
  const db = new DatabaseSync(join(root, 'platform.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL, password TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
      updated INTEGER NOT NULL, active_revision TEXT
    );
    CREATE TABLE IF NOT EXISTS revisions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, files TEXT NOT NULL, UNIQUE(project_id, version)
    );
    CREATE TABLE IF NOT EXISTS revision_binary_files (
      revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
      path TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (revision_id, path)
    );
    CREATE TABLE IF NOT EXISTS project_agent_materials (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      path TEXT NOT NULL, content BLOB NOT NULL, fingerprint TEXT NOT NULL,
      PRIMARY KEY (project_id, path)
    );
    CREATE TABLE IF NOT EXISTS project_chats (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT, created INTEGER NOT NULL, through_rowid INTEGER, summary TEXT
    );
    CREATE INDEX IF NOT EXISTS project_chat_list ON project_chats(project_id, created);
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      prompt TEXT NOT NULL, model_id TEXT NOT NULL, model_name TEXT NOT NULL, state TEXT NOT NULL,
      response TEXT, created INTEGER NOT NULL, result_type TEXT, agent_progress TEXT, agent_events TEXT,
      agent_started_at INTEGER, agent_elapsed_ms INTEGER, context_usage TEXT
    );
    CREATE TABLE IF NOT EXISTS message_reasoning (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_run_context (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      context TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_tool_calls (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL, arguments TEXT NOT NULL, result TEXT, error TEXT,
      state TEXT NOT NULL, started_at INTEGER NOT NULL, elapsed_ms INTEGER, agent TEXT
    );
    CREATE INDEX IF NOT EXISTS agent_tool_call_list ON agent_tool_calls(message_id, started_at);
    CREATE TABLE IF NOT EXISTS agent_error_dismissals (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS generation_runs (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      base_revision TEXT, draft_id TEXT, draft_files TEXT
    );
    CREATE TABLE IF NOT EXISTS web_agent_history (
      message_id TEXT NOT NULL REFERENCES generation_runs(message_id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL, messages TEXT NOT NULL, PRIMARY KEY (message_id, sequence)
    );
    CREATE TABLE IF NOT EXISTS draft_binary_files (
      message_id TEXT NOT NULL REFERENCES generation_runs(message_id) ON DELETE CASCADE,
      draft_id TEXT NOT NULL, path TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (message_id, path)
    );
    CREATE TABLE IF NOT EXISTS web_agent_artifacts (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      path TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS web_agent_artifact_task ON web_agent_artifacts(message_id);
    CREATE TABLE IF NOT EXISTS research_projects (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS reports (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      html TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS ppt_projects (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ppt_decks (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      deck TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS word_projects (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS word_docs (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      doc TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS knowledge_projects (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS default_knowledge_projects (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL UNIQUE REFERENCES knowledge_projects(project_id) ON DELETE CASCADE
    );
    DROP TABLE IF EXISTS knowledge_files;
    CREATE TABLE IF NOT EXISTS knowledge_nodes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES knowledge_projects(project_id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
      inline_doc_id TEXT REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
      node_type TEXT NOT NULL CHECK(node_type IN ('folder', 'doc', 'file')),
      name TEXT NOT NULL,
      ext TEXT,
      mime TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      blob_path TEXT,
      content_json TEXT,
      content_md TEXT,
      state TEXT NOT NULL DEFAULT 'ready',
      batch TEXT,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      index_version INTEGER NOT NULL DEFAULT 1,
      error TEXT,
      checked INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_node_tree ON knowledge_nodes(project_id, parent_id, node_type, name);
    CREATE INDEX IF NOT EXISTS knowledge_node_state ON knowledge_nodes(project_id, state);
    CREATE TABLE IF NOT EXISTS knowledge_chunks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES knowledge_projects(project_id) ON DELETE CASCADE,
      node_id TEXT NOT NULL REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      heading TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      char_start INTEGER NOT NULL DEFAULT 0,
      char_end INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS knowledge_chunk_node ON knowledge_chunks(project_id, node_id, chunk_index);
    CREATE TABLE IF NOT EXISTS chat_attachments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      chat_id TEXT REFERENCES project_chats(id) ON DELETE CASCADE,
      message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
      name TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL,
      state TEXT NOT NULL, batch TEXT, text TEXT, error TEXT, thumbnail TEXT, checked INTEGER NOT NULL DEFAULT 0,
      original_bytes BLOB
    );
    CREATE INDEX IF NOT EXISTS chat_attachment_scope ON chat_attachments(project_id, chat_id, created);
    CREATE TABLE IF NOT EXISTS project_memory (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      through_rowid INTEGER NOT NULL, summary TEXT NOT NULL, updated INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_generation ON messages(project_id) WHERE state = 'running';
    CREATE INDEX IF NOT EXISTS message_history ON messages(project_id, created);
    CREATE INDEX IF NOT EXISTS project_owner ON projects(user_id, updated);
    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
      revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL, secret TEXT NOT NULL, expires INTEGER NOT NULL,
      initialized INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS share_expiry ON shares(expires);
    CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
      base_url TEXT NOT NULL, model TEXT NOT NULL, secret TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS quota (
      day TEXT NOT NULL, subject TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(day, subject)
    );
  `);
  if (!db.prepare('PRAGMA table_info(generation_runs)').all().some(({ name }) => name === 'checkpoint')) {
    db.exec('ALTER TABLE generation_runs ADD COLUMN checkpoint TEXT');
  }
  const messageColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(({ name }) => name));
  if (!messageColumns.has('result_type')) {
    db.exec('ALTER TABLE messages ADD COLUMN result_type TEXT');
  }
  if (!messageColumns.has('agent_progress')) db.exec('ALTER TABLE messages ADD COLUMN agent_progress TEXT');
  if (!messageColumns.has('agent_events')) db.exec('ALTER TABLE messages ADD COLUMN agent_events TEXT');
  if (!messageColumns.has('agent_started_at')) db.exec('ALTER TABLE messages ADD COLUMN agent_started_at INTEGER');
  if (!messageColumns.has('agent_elapsed_ms')) db.exec('ALTER TABLE messages ADD COLUMN agent_elapsed_ms INTEGER');
  if (!messageColumns.has('context_usage')) db.exec('ALTER TABLE messages ADD COLUMN context_usage TEXT');
  if (!messageColumns.has('chat_id')) db.exec('ALTER TABLE messages ADD COLUMN chat_id TEXT REFERENCES project_chats(id) ON DELETE CASCADE');
  if (!db.prepare('PRAGMA table_info(agent_tool_calls)').all().some(({ name }) => name === 'agent')) {
    db.exec('ALTER TABLE agent_tool_calls ADD COLUMN agent TEXT');
  }
  const knowledgeColumns = new Set(db.prepare('PRAGMA table_info(knowledge_nodes)').all().map(({ name }) => name));
  if (!knowledgeColumns.has('image_ocr')) db.exec('ALTER TABLE knowledge_nodes ADD COLUMN image_ocr INTEGER NOT NULL DEFAULT 0');
  if (!knowledgeColumns.has('inline_doc_id')) db.exec('ALTER TABLE knowledge_nodes ADD COLUMN inline_doc_id TEXT REFERENCES knowledge_nodes(id) ON DELETE CASCADE');
  db.exec('CREATE INDEX IF NOT EXISTS knowledge_inline_images ON knowledge_nodes(inline_doc_id)');
  const chatColumns = new Set(db.prepare('PRAGMA table_info(project_chats)').all().map(({ name }) => name));
  if (!chatColumns.has('document_id')) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE project_chats ADD COLUMN document_id TEXT REFERENCES knowledge_nodes(id) ON DELETE CASCADE;
      INSERT INTO project_chats (id, project_id, created, document_id)
        SELECT n.id, n.project_id, min(m.created), n.id FROM knowledge_nodes n
        JOIN messages m ON m.project_id = n.project_id
        JOIN agent_run_context c ON c.message_id = m.id AND json_extract(c.context, '$.documentId') = n.id
        WHERE n.node_type = 'doc' GROUP BY n.id;
      UPDATE messages SET chat_id = (
        SELECT json_extract(context, '$.documentId') FROM agent_run_context WHERE message_id = messages.id
      ) WHERE EXISTS (
        SELECT 1 FROM agent_run_context c JOIN project_chats d ON d.document_id = json_extract(c.context, '$.documentId')
        WHERE c.message_id = messages.id AND d.project_id = messages.project_id
      );
      COMMIT;`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS chat_message_history ON messages(project_id, chat_id, created)');
  const attachmentColumns = new Set(db.prepare('PRAGMA table_info(chat_attachments)').all().map(({ name }) => name));
  if (!attachmentColumns.has('message_id')) {
    db.exec('ALTER TABLE chat_attachments ADD COLUMN message_id TEXT REFERENCES messages(id) ON DELETE CASCADE');
  }
  if (!attachmentColumns.has('thumbnail')) {
    db.exec('ALTER TABLE chat_attachments ADD COLUMN thumbnail TEXT');
  }
  if (!attachmentColumns.has('image_mime')) db.exec('ALTER TABLE chat_attachments ADD COLUMN image_mime TEXT');
  if (!attachmentColumns.has('image_bytes')) db.exec('ALTER TABLE chat_attachments ADD COLUMN image_bytes BLOB');
  if (!attachmentColumns.has('original_bytes')) db.exec('ALTER TABLE chat_attachments ADD COLUMN original_bytes BLOB');
  const modelColumns = new Set(db.prepare('PRAGMA table_info(models)').all().map(({ name }) => name));
  if (!modelColumns.has('image_input')) db.exec("ALTER TABLE models ADD COLUMN image_input TEXT NOT NULL DEFAULT 'auto'");
  db.exec('CREATE INDEX IF NOT EXISTS chat_attachment_message ON chat_attachments(message_id)');
  db.exec("UPDATE knowledge_nodes SET state = 'failed', error = '上传被中断，请重新上传。' WHERE state = 'uploading'");
  db.exec("UPDATE knowledge_nodes SET state = 'failed', error = '向量索引被重启中断，请重新索引。' WHERE state = 'indexing'");
  db.exec("UPDATE chat_attachments SET state = 'failed', error = '上传被中断，请重新上传。' WHERE state = 'uploading'");
  db.prepare("UPDATE agent_tool_calls SET state = 'interrupted', error = '平台重启中断了工具调用', elapsed_ms = max(0, ? - started_at) WHERE state = 'running'").run(Date.now());
  db.prepare(`UPDATE messages SET state = 'failed', agent_progress = NULL,
    agent_elapsed_ms = coalesce(agent_elapsed_ms, max(0, ? - coalesce(agent_started_at, created))), response = CASE WHEN EXISTS (
    SELECT 1 FROM generation_runs WHERE message_id = messages.id AND
      (draft_files IS NOT NULL OR json_extract(checkpoint, '$.taskId') = messages.id)
  ) THEN ? ELSE ? END WHERE state = 'running'`).run(Date.now(), '平台重启中断了生成，可继续修改候选。', '平台重启中断了生成，请重试。');
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  const snapshots = openProjectSnapshots(root);
  const revisionFiles = (revision) => isFileSnapshot(revision.files) ? snapshots.load(revision.files)
    : decodeProjectFiles(revision.files, () => new Map(
      all('SELECT path, data FROM revision_binary_files WHERE revision_id = ?', revision.id)
        .map(({ path, data }) => [path, data])));
  const draftFiles = (messageId, draftId, reference) => isFileSnapshot(reference) ? snapshots.load(reference)
    : decodeProjectFiles(reference, () => new Map(
      all('SELECT path, data FROM draft_binary_files WHERE message_id = ? AND draft_id = ?', messageId, draftId)
        .map(({ path, data }) => [path, data])));

  function migrateProjectFiles() {
    for (const { id } of all("SELECT id FROM revisions WHERE files NOT LIKE 'fs:%'")) {
      store.transaction(() => {
        const row = get('SELECT id, project_id, files FROM revisions WHERE id = ?', id);
        if (!row || isFileSnapshot(row.files)) return;
        const reference = snapshots.saveRevision(row.project_id, id, revisionFiles(row), true);
        run('UPDATE revisions SET files = ? WHERE id = ?', reference, id);
        run('DELETE FROM revision_binary_files WHERE revision_id = ?', id);
      });
    }
    for (const { message_id: messageId } of all("SELECT message_id FROM generation_runs WHERE draft_id IS NOT NULL AND draft_files NOT LIKE 'fs:%'")) {
      store.transaction(() => {
        const row = get(`SELECT m.project_id, r.draft_id, r.draft_files FROM generation_runs r
          JOIN messages m ON m.id = r.message_id WHERE r.message_id = ?`, messageId);
        if (!row?.draft_files || isFileSnapshot(row.draft_files)) return;
        const reference = snapshots.saveDraft(row.project_id, messageId, row.draft_id,
          draftFiles(messageId, row.draft_id, row.draft_files), true);
        run('UPDATE generation_runs SET draft_files = ? WHERE message_id = ?', reference, messageId);
        run('DELETE FROM draft_binary_files WHERE message_id = ?', messageId);
      });
    }
  }

  const store = {
    db, get, all, run,
    insertRevision(id, project, version, files) {
      const reference = snapshots.saveRevision(project, id, files);
      run('INSERT INTO revisions VALUES (?, ?, ?, ?)', id, project, version, reference);
    },
    readRevisionFiles: revisionFiles,
    readAgentMaterials(projectId) {
      return all('SELECT path, content, fingerprint FROM project_agent_materials WHERE project_id = ? ORDER BY path', projectId)
        .map(({ path, content, fingerprint }) => ({
          path, content: typeof content === 'string' ? content : Buffer.from(content), fingerprint
        }));
    },
    readDraftFiles: draftFiles,
    saveDraftFiles(messageId, draftId, files) {
      return this.transaction(() => {
        const row = get(`SELECT m.project_id FROM generation_runs r
          JOIN messages m ON m.id = r.message_id WHERE r.message_id = ?`, messageId);
        if (!row) throw new Error('Draft project no longer exists.');
        const reference = snapshots.saveDraft(row.project_id, messageId, draftId, files);
        run('UPDATE generation_runs SET draft_id = ?, draft_files = ? WHERE message_id = ?', draftId, reference, messageId);
        run('DELETE FROM draft_binary_files WHERE message_id = ?', messageId);
        return reference;
      });
    },
    listProjectFiles(reference) {
      return isFileSnapshot(reference) ? snapshots.list(reference) : Object.keys(JSON.parse(reference));
    },
    readProjectFile(version, path) {
      if (isFileSnapshot(version.files)) return snapshots.read(version.files, path);
      const files = JSON.parse(version.files);
      if (!Object.hasOwn(files, path)) return null;
      const entry = files[path];
      if (typeof entry === 'string') return legacyBitmapBytes(path, entry) ?? entry;
      const revisionId = version.revision_id ?? version.id;
      const row = version.messageId
        ? get('SELECT data FROM draft_binary_files WHERE message_id = ? AND draft_id = ? AND path = ?', version.messageId, revisionId, path)
        : get('SELECT data FROM revision_binary_files WHERE revision_id = ? AND path = ?', revisionId, path);
      return row && row.data.byteLength === entry?.bytes ? Buffer.from(row.data) : null;
    },
    async readPreviewFile(version, path) {
      return isFileSnapshot(version.files) ? snapshots.readAsync(version.files, path) : this.readProjectFile(version, path);
    },
    readProjectBinary(serialized, path, revisionId, messageId) {
      const file = this.readProjectFile({ id: revisionId, files: serialized, messageId }, path);
      return Buffer.isBuffer(file) ? file : null;
    },
    removeProjectFiles: snapshots.removeProject,
    transaction(action) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = action();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    createSession(userId) {
      const value = token();
      run('DELETE FROM sessions WHERE expires <= ?', Date.now());
      run('INSERT INTO sessions VALUES (?, ?, ?)', digest(value), userId, Date.now() + sessionLifetime * 1000);
      return value;
    },
    session(value) {
      if (!value) return undefined;
      return get('SELECT users.id, users.name FROM sessions JOIN users ON users.id = sessions.user_id WHERE token_hash = ? AND expires > ?', digest(value), Date.now());
    },
    endSession(value) {
      if (value) run('DELETE FROM sessions WHERE token_hash = ?', digest(value));
    },
    encrypt(secret, id, owner) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(owner + ':' + id));
      const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    decrypt(model) {
      const data = Buffer.from(model.secret, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(model.user_id + ':' + model.id));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    }
  };
  try {
    migrateProjectFiles();
    return store;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function cookieValue(header = '', name = 'builder_session') {
  const match = header.match(new RegExp('(?:^|;\\s*)' + name + '=([a-zA-Z0-9_-]{43})(?=;|$)'));
  return match?.[1];
}
