import { reportedToolFailure } from "./agent-trace.mjs";
import { PublicError } from "./models.mjs";

export function registerAgentTraceRoutes(app, {
  apiRoot, route, store, user, ownedProject, sessionKey, workspaceEvents,
}) {
  route(
    "GET",
    "/projects/:id/messages/:messageId/reasoning",
    async (request) => {
      const item = ownedProject(request);
      const row = store.get(
        `SELECT message_reasoning.body AS reasoning, messages.state FROM messages
      LEFT JOIN message_reasoning ON message_reasoning.message_id = messages.id
      WHERE messages.id = ? AND messages.project_id = ?`,
        request.params.messageId,
        item.id,
      );
      if (!row) throw new PublicError(404, "找不到该条对话。");
      return row;
    },
  );
  route(
    "GET",
    "/projects/:id/messages/:messageId/artifacts/:artifactId",
    async (request, reply) => {
      const item = ownedProject(request);
      const artifact = store.get(
        `SELECT a.path, a.mime, a.data FROM web_agent_artifacts a
      JOIN messages m ON m.id = a.message_id WHERE m.project_id = ? AND m.id = ? AND a.id = ?`,
        item.id,
        request.params.messageId,
        request.params.artifactId,
      );
      if (!artifact) throw new PublicError(404, "找不到该任务产物。");
      const filename = artifact.path.split("/").at(-1);
      const disposition =
        request.query?.inline === "1" &&
        /^image\/(?:png|jpeg|webp|gif)$/.test(artifact.mime)
          ? "inline"
          : "attachment";
      return reply
        .header(
          "Content-Disposition",
          disposition + '; filename="' + filename + '"',
        )
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, no-store")
        .type(artifact.mime)
        .send(typeof artifact.data === "string" ? Buffer.from(artifact.data, "base64") : Buffer.from(artifact.data));
    },
  );
  route("GET", "/agent-errors", async (request) => {
    const owner = user(request);
    const before = request.query?.before;
    if (
      before !== undefined &&
      (typeof before !== "string" ||
        !/^[1-9]\d{0,15}$/.test(before) ||
        !Number.isSafeInteger(Number(before)))
    ) {
      throw new PublicError(400, "分页位置无效。");
    }
    const pageSize = 30;
    const rows = store.all(
      `SELECT m.rowid AS cursor, m.id, p.id AS projectId, p.name AS projectName,
      m.chat_id AS chatId, c.title AS chatTitle, substr(m.prompt, 1, 350) AS prompt, m.model_name AS modelName,
      m.state, m.created,
      (SELECT count(*) FROM agent_tool_calls t WHERE t.message_id = m.id AND ${reportedToolFailure}) AS failureCount
      FROM messages m JOIN projects p ON p.id = m.project_id
      LEFT JOIN project_chats c ON c.id = m.chat_id
      WHERE p.user_id = ? AND m.state IN ('complete','failed','stopped')
        AND NOT EXISTS (SELECT 1 FROM agent_tool_calls t WHERE t.message_id = m.id AND t.state = 'running')
        AND EXISTS (SELECT 1 FROM agent_tool_calls t WHERE t.message_id = m.id AND ${reportedToolFailure})
        AND NOT EXISTS (SELECT 1 FROM agent_error_dismissals d WHERE d.message_id = m.id)
        ${before === undefined ? "" : "AND m.rowid < ?"}
      ORDER BY m.rowid DESC LIMIT ?`,
      owner.id,
      ...(before === undefined ? [] : [Number(before)]),
      pageSize + 1,
    );
    const page = rows.slice(0, pageSize);
    return {
      runs: page.map(({ cursor, ...run }) => run),
      next: rows.length > pageSize ? String(page.at(-1).cursor) : null,
    };
  });
  route("DELETE", "/agent-errors/:messageId", async (request) => {
    const owner = user(request);
    const run = store.get(
      `SELECT m.id FROM messages m JOIN projects p ON p.id = m.project_id
      WHERE m.id = ? AND p.user_id = ? AND m.state IN ('complete','failed','stopped')
        AND NOT EXISTS (SELECT 1 FROM agent_tool_calls t WHERE t.message_id = m.id AND t.state = 'running')
        AND EXISTS (SELECT 1 FROM agent_tool_calls t WHERE t.message_id = m.id AND ${reportedToolFailure})`,
      request.params.messageId,
      owner.id,
    );
    if (!run) throw new PublicError(404, "找不到该条工具失败记录。");
    store.run(
      "INSERT OR IGNORE INTO agent_error_dismissals (message_id) VALUES (?)",
      run.id,
    );
    return { ok: true };
  });
  function readTrace(projectId, messageId) {
    const entry = store.get(
      `SELECT m.id, m.prompt, m.model_id, m.model_name, m.state, m.response, m.created,
      m.agent_started_at, m.agent_elapsed_ms, m.agent_events, r.body AS reasoning, c.context FROM messages m
      LEFT JOIN message_reasoning r ON r.message_id = m.id
      LEFT JOIN agent_run_context c ON c.message_id = m.id WHERE m.id = ? AND m.project_id = ?`,
      messageId,
      projectId,
    );
    if (!entry) throw new PublicError(404, "找不到该条对话。");
    const { context, reasoning, agent_events, ...message } = entry;
    const runContext = context ? JSON.parse(context) : null;
    if (runContext?.failure && (message.state === "complete" || message.state === "running" ||
      (message.agent_started_at != null && runContext.failure.at < message.agent_started_at))) {
      delete runContext.failure;
    }
    const tools = store
      .all(
        `SELECT t.*, ${reportedToolFailure} AS is_failure
      FROM agent_tool_calls t WHERE t.message_id = ? ORDER BY t.started_at, t.rowid`,
        entry.id,
      )
      .map(
        ({
          id,
          tool_name,
          arguments: args,
          result,
          error,
          state,
          started_at,
          elapsed_ms,
          agent,
          is_failure,
        }) => ({
          id,
          name: tool_name,
          arguments: args,
          result,
          error,
          state,
          startedAt: started_at,
          elapsedMs: elapsed_ms,
          failed: Boolean(is_failure),
          ...(agent && { agent }),
        }),
      );
    return {
      message,
      context: runContext,
      reasoning: reasoning ?? "",
      events: agent_events ? JSON.parse(agent_events) : [],
      tools,
    };
  }
  route("GET", "/projects/:id/messages/:messageId/trace", async (request) =>
    readTrace(ownedProject(request).id, request.params.messageId),
  );
  app.get(
    apiRoot + "/projects/:id/messages/:messageId/trace/events",
    { exposeHeadRoute: false },
    (request, reply) => {
      const item = ownedProject(request);
      const { messageId } = request.params;
      if (
        !store.get(
          "SELECT id FROM messages WHERE id = ? AND project_id = ?",
          messageId,
          item.id,
        )
      ) {
        throw new PublicError(404, "找不到该条对话。");
      }
      const session = sessionKey(request);
      const snapshot = () => readTrace(item.id, messageId);
      reply.header("Content-Type", "text/event-stream; charset=utf-8");
      reply.header("Content-Encoding", "identity");
      reply.header("Cache-Control", "no-store, no-transform");
      reply.header("X-Accel-Buffering", "no");
      reply.hijack();
      reply.raw.writeHead(200, reply.getHeaders());
      workspaceEvents.subscribe(item.id, reply.raw, {
        messageId,
        snapshot,
        update: snapshot,
        authorized: () => store.session(session)?.id === item.user_id,
        finished: (trace) => trace.message.state !== "running",
      });
    },
  );
}
