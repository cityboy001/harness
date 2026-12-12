import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { extname, join } from "node:path";
import Fastify, { LogController } from "fastify";
import { registerAgentTraceRoutes } from "./agent-trace-routes.mjs";
import { registerAttachmentRoutes } from "./attachments.mjs";
import { makeBrowserSession, makeBrowserTester, makeWebWorkspace } from "./browser-tester.mjs";
import { decodeText, makeDocumentParser, textExtensions } from "./document-parser.mjs";
import { registerGeneratedFileRoutes } from "./generated-file-routes.mjs";
import { registerGenerationRoutes } from "./generation-routes.mjs";
import { makeKnowledgeImageLoader } from "./knowledge-image.mjs";
import { registerKnowledgeRoutes } from "./knowledge-routes.mjs";
import { makeEmbeddingClient, makeRerankClient, openKnowledgeVectorStore } from "./knowledge-vector.mjs";
import { makeKnowledgeParser } from "./knowledge.mjs";
import { registerModelRoutes } from "./model-routes.mjs";
import { chatCompletion, PublicError, retryModelCompletion } from "./models.mjs";
import { closePptBrowser } from "./ppt-browser.mjs";
import { makeNativePreview } from "./native-preview.mjs";
import { inspectPreviewData } from "./preview-data.mjs";
import { describeProjectFiles, isAgentMaterialPath, isPrivateProjectPath, isUploadedImage, isUploadedProjectPath, projectFileMime, projectFilePath } from "./project-files.mjs";
import { previewInput } from "./preview-requests.mjs";
import { makePreviewAccess, sendPreviewSiteFile } from "./preview-site.mjs";
import { makePreviews } from "./preview.mjs";
import { readTextField } from "./request-fields.mjs";
import { checkPassword, cookieValue, hashPassword, openStore, sessionLifetime, token } from "./storage.mjs";
import { makeWorkspaceEvents } from "./workspace-events.mjs";
import { registerWorkspaceRoutes } from "./workspace-routes.mjs";

const id = () => randomUUID().replaceAll("-", "");
const dayKey = () =>
  new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const sessionKey = (request) => cookieValue(request.headers.cookie);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const assetTypes = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
};
const selectProjects = `SELECT projects.*, default_knowledge_projects.project_id IS NOT NULL AS default_knowledge, CASE
  WHEN research_projects.project_id IS NOT NULL THEN 'research'
  WHEN ppt_projects.project_id IS NOT NULL THEN 'ppt'
  WHEN word_projects.project_id IS NOT NULL THEN 'word'
  WHEN knowledge_projects.project_id IS NOT NULL THEN 'knowledge'
  ELSE 'website'
END AS kind
  FROM projects
  LEFT JOIN research_projects ON research_projects.project_id = projects.id
  LEFT JOIN ppt_projects ON ppt_projects.project_id = projects.id
  LEFT JOIN word_projects ON word_projects.project_id = projects.id
  LEFT JOIN knowledge_projects ON knowledge_projects.project_id = projects.id
  LEFT JOIN default_knowledge_projects ON default_knowledge_projects.project_id = projects.id`;

function previewRequest(value) {
  if (typeof value?.revision !== "string")
    throw new PublicError(400, "预览版本无效。");
  return { revision: value.revision, input: previewInput(value) };
}

export async function createApp(config) {
  const app = Fastify({
    logger: config.logger ?? false,
    bodyLimit: 80000,
    trustProxy: ["127.0.0.1", "::1"],
    logController: new LogController({ disableRequestLogging: true }),
  });
  const store = openStore(config.data, config.encryptionKey);
  const nativePreview = config.previewOrigin && makeNativePreview(config.previewOrigin, config.origin, accessToken =>
    sharePreviewSession(accessToken, publicShare(accessToken), true));
  if (nativePreview) {
    app.decorate("nativePreview", nativePreview.server);
    app.addHook("onClose", () => nativePreview.server.close());
  }
  const workspaceEvents = makeWorkspaceEvents(app.log);
  const preview = makePreviews(join(config.data, "previews"), {
    launcher: config.launcher,
    readBackend: (revision, path) => store.readPreviewFile(revision, path),
    max: config.maxPreviews ?? 2,
    idleMs: config.idleMs ?? 900000,
    log: app.log,
    onStatusChange(key) {
      if (!key.startsWith("draft:")) workspaceEvents.notify(key);
      else {
        const message = store.get(
          "SELECT project_id FROM messages WHERE id = ?",
          key.slice(6),
        );
        if (message) workspaceEvents.notify(message.project_id);
      }
    },
  });
  const sharedPreview = makePreviews(join(config.data, "previews"), {
    launcher: config.launcher,
    readBackend: (revision, path) => store.readPreviewFile(revision, path),
    max: config.maxSharedPreviews ?? 2,
    idleMs: config.idleMs ?? 900000,
    log: app.log,
  });
  const shareDay = 86400000;
  const shareWindow = config.shareWindow ?? shareDay;
  function shareDuration(days) {
    if (!Number.isInteger(days) || days < 1 || days > 7) {
      throw new PublicError(400, "分享有效期请选择 1 至 7 天。");
    }
    return days * shareDay;
  }
  const tasks = new Map();
  const agentQuestions = new Map();
  let closing = false;
  const draftPreviews = new Map();
  const previewAccess = makePreviewAccess();
  const completion = config.completion ?? chatCompletion;
  const completeText = (model) => async (messages, maxTokens, options) => {
    const res = await retryModelCompletion(
      completion,
      model,
      messages,
      maxTokens,
      options,
    );
    return typeof res === "string" ? res : (res?.message?.content ?? "");
  };
  const knowledgeBlobRoot = join(config.data, "knowledge-blobs");
  const loadKnowledgeImage = makeKnowledgeImageLoader(store, knowledgeBlobRoot);
  const knowledgeVectorStore = openKnowledgeVectorStore(config.data, {
    model: config.embeddingModel,
  });
  const knowledgeEmbedder = makeEmbeddingClient({
    baseUrl: config.embeddingBaseUrl,
    apiKey: config.embeddingApiKey,
    model: config.embeddingModel,
    embedder: config.embedder,
  });
  const knowledgeReranker = makeRerankClient({
    baseUrl: config.embeddingBaseUrl,
    apiKey: config.embeddingApiKey,
    model: config.rerankModel,
    request: config.rerankFetch,
  });
  const testBrowser =
    config.testBrowser ?? makeBrowserTester(config.browserLauncher);
  const openPlaywright =
    config.openPlaywright ?? makeBrowserSession(config.browserLauncher);
  const openWebWorkspace =
    config.openWebWorkspace ?? makeWebWorkspace(config.browserLauncher);
  const prefix = config.basePath ?? "";
  const apiRoot = prefix + "/api";
  async function removeWebTasks(rows) {
    if (!openWebWorkspace?.remove) return;
    await Promise.all(
      rows.map(({ message_id }) =>
        openWebWorkspace
          .remove(message_id)
          .catch((error) =>
            app.log.warn(
              { task: message_id, name: error.name },
              "Could not remove Web Agent volume",
            ),
          ),
      ),
    );
  }
  const attempts = new Map();
  const throttle = setInterval(() => {
    for (const [key, entry] of attempts)
      if (entry.until <= Date.now()) attempts.delete(key);
  }, 60000);
  throttle.unref();

  function limit(key, max, duration) {
    const now = Date.now();
    const entry = attempts.get(key);
    if (!entry || now >= entry.until) {
      attempts.set(key, { until: now + duration, uses: 1 });
      return;
    }
    if (entry.uses >= max)
      throw new PublicError(429, "请求过于频繁，请稍后再试。");
    entry.uses++;
  }
  function quota(subject, max) {
    const day = dayKey();
    if (max > 0) {
      const count =
        store.get(
          "SELECT count FROM quota WHERE day = ? AND subject = ?",
          day,
          subject,
        )?.count ?? 0;
      if (count >= max)
        throw new PublicError(
          429,
          "已达到今天的调用额度，可切换其他模型或明天再试。",
        );
    }
    store.run(
      "INSERT INTO quota VALUES (?, ?, 1) ON CONFLICT(day, subject) DO UPDATE SET count = count + 1",
      day,
      subject,
    );
  }
  function user(request) {
    const account = store.session(sessionKey(request));
    if (!account) throw new PublicError(401, "请先登录。");
    return account;
  }
  function project(projectId, owner) {
    const found = store.get(
      selectProjects + " WHERE projects.id = ? AND projects.user_id = ?",
      projectId,
      owner,
    );
    if (!found) throw new PublicError(404, "项目不存在。");
    return found;
  }
  const ownedProject = (request) =>
    project(request.params.id, user(request).id);
  function projectChat(projectId, value) {
    if (value == null) return null;
    const chat = readTextField(value, "对话", 64);
    if (
      !store.get(
        "SELECT id FROM project_chats WHERE id = ? AND project_id = ?",
        chat,
        projectId,
      ) &&
      !documentExists(projectId, chat)
    ) {
      throw new PublicError(404, "找不到这条对话。");
    }
    return chat;
  }
  function documentExists(projectId, documentId) {
    return store.get(
      "SELECT id, ext FROM knowledge_nodes WHERE id = ? AND project_id = ? AND (node_type = 'doc' OR (node_type = 'file' AND ext IN ('.html', '.htm')))",
      documentId,
      projectId,
    );
  }
  function ensureDefaultKnowledge(owner) {
    store.transaction(() => {
      if (
        store.get(
          "SELECT project_id FROM default_knowledge_projects WHERE user_id = ?",
          owner,
        )
      )
        return;
      const projectId = id();
      store.run(
        "INSERT INTO projects VALUES (?, ?, ?, ?, NULL)",
        projectId,
        owner,
        "默认知识库",
        Date.now(),
      );
      store.run("INSERT INTO knowledge_projects VALUES (?)", projectId);
      store.run(
        "INSERT INTO default_knowledge_projects VALUES (?, ?)",
        owner,
        projectId,
      );
    });
  }
  function revision(item) {
    if (!item.active_revision)
      throw new PublicError(409, "请先生成一个网站版本。");
    return store.get(
      "SELECT id, version, files FROM revisions WHERE project_id = ? AND id = ?",
      item.id,
      item.active_revision,
    );
  }
  function runningRevision(item, draft = activeDraft(item)) {
    const current = draft ?? revision(item);
    preview.touch(draft?.key ?? item.id, current.id);
    return current;
  }
  function previewFrameMetadata(version, root) {
    const pages = store.listProjectFiles(version.files).filter(path =>
      projectFilePath.test(path) && path.endsWith('.html') && !isPrivateProjectPath(path));
    return { revision: version.id, root, pages };
  }
  function encodedFilename(path) {
    return encodeURIComponent(path.split('/').at(-1)).replace(/['()*]/g, character =>
      '%' + character.charCodeAt(0).toString(16).toUpperCase());
  }
  function sendProjectBinary(reply, path, version, messageId) {
    const bytes = typeof path === 'string' && projectFilePath.test(path)
      ? store.readProjectBinary(version.files, path, version.id, messageId) : null;
    if (!bytes) throw new PublicError(404, '找不到该版本的文件。');
    const mime = projectFileMime(path);
    // 图片要能在源码面板里直接显示，下载链接仍用 a[download] 保存。
    const disposition = mime.startsWith('image/') ? 'inline' : 'attachment';
    return reply.header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `${disposition}; filename*=UTF-8''${encodedFilename(path)}`)
      .type(mime).send(bytes);
  }
  const shareProject = (row) => ({
    id: "share:" + row.id,
    user_id: row.id,
    active_revision: row.id,
  });
  const retireShare = (row) =>
    sharedPreview.delete(shareProject(row).id, () => [{ id: row.id }]);
  function publicShare(accessToken) {
    const row =
      typeof accessToken === "string" && /^[a-zA-Z0-9_-]{43}$/.test(accessToken)
        ? store.get(
            `SELECT shares.*, projects.name, revisions.version, revisions.files FROM shares
          JOIN projects ON projects.id = shares.project_id JOIN revisions ON revisions.id = shares.revision_id
          WHERE token_hash = ? AND expires > ?`,
            digest(accessToken),
            Date.now(),
          )
        : undefined;
    if (!row) throw new PublicError(404, "分享链接不存在、已过期或已撤销。");
    return row;
  }
  function shareDetails(item, row) {
    if (!row || row.expires <= Date.now()) return null;
    const value = store.decrypt({ ...row, user_id: item.user_id });
    const url = new URL(prefix + "/", config.origin);
    url.searchParams.set("share", value);
    return {
      url: nativePreview ? nativePreview.shareUrl(value) : url.href,
      expires: row.expires,
      version: row.version,
      current: row.revision_id === item.active_revision,
    };
  }
  const expiryTimer = setInterval(() => {
    const expired = store.transaction(() => {
      const now = Date.now();
      const rows = store.all("SELECT id FROM shares WHERE expires <= ?", now);
      store.run("DELETE FROM shares WHERE expires <= ?", now);
      return rows;
    });
    for (const row of expired) {
      void retireShare(row).catch((error) =>
        app.log.warn({ code: error.code }, "Share cleanup failed"),
      );
    }
  }, 60000);
  expiryTimer.unref();
  const projectView = (item) => ({
    id: item.id,
    name: item.name,
    kind: item.kind,
    updated: item.updated,
    revision: item.active_revision,
    preview: preview.status(item.id),
    ...(item.default_knowledge ? { defaultKnowledge: true } : {}),
    draftRevision: activeDraft(item)?.id ?? null,
    hasSavedDraft: Boolean(savedDraft(item)),
  });
  function activeDraft(item) {
    const draft = draftPreviews.get(item.id);
    return draft &&
      draft.baseRevision === item.active_revision &&
      preview.status(draft.key) === "running"
      ? draft
      : undefined;
  }
  function savedDraft(item) {
    return store.get(
      `SELECT generation_runs.message_id, draft_id AS id FROM generation_runs
      JOIN messages ON messages.id = generation_runs.message_id
      WHERE messages.project_id = ? AND generation_runs.base_revision IS ? AND draft_id IS NOT NULL
      ORDER BY messages.created DESC, messages.rowid DESC LIMIT 1`,
      item.id,
      item.active_revision,
    );
  }
  async function openProjectPreview(item, useDraft, signal) {
    signal?.throwIfAborted();
    if (useDraft || !item.active_revision) {
      const saved = savedDraft(item);
      if (!saved) throw new PublicError(409, "没有可查看的候选预览。");
      const { files } = store.get(
        "SELECT draft_files AS files FROM generation_runs WHERE message_id = ?",
        saved.message_id,
      );
      if (item.active_revision) await preview.stop(item.id);
      signal?.throwIfAborted();
      await startDraft(item, { ...saved, files }, signal, {
        replaceOther: true,
      });
    } else {
      const draft = activeDraft(item);
      if (draft) {
        await preview.delete(draft.key, () => [{ id: draft.id }]);
        if (draftPreviews.get(item.id) === draft) draftPreviews.delete(item.id);
      }
      await preview.start(
        item,
        () => {
          signal?.throwIfAborted();
          const current = project(item.id, item.user_id);
          return { current, revision: revision(current) };
        },
        signal,
        { replaceOther: true },
      );
    }
    return projectView(project(item.id, item.user_id));
  }

  async function closeProjectPreview(item) {
    const draft = activeDraft(item);
    if (draft) await preview.delete(draft.key, () => [{ id: draft.id }]);
    else await preview.stop(item.id);
    if (draft && draftPreviews.get(item.id) === draft)
      draftPreviews.delete(item.id);
    return projectView(project(item.id, item.user_id));
  }

  async function startDraft(item, saved, signal, options) {
    const key = "draft:" + saved.message_id;
    const draft = {
      id: saved.id,
      key,
      files: saved.files,
      messageId: saved.message_id,
      baseRevision: item.active_revision,
    };
    const current = { ...item, id: key, active_revision: draft.id };
    const previous = draftPreviews.get(item.id);
    if (
      previous &&
      (previous.key !== key ||
        previous.id !== draft.id ||
        preview.status(previous.key) === "stopped")
    ) {
      await preview.delete(previous.key, () => [{ id: previous.id }]);
      if (draftPreviews.get(item.id) === previous)
        draftPreviews.delete(item.id);
    }
    await preview.start(
      current,
      () => ({
        current,
        revision: draft,
        initialize() {
          signal?.throwIfAborted();
          if (
            project(item.id, item.user_id).active_revision !==
            item.active_revision
          ) {
            throw new PublicError(409, "项目版本已更新，请刷新。");
          }
          draftPreviews.set(item.id, draft);
        },
      }),
      signal,
      options,
    );
    return draft;
  }
  const cookie = (value, age) =>
    "builder_session=" +
    (value ?? "") +
    "; Path=" +
    (prefix || "") +
    "/; HttpOnly; SameSite=Lax; Max-Age=" +
    age +
    (config.origin.startsWith("https:") ? "; Secure" : "");
  const route = (method, path, handler) =>
    app.route({ method, url: apiRoot + path, handler });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header(
      "Content-Security-Policy",
      "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    );
    if (request.url.startsWith(apiRoot + "/")) {
      reply.header("Cache-Control", "no-store");
      if (
        !["GET", "HEAD"].includes(request.method) &&
        request.headers.origin !== config.origin
      )
        throw new PublicError(403, "请求来源无效。");
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof PublicError)
      return reply.code(error.statusCode).send({ error: error.message });
    if (error.statusCode === 413)
      return reply.code(413).send({ error: "文件或请求内容超过大小限制。" });
    if (error.statusCode && error.statusCode < 500)
      return reply.code(error.statusCode).send({ error: "请求格式无效。" });
    app.log.error(
      { name: error.name, code: error.code },
      "Unhandled request error",
    );
    return reply.code(500).send({ error: "服务暂时不可用，请稍后重试。" });
  });
  const { platform, modelConfig } = registerModelRoutes({
    route, config, store, completion, limit, user, id,
  });
  const { saveKnowledgeFile } = registerKnowledgeRoutes(app, {
    root: apiRoot,
    store,
    ownedProject,
    newId: id,
    limit,
    parser: makeKnowledgeParser(config.mineruKey, config.mineruFetch),
    embedder: knowledgeEmbedder,
    reranker: knowledgeReranker,
    vectorStore: knowledgeVectorStore,
    blobRoot: knowledgeBlobRoot,
    loadImage: loadKnowledgeImage,
    modelConfig,
    completeText,
  });
  const attachmentParser = makeDocumentParser(
    config.mineruKey,
    config.mineruFetch,
  );
  registerAttachmentRoutes(app, {
    root: apiRoot,
    store,
    ownedProject,
    projectChat,
    documentExists,
    newId: id,
    limit,
    parser: attachmentParser,
  });
  route("GET", "/session", async (request) => ({
    user: store.session(sessionKey(request)) ?? null,
    platform,
  }));
  route("POST", "/register", async (request, reply) => {
    limit("register:" + request.ip, 8, 3600000);
    const name = readTextField(request.body?.name, "用户名", 24, 2);
    if (!/^[\p{L}\p{N}_-]+$/u.test(name))
      throw new PublicError(400, "用户名只能包含文字、数字、下划线和连字符。");
    const password = request.body?.password;
    if (
      typeof password !== "string" ||
      password.length < 6 ||
      password.length > 128
    )
      throw new PublicError(400, "密码长度应为 6–128 个字符。");
    const hashed = await hashPassword(password);
    if (store.get("SELECT id FROM users WHERE name = ?", name))
      throw new PublicError(409, "这个用户名已被使用。");
    const account = { id: id(), name };
    store.run("INSERT INTO users VALUES (?, ?, ?)", account.id, name, hashed);
    ensureDefaultKnowledge(account.id);
    store.endSession(sessionKey(request));
    return reply
      .code(201)
      .header(
        "Set-Cookie",
        cookie(store.createSession(account.id), sessionLifetime),
      )
      .send({ user: account });
  });
  route("POST", "/login", async (request, reply) => {
    limit("login:" + request.ip, 15, 900000);
    const name = readTextField(request.body?.name, "用户名", 24, 2);
    const password = request.body?.password;
    if (
      typeof password !== "string" ||
      !password.length ||
      password.length > 128
    )
      throw new PublicError(400, "请输入有效密码。");
    const account = store.get("SELECT * FROM users WHERE name = ?", name);
    if (!(await checkPassword(password, account?.password)))
      throw new PublicError(401, "用户名或密码不正确。");
    ensureDefaultKnowledge(account.id);
    store.endSession(sessionKey(request));
    return reply
      .header(
        "Set-Cookie",
        cookie(store.createSession(account.id), sessionLifetime),
      )
      .send({ user: { id: account.id, name: account.name } });
  });
  route("POST", "/logout", async (request, reply) => {
    store.endSession(sessionKey(request));
    return reply.header("Set-Cookie", cookie(null, 0)).send({ ok: true });
  });
  route("GET", "/projects", async (request) => {
    const owner = user(request).id;
    ensureDefaultKnowledge(owner);
    return store
      .all(
        selectProjects +
          " WHERE projects.user_id = ? ORDER BY projects.updated DESC",
        owner,
      )
      .map(projectView);
  });
  route("POST", "/projects", async (request, reply) => {
    const owner = user(request).id;
    const name = readTextField(request.body?.name, "项目名称", 60);
    const kind = request.body?.kind ?? "website";
    if (!["website", "research", "ppt", "word", "knowledge"].includes(kind))
      throw new PublicError(400, "项目类型无效。");
    if (
      store.get(
        "SELECT count(*) AS count FROM projects WHERE user_id = ? AND id NOT IN (SELECT project_id FROM default_knowledge_projects)",
        owner,
      ).count >= 30
    )
      throw new PublicError(409, "项目数量已达上限。");
    const item = {
      id: id(),
      name,
      kind,
      user_id: owner,
      updated: Date.now(),
      active_revision: null,
    };
    store.transaction(() => {
      store.run(
        "INSERT INTO projects VALUES (?, ?, ?, ?, NULL)",
        item.id,
        owner,
        name,
        item.updated,
      );
      if (kind === "research")
        store.run("INSERT INTO research_projects VALUES (?)", item.id);
      if (kind === "ppt")
        store.run("INSERT INTO ppt_projects VALUES (?)", item.id);
      if (kind === "word")
        store.run("INSERT INTO word_projects VALUES (?)", item.id);
      if (kind === "knowledge")
        store.run("INSERT INTO knowledge_projects VALUES (?)", item.id);
    });
    return reply.code(201).send(projectView(item));
  });
  registerWorkspaceRoutes(app, {
    apiRoot, route, store, ownedProject, project, projectChat, documentExists,
    sessionKey, id, projectView, workspaceEvents, agentQuestions,
    researchSearchAvailable: Boolean(config.searchWeb ?? config.deepseekKey),
    tasks, draftPreviews, preview, removeWebTasks,
  });
  registerAgentTraceRoutes(app, {
    apiRoot, route, store, user, ownedProject, sessionKey, workspaceEvents,
  });
  route("PATCH", "/projects/:id", async (request) => {
    const item = ownedProject(request);
    store.run(
      "UPDATE projects SET name = ?, updated = ? WHERE id = ?",
      readTextField(request.body?.name, "项目名称", 60),
      Date.now(),
      item.id,
    );
    workspaceEvents.notify(item.id);
    return projectView(ownedProject(request));
  });
  route("DELETE", "/projects/:id", async (request) => {
    const item = ownedProject(request);
    if (item.default_knowledge)
      throw new PublicError(409, "默认知识库不能删除。");
    const running = store.get(
      "SELECT id FROM messages WHERE project_id = ? AND state = 'running'",
      item.id,
    );
    const job = running && tasks.get(running.id);
    job?.controller.abort();
    await job?.task;
    const draft = draftPreviews.get(item.id);
    if (draft) {
      draftPreviews.delete(item.id);
      await preview.delete(draft.key, () => [{ id: draft.id }]);
    }
    let shared;
    let webTasks;
    await preview.delete(item.id, () => {
      ownedProject(request);
      const revisions = store.all(
        `SELECT id FROM revisions WHERE project_id = ?
        UNION SELECT draft_id AS id FROM generation_runs
        JOIN messages ON messages.id = generation_runs.message_id
        WHERE messages.project_id = ? AND draft_id IS NOT NULL`,
        item.id,
        item.id,
      );
      shared = store.get("SELECT id FROM shares WHERE project_id = ?", item.id);
      webTasks = store.all(
        `SELECT r.message_id FROM generation_runs r JOIN messages m ON m.id = r.message_id
        WHERE m.project_id = ? AND json_extract(r.checkpoint, '$.taskId') = m.id`,
        item.id,
      );
      store.run("DELETE FROM projects WHERE id = ?", item.id);
      workspaceEvents.notify(item.id);
      return revisions;
    });
    await removeWebTasks(webTasks);
    if (shared) await retireShare(shared);
    store.removeProjectFiles(item.id);
    if (item.kind === "knowledge") {
      await Promise.all([
        knowledgeVectorStore.deleteProjectVectors(item.id),
        rm(join(knowledgeBlobRoot, item.id), { recursive: true, force: true }),
      ]);
    }
    return { ok: true };
  });
  route("GET", "/projects/:id/source", async (request) => {
    const item = ownedProject(request);
    const rev = item.active_revision ? revision(item) : null;
    const materials = store.all(`SELECT path, fingerprint, length(CAST(content AS BLOB)) AS bytes,
      typeof(content) = 'text' AS text FROM project_agent_materials WHERE project_id = ? ORDER BY path`, item.id);
    return {
      revision: rev?.id ?? null,
      version: rev?.version ?? null,
      ...describeProjectFiles(rev ? store.readRevisionFiles(rev) : {}, { includeBackend: true }),
      materials: materials.map(file => isUploadedProjectPath(file.path) ? {
        ...file, upload: true, image: isUploadedImage(file.path),
        text: Number(Boolean(file.text) || textExtensions.has(extname(file.path).toLowerCase())),
      } : file),
    };
  });
  route("GET", "/projects/:id/source/material", async (request, reply) => {
    const item = ownedProject(request);
    const path = request.query?.path;
    const row = typeof path === 'string' && isAgentMaterialPath(path) && projectFilePath.test(path)
      ? store.get('SELECT content FROM project_agent_materials WHERE project_id = ? AND path = ?', item.id, path) : null;
    if (!row) throw new PublicError(404, '找不到该项目资料。');
    reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
    if (request.query?.view === '1') {
      const text = typeof row.content === 'string' ? row.content
        : isUploadedProjectPath(path) && textExtensions.has(extname(path).toLowerCase()) ? decodeText(row.content) : null;
      if (text === null || !isUploadedProjectPath(path)) return { text };
      const page = Number(request.query.page ?? 1);
      const size = 24000;
      if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new PublicError(400, '预览页码无效。');
      return { text: text.slice((page - 1) * size, page * size), hasNext: text.length > page * size };
    }
    if (request.query?.image === '1' && isUploadedProjectPath(path) && isUploadedImage(path)) {
      return reply.type(projectFileMime(path)).send(Buffer.from(row.content));
    }
    return reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodedFilename(path))
      .type('application/octet-stream').send(Buffer.from(row.content));
  });
  route("GET", "/projects/:id/data", async (request) => {
    const item = ownedProject(request);
    if (item.kind !== "website")
      throw new PublicError(404, "该项目没有网站数据表。");
    const { collection, offset, revision: expectedRevision } = request.query;
    if (
      Object.keys(request.query).some(
        (key) => !["collection", "offset", "revision"].includes(key),
      ) ||
      (offset !== undefined &&
        (!collection ||
          typeof offset !== "string" ||
          !/^\d{1,4}$/.test(offset)))
    ) {
      throw new PublicError(400, "数据表查询参数无效。");
    }
    if (!item.active_revision)
      throw new PublicError(409, "请先生成一个网站版本。");
    if (
      expectedRevision !== undefined &&
      expectedRevision !== item.active_revision
    ) {
      throw new PublicError(409, "网站版本已更新，请刷新后重新查看数据表。");
    }
    const input =
      collection === undefined
        ? { limit: 1000 }
        : { collection, offset: Number(offset ?? 0), limit: 20 };
    return inspectPreviewData(
      join(config.data, "previews"),
      item.active_revision,
      input,
      { maxCollections: 1000 },
    );
  });
  registerGeneratedFileRoutes(app, {
    apiRoot, route, store, ownedProject, project, limit, saveKnowledgeFile,
  });
  registerGenerationRoutes({
    route, workspaceEvents, tasks, agentQuestions, isClosing: () => closing,
    draftPreviews, attachmentParser, modelConfig, completeText, knowledgeBlobRoot,
    loadKnowledgeImage, knowledgeVectorStore, knowledgeEmbedder, knowledgeReranker,
    quota, ownedProject, projectChat, documentExists, savedDraft,
    config, log: app.log, store, preview, completion, testBrowser, openPlaywright,
    openWebWorkspace, prefix, id, project, revision, activeDraft,
    openProjectPreview, closeProjectPreview, startDraft,
  });
  route("POST", "/projects/:id/preview/start", async (request) =>
    openProjectPreview(ownedProject(request), request.body?.draft === true),
  );
  route("POST", "/projects/:id/preview/stop", async (request) =>
    closeProjectPreview(ownedProject(request)),
  );
  function nativeFiles(revision) {
    return { file: path => store.readPreviewFile(revision, path) };
  }
  function ownerPreviewUrl(request, item, draft, rev, standalone = false) {
    const key = draft?.key ?? item.id;
    const files = nativeFiles(rev);
    const ownerSession = sessionKey(request);
    function resolve() {
      const account = store.session(ownerSession);
      if (!account) throw new PublicError(401, "请先登录。");
      const current = project(item.id, account.id);
      if ((activeDraft(current)?.id ?? current.active_revision) !== rev.id)
        throw new PublicError(409, "预览版本已更新。");
      preview.touch(key, rev.id);
      return files;
    }
    return nativePreview.open({
      resolve, standalone, references: !standalone,
      request(input) {
        limit("preview:" + item.id, 240, 60000);
        return preview.request(key, rev.id, input, resolve);
      },
    });
  }
  function standaloneRedirect(reply, url) {
    return reply.header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer")
      .header("X-Robots-Tag", "noindex, nofollow, noarchive")
      .redirect(url);
  }
  function requireStandalonePreview() {
    if (!nativePreview) throw new PublicError(503, "独立预览域名尚未配置。");
  }
  app.get(prefix + "/preview/:id", async (request, reply) => {
    const site = request.headers["sec-fetch-site"];
    if (site && !["same-origin", "none"].includes(site)) {
      throw new PublicError(403, "请从工作台打开私有预览。");
    }
    let item = ownedProject(request);
    requireStandalonePreview();
    const useDraft = request.query.draft === '1';
    const draft = activeDraft(item);
    if (useDraft ? !draft : draft || preview.status(item.id) !== 'running') {
      await openProjectPreview(item, useDraft);
      item = ownedProject(request);
    }
    const currentDraft = activeDraft(item);
    const rev = runningRevision(item, currentDraft);
    return standaloneRedirect(reply, ownerPreviewUrl(request, item, currentDraft, rev, true));
  });
  route("GET", "/projects/:id/preview", async (request) => {
    const item = ownedProject(request);
    const draft = activeDraft(item);
    const rev = runningRevision(item, draft);
    if (request.query.frame === '1' && nativePreview) {
      return { revision: rev.id, version: rev.version ?? 0, previewUrl: ownerPreviewUrl(request, item, draft, rev) };
    }
    if (request.query.frame === '1') {
      const access = previewAccess.issue(item.id, rev.id, digest(sessionKey(request)));
      return previewFrameMetadata(rev, apiRoot + '/projects/' + item.id + '/preview/site/' + rev.id + '/' + access + '/');
    }
    return {
      revision: rev.id,
      version: rev.version ?? 0,
      ...describeProjectFiles(draft ? store.readDraftFiles(draft.messageId, rev.id, rev.files) : store.readRevisionFiles(rev)),
    };
  });
  route('GET', '/projects/:id/preview/site/:revision/:access/*', async (request, reply) => {
    const { id: projectId, revision: expected, access, '*': path } = request.params;
    const hash = previewAccess.verify(projectId, expected, access);
    const session = hash && store.get('SELECT user_id FROM sessions WHERE token_hash = ? AND expires > ?', hash, Date.now());
    if (!session) throw new PublicError(401, '请重新打开项目预览。');
    const item = project(projectId, session.user_id);
    const current = runningRevision(item);
    if (current.id !== expected) throw new PublicError(409, '项目版本已更新，请刷新。');
    const root = apiRoot + '/projects/' + projectId + '/preview/site/' + expected + '/' + access + '/';
    return sendPreviewSiteFile(reply, store, current, { root, path, origin: config.origin, references: true });
  });
  route('GET', '/projects/:id/preview/file', async (request, reply) => {
    const item = ownedProject(request);
    const { revision: expected, path } = request.query;
    const draft = activeDraft(item);
    if (draft && expected === draft.id) return sendProjectBinary(reply, path, draft, draft.messageId);
    const current = revision(item);
    if (expected !== current.id) throw new PublicError(409, '项目版本已更新，请刷新。');
    return sendProjectBinary(reply, path, current);
  });
  route("POST", "/projects/:id/preview/request", async (request) => {
    const item = ownedProject(request);
    const { revision: rev, input } = previewRequest(request.body);
    limit("preview:" + item.id, 240, 60000);
    const draft = activeDraft(item);
    if (draft?.id === rev) {
      return preview.request(draft.key, rev, input, () => {
        if (activeDraft(ownedProject(request))?.id !== rev)
          throw new PublicError(409, "候选预览已结束。");
      });
    }
    return preview.request(item.id, rev, input, () => {
      if (ownedProject(request).active_revision !== rev)
        throw new PublicError(409, "预览版本已更新。");
    });
  });
  route("GET", "/projects/:id/share", async (request) => {
    const item = ownedProject(request);
    const row = store.get(
      "SELECT shares.*, revisions.version FROM shares JOIN revisions ON revisions.id = shares.revision_id WHERE shares.project_id = ?",
      item.id,
    );
    return { share: shareDetails(item, row) };
  });
  route("POST", "/projects/:id/share", async (request, reply) => {
    const item = ownedProject(request);
    const rev = revision(item);
    const days = request.body?.days;
    const duration = days === undefined ? shareWindow : shareDuration(days);
    limit("share-create:" + item.user_id, 20, 3600000);
    const previous = store.get(
      "SELECT shares.*, revisions.version FROM shares JOIN revisions ON revisions.id = shares.revision_id WHERE shares.project_id = ?",
      item.id,
    );
    if (previous && previous.expires > Date.now()) {
      if (previous.revision_id === rev.id) return { share: shareDetails(item, previous) };
      return sharedPreview.stop(shareProject(previous).id, () => {
        const current = ownedProject(request);
        const latest = revision(current);
        const updated = store.get(
          "UPDATE shares SET revision_id = ? WHERE id = ? AND expires > ? RETURNING *",
          latest.id, previous.id, Date.now(),
        );
        if (!updated) throw new PublicError(409, "分享链接已过期或撤销，请重新打开分享面板。");
        return { share: shareDetails(current, { ...updated, version: latest.version }) };
      });
    }
    const value = token();
    const row = {
      id: id(),
      project_id: item.id,
      revision_id: rev.id,
      expires: Date.now() + duration,
      version: rev.version,
    };
    row.secret = store.encrypt(value, row.id, item.user_id);
    const replaced = store.transaction(() => {
      const expired = store.get("SELECT id FROM shares WHERE project_id = ?", item.id);
      store.run("DELETE FROM shares WHERE project_id = ?", item.id);
      store.run(
        "INSERT INTO shares (id, project_id, revision_id, token_hash, secret, expires) VALUES (?, ?, ?, ?, ?, ?)",
        row.id,
        item.id,
        rev.id,
        digest(value),
        row.secret,
        row.expires,
      );
      return expired;
    });
    if (replaced) await retireShare(replaced);
    return reply.code(201).send({ share: shareDetails(item, row) });
  });
  route("PATCH", "/projects/:id/share", async (request) => {
    const item = ownedProject(request);
    const now = Date.now();
    const expires = now + shareDuration(request.body?.days);
    const row = store.get(
      `UPDATE shares SET expires = ? WHERE project_id = ? AND expires > ? AND expires < ?
        RETURNING *, (SELECT version FROM revisions WHERE id = shares.revision_id) AS version`,
      expires, item.id, now, expires,
    );
    if (!row) {
      const active = store.get("SELECT id FROM shares WHERE project_id = ? AND expires > ?", item.id, now);
      throw new PublicError(409, active ? "请选择比当前剩余时间更长的有效期。" : "分享链接已过期或撤销，请创建新链接。");
    }
    return { share: shareDetails(item, row) };
  });
  route("DELETE", "/projects/:id/share", async (request) => {
    const item = ownedProject(request);
    const row = store.get(
      "SELECT id FROM shares WHERE project_id = ?",
      item.id,
    );
    if (row) {
      store.run("DELETE FROM shares WHERE id = ?", row.id);
      await retireShare(row);
    }
    return { ok: true };
  });
  function sharePreviewSession(accessToken, row, standalone = false) {
    function currentShare() {
      if (standalone) return row;
      const latest = publicShare(accessToken);
      if (latest.id !== row.id) throw new PublicError(409, "分享版本已更新。");
      return latest;
    }
    return {
      standalone,
      expires: row.expires,
      resolve: () => nativeFiles(currentShare()),
      request: input => requestShare(accessToken, currentShare(), input),
    };
  }
  function openSharedPreview(request, reply, token) {
    limit("share-view:" + request.ip, 120, 60000);
    publicShare(token);
    requireStandalonePreview();
    return standaloneRedirect(reply, nativePreview.shareUrl(token));
  }
  route("GET", "/shares/:token", async (request, reply) => {
    reply.header("X-Robots-Tag", "noindex, nofollow, noarchive");
    limit("share-view:" + request.ip, 120, 60000);
    const row = publicShare(request.params.token);
    if (request.query.frame === '1' && nativePreview) {
      const previewUrl = nativePreview.open(sharePreviewSession(request.params.token, row));
      return { name: row.name, revision: row.id, version: row.version, previewUrl };
    }
    if (request.query.frame === '1') {
      const root = apiRoot + '/shares/' + request.params.token + '/site/' + row.id + '/';
      return { name: row.name, ...previewFrameMetadata(row, root) };
    }
    return {
      name: row.name,
      revision: row.id,
      version: row.version,
      ...describeProjectFiles(store.readRevisionFiles({ id: row.revision_id, files: row.files })),
    };
  });
  route('GET', '/shares/:token/site/:revision/*', async (request, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive').header('Cache-Control', 'private, no-store');
    const { token: access, revision: expected, '*': path } = request.params;
    const row = publicShare(access);
    if (row.id !== expected) throw new PublicError(409, '分享版本已更新。');
    const root = apiRoot + '/shares/' + access + '/site/' + expected + '/';
    return sendPreviewSiteFile(reply, store, { id: row.revision_id, files: row.files }, { root, path, origin: config.origin });
  });
  route('GET', '/shares/:token/file', async (request, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
    const row = publicShare(request.params.token);
    if (request.query.revision !== row.id) throw new PublicError(409, '分享版本已更新。');
    if (typeof request.query.path === 'string' && isPrivateProjectPath(request.query.path)) {
      throw new PublicError(404, '找不到该版本的文件。');
    }
    return sendProjectBinary(reply, request.query.path, { id: row.revision_id, files: row.files });
  });
  async function requestShare(accessToken, row, input) {
    limit("share-runtime:" + row.id, 360, 60000);
    const project = shareProject(row);
    const currentShare = () => {
      const latest = publicShare(accessToken);
      if (latest.id !== row.id || latest.revision_id !== row.revision_id) {
        throw new PublicError(409, "分享版本已更新，请刷新页面。");
      }
      return latest;
    };
    await sharedPreview.start(project, () => {
      const latest = currentShare();
      return {
        current: shareProject(latest),
        revision: latest,
        initialize: latest.initialized
          ? undefined
          : () => {
              currentShare();
              store.run(
                "UPDATE shares SET initialized = 1 WHERE id = ?",
                latest.id,
              );
            },
      };
    });
    return sharedPreview.request(project.id, row.id, input, currentShare);
  }
  route("POST", "/shares/:token/request", async (request) => {
    limit("share-guest:" + request.ip, 240, 60000);
    const accessToken = request.params.token;
    const row = publicShare(accessToken);
    const { revision: rev, input } = previewRequest(request.body);
    if (rev !== row.id) throw new PublicError(409, "分享版本已更新。");
    return requestShare(accessToken, row, input);
  });
  app.get(prefix + "/healthz", async () => ({ ok: true }));
  if (config.assets) {
    if (prefix)
      app.get(prefix, async (_request, reply) => reply.redirect(prefix + "/"));
    app.get(prefix + "/", async (request, reply) => {
      if (Object.hasOwn(request.query, "share")) return openSharedPreview(request, reply, request.query.share);
      reply.header("Cache-Control", "no-cache");
      return reply
        .type("text/html; charset=utf-8")
        .send(readFileSync(join(config.assets, "index.html")));
    });
    app.get(prefix + "/assets/:file", async (request, reply) => {
      const name = request.params.file;
      const type = assetTypes[name.split(".").at(-1)];
      if (!type || name.includes("..") || !/^[a-z\d_.-]+\.[a-z]+$/i.test(name))
        return reply.code(404).send();
      try {
        return reply
          .type(type)
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .send(readFileSync(join(config.assets, "assets", name)));
      } catch (error) {
        if (error.code === "ENOENT") return reply.code(404).send();
        throw error;
      }
    });
  }
  app.addHook("preClose", async () => workspaceEvents.close());
  app.addHook("onClose", async () => {
    closing = true;
    clearInterval(throttle);
    clearInterval(expiryTimer);
    for (const { controller } of tasks.values()) controller.abort();
    await Promise.allSettled([...tasks.values()].map(({ task }) => task));
    await Promise.all([
      preview.close(),
      sharedPreview.close(),
      closePptBrowser(),
      knowledgeVectorStore.close(),
    ]);
    store.db.close();
  });
  return app;
}
