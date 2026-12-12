import { PublicError } from "./models.mjs";
import { readTextField } from "./request-fields.mjs";

const historyPageSize = 3;
function turnSummary({ id, prompt, response, result_type }) {
  return { id, prompt: prompt.slice(0, 120), preview: response?.slice(0, 180) ?? "", resultType: result_type };
}

function legacyWebsiteRunStatus({ state, result_type, response, has_checkpoint }) {
  if (!has_checkpoint) return {};
  // Website answers with a retained checkpoint came from a run that still had work pending.
  if (state === "complete" && result_type === "answer") {
    return { state: "stopped", result_type: null,
      response: [response, "任务已暂停，尚未完成正式交付。"].filter(Boolean).join("\n\n") };
  }
  const notice =
    /\n(?:当前计划仍有未完成的节点。|源码变更已保留，可继续原任务完成正式交付。)(?=\n\n网页读取结果\n|$)/u;
  if (state === "failed" && response?.search(notice) > 0) return { state: "stopped", result_type: null };
  return {};
}

export function registerWorkspaceRoutes(app, {
  apiRoot, route, store, ownedProject, project, projectChat, documentExists,
  sessionKey, id, projectView, workspaceEvents, agentQuestions,
  researchSearchAvailable, tasks, draftPreviews, preview, removeWebTasks,
}) {
  function readWorkspace(item, chat, messageIds) {
    const chats = store.all(
      "SELECT id, coalesce(title, '新对话') AS title FROM project_chats WHERE project_id = ? AND (document_id IS NULL OR document_id = ?) ORDER BY created DESC, rowid DESC",
      item.id,
      chat,
    );
    if (
      chat &&
      !chats.some((row) => row.id === chat) &&
      documentExists(item.id, chat)
    )
      chats.unshift({ id: chat, title: "文档对话" });
    const activeGeneration =
      store.get(
        "SELECT id, chat_id, agent_progress FROM messages WHERE project_id = ? AND state = 'running'",
        item.id,
      ) ?? null;
    const placeholders = messageIds?.map(() => "?").join(", ");
    const filter = placeholders
      ? " AND messages.id IN (" + placeholders + ")"
      : "";
    const records =
      messageIds?.length === 0
        ? []
        : store.all(
            `SELECT messages.id, prompt, model_id, model_name, state, response, created, result_type, agent_progress, agent_events,
      agent_started_at, agent_elapsed_ms, context_usage,
      (SELECT json_extract(context, '$.artifactSelection') FROM agent_run_context WHERE message_id = messages.id) AS artifact_selection,
      (SELECT json_extract(context, '$.selection') FROM agent_run_context WHERE message_id = messages.id) AS document_selection,
      message_reasoning.message_id IS NOT NULL AS has_reasoning,
      EXISTS (SELECT 1 FROM generation_runs r
        WHERE r.message_id = messages.id AND r.base_revision IS ? AND
          (r.draft_files IS NOT NULL OR json_extract(r.checkpoint, '$.taskId') = messages.id)) AS has_checkpoint FROM messages
      LEFT JOIN message_reasoning ON message_reasoning.message_id = messages.id
      WHERE project_id = ? AND chat_id IS ?${filter} ORDER BY created, messages.rowid`,
            item.active_revision,
            item.id,
            chat,
            ...(messageIds ?? []),
          );
    const attachedRows = !records.length
      ? []
      : store.all(
          `SELECT id, message_id, name, size, created, state, error, thumbnail, image_mime FROM chat_attachments
       WHERE project_id = ? AND chat_id IS ? AND message_id IS NOT NULL
       ${placeholders ? "AND message_id IN (" + placeholders + ")" : ""}
       ORDER BY created ASC, rowid ASC`,
          item.id,
          chat,
          ...(messageIds ?? []),
        );
    const attachmentsByMessage = new Map();
    for (const row of attachedRows) {
      const { message_id: mid, ...meta } = row;
      const list = attachmentsByMessage.get(mid);
      if (list) list.push(meta);
      else attachmentsByMessage.set(mid, [meta]);
    }
    const now = Date.now();
    return {
      project: projectView(item),
      chats,
      activeGeneration,
      researchSearchAvailable,
      messages: records.map(
        ({
          agent_events,
          agent_started_at,
          agent_elapsed_ms,
          context_usage,
          artifact_selection,
          document_selection,
          ...record
        }) => ({
          ...record,
          ...(item.kind === "website" && legacyWebsiteRunStatus(record)),
          agent_events: agent_events ? JSON.parse(agent_events) : [],
          ...(context_usage ? { context_usage: JSON.parse(context_usage) } : {}),
          ...(artifact_selection
            ? { artifact_selection: JSON.parse(artifact_selection) }
            : {}),
          ...(document_selection
            ? { document_selection: JSON.parse(document_selection) }
            : {}),
          attachments: attachmentsByMessage.get(record.id) ?? [],
          ...(agentQuestions.has(record.id)
            ? { agent_question: agentQuestions.get(record.id).view }
            : {}),
          agent_elapsed_ms:
            record.state === "running" && agent_started_at !== null
              ? Math.max(0, now - agent_started_at)
              : agent_elapsed_ms,
        }),
      ),
    };
  }
  function workspaceSnapshot(item, chat, paged) {
    if (!paged || item.kind === "knowledge") return readWorkspace(item, chat);
    const rows = store.all(
      `SELECT id, substr(prompt, 1, 120) AS prompt, substr(response, 1, 180) AS response, result_type
       FROM messages WHERE project_id = ? AND chat_id IS ? ORDER BY created, rowid`,
      item.id, chat,
    );
    const turnIndex = rows.map(turnSummary);
    return { ...readWorkspace(item, chat, turnIndex.slice(-historyPageSize).map(({ id }) => id)), turnIndex };
  }
  route("GET", "/projects/:id", async (request) => {
    const item = ownedProject(request);
    return workspaceSnapshot(item, projectChat(item.id, request.query.chat), request.query.history === "paged");
  });
  route("GET", "/projects/:id/history", async (request) => {
    const item = ownedProject(request);
    const chat = projectChat(item.id, request.query.chat);
    const { before, through } = request.query;
    const anchorId = before ?? through;
    if (typeof anchorId !== "string" || (before !== undefined && through !== undefined)) {
      throw new PublicError(400, "请选择一轮对话作为历史位置。");
    }
    const anchor = store.get(
      "SELECT created, rowid AS position FROM messages WHERE project_id = ? AND chat_id IS ? AND id = ?",
      item.id, chat, anchorId,
    );
    if (!anchor) throw new PublicError(404, "找不到这轮对话。");
    const rows = store.all(
      `SELECT id FROM messages WHERE project_id = ? AND chat_id IS ?
       AND (created, rowid) ${through === undefined ? "<" : "<="} (?, ?)
       ORDER BY created DESC, rowid DESC LIMIT ?`,
      item.id, chat, anchor.created, anchor.position, historyPageSize,
    );
    return { messages: readWorkspace(item, chat, rows.map(({ id }) => id)).messages };
  });
  app.get(
    apiRoot + "/projects/:id/events",
    { exposeHeadRoute: false },
    (request, reply) => {
      const item = ownedProject(request);
      const chat = projectChat(item.id, request.query.chat);
      const session = sessionKey(request);
      reply.header("Content-Type", "text/event-stream; charset=utf-8");
      reply.header("Content-Encoding", "identity");
      reply.header("Cache-Control", "no-store, no-transform");
      reply.hijack();
      reply.raw.writeHead(200, reply.getHeaders());
      workspaceEvents.subscribe(item.id, reply.raw, {
        authorized: () => store.session(session)?.id === item.user_id,
        snapshot: () => workspaceSnapshot(project(item.id, item.user_id), chat, request.query.history === "paged"),
        update: (messages) =>
          readWorkspace(
            project(item.id, item.user_id),
            chat,
            [...messages]
              .filter(([, messageChat]) => messageChat === chat)
              .map(([messageId]) => messageId),
          ),
      });
    },
  );
  route("POST", "/projects/:id/chats", async (request, reply) => {
    const item = ownedProject(request);
    const chat = { id: id(), title: "新对话" };
    store.run(
      "INSERT INTO project_chats (id, project_id, created) VALUES (?, ?, ?)",
      chat.id,
      item.id,
      Date.now(),
    );
    workspaceEvents.notify(item.id);
    return reply.code(201).send(chat);
  });
  route("PATCH", "/projects/:id/chats/:chatId", async (request) => {
    const item = ownedProject(request);
    const chat = projectChat(item.id, request.params.chatId);
    const title = readTextField(request.body?.title, "对话名称", 80);
    store.run(
      "UPDATE project_chats SET title = ? WHERE id = ? AND project_id = ?",
      title,
      chat,
      item.id,
    );
    workspaceEvents.invalidate(item.id);
    return { id: chat, title };
  });
  route("DELETE", "/projects/:id/chats/:chatId", async (request) => {
    const item = ownedProject(request);
    const chat =
      request.params.chatId === "default"
        ? null
        : projectChat(item.id, request.params.chatId);
    let ids;
    let webTasks;
    store.transaction(() => {
      const rows = store.all(
        "SELECT id, state FROM messages WHERE project_id = ? AND chat_id IS ?",
        item.id,
        chat,
      );
      if (rows.some((row) => row.state === "running" || tasks.has(row.id))) {
        throw new PublicError(
          409,
          "请先停止该对话的生成任务，并等待处理结束后再删除。",
        );
      }
      if (
        store.get(
          "SELECT id FROM chat_attachments WHERE project_id = ? AND chat_id IS ? AND state IN ('uploading', 'parsing') LIMIT 1",
          item.id,
          chat,
        )
      ) {
        throw new PublicError(
          409,
          "该对话的附件正在上传或解析，请完成后再删除。",
        );
      }
      ids = new Set(rows.map((row) => "draft:" + row.id));
      webTasks = store.all(
        `SELECT r.message_id FROM generation_runs r JOIN messages m ON m.id = r.message_id
        WHERE m.project_id = ? AND m.chat_id IS ? AND json_extract(r.checkpoint, '$.taskId') = m.id`,
        item.id,
        chat,
      );
      if (chat)
        store.run(
          "DELETE FROM project_chats WHERE id = ? AND project_id = ?",
          chat,
          item.id,
        );
      else {
        store.run(
          "DELETE FROM chat_attachments WHERE project_id = ? AND chat_id IS NULL",
          item.id,
        );
        store.run(
          "DELETE FROM messages WHERE project_id = ? AND chat_id IS NULL",
          item.id,
        );
        store.run("DELETE FROM project_memory WHERE project_id = ?", item.id);
      }
      store.run(
        "UPDATE projects SET updated = ? WHERE id = ?",
        Date.now(),
        item.id,
      );
    });
    const draft = draftPreviews.get(item.id);
    if (draft && ids.has(draft.key)) {
      if (draftPreviews.get(item.id) === draft) draftPreviews.delete(item.id);
      await preview
        .delete(draft.key, () => [{ id: draft.id }])
        .catch((error) =>
          app.log.warn(
            { name: error.name },
            "Could not close deleted chat preview",
          ),
        );
    }
    await removeWebTasks(webTasks);
    workspaceEvents.invalidate(item.id, chat ?? "");
    return { ok: true, chatId: chat };
  });
}
