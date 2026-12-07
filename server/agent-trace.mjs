import { randomUUID } from 'node:crypto';

// Older runs can store a completed invocation whose returned check actually failed.
export const reportedToolFailure = `(t.state IN ('failed','interrupted') OR
  (t.state = 'complete' AND (t.error IS NOT NULL OR CASE WHEN json_valid(t.result) THEN (
    json_extract(t.result, '$.status') IN ('failed','error','invalid','invalid_query','unavailable','exhausted','unverified') OR
    json_type(t.result, '$.ok') = 'false' OR
    ((t.tool_name = 'run_code' OR t.tool_name = 'run_command') AND json_extract(t.result, '$.exitCode') <> 0) OR
    (t.tool_name = 'read_files' AND EXISTS (
      SELECT 1 FROM json_each(t.result, '$.files') AS file
      WHERE CASE WHEN file.type = 'object' THEN json_extract(file.value, '$.error') IS NOT NULL ELSE 0 END
    )) OR
    (t.tool_name = 'delegate_tasks' AND EXISTS (
      SELECT 1 FROM json_each(t.result, '$.results') AS child
      WHERE CASE WHEN child.type = 'object' THEN json_extract(child.value, '$.status') IN ('failed','partial') ELSE 0 END
    ))
  ) ELSE 0 END)))`;

export async function traceAgentTool({ name, arguments: args, signal, onToolEvent }, execute) {
  const entry = { id: randomUUID(), name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}), startedAt: Date.now() };
  const started = performance.now();
  onToolEvent?.({ ...entry, state: 'running' });
  try {
    signal?.throwIfAborted();
    const result = await execute();
    const content = typeof result === 'string' ? result : typeof result?.content === 'string' ? result.content : JSON.stringify(result?.content ?? result);
    let parsed;
    try { parsed = JSON.parse(content); } catch { /* Plain text results are valid. */ }
    const error = parsed?.error;
    let recorded = content;
    if (name === 'inspect_preview_data' && Array.isArray(parsed?.records)) {
      const { records, ...metadata } = parsed;
      recorded = JSON.stringify({ ...metadata, returnedRecords: records.length });
    }
    onToolEvent?.({ ...entry, state: result?.status === 'error' || error ? 'failed' : 'complete', result: recorded,
      ...(error ? { error: typeof error === 'string' ? error : JSON.stringify(error) } : {}), elapsedMs: Math.round(performance.now() - started) });
    return result;
  } catch (error) {
    onToolEvent?.({ ...entry, state: signal?.aborted ? 'stopped' : 'failed', error: error.stack ?? String(error), elapsedMs: Math.round(performance.now() - started) });
    throw error;
  }
}

const labels = {
  read_document: '读取当前文档', edit_document: '修改当前文档', search_knowledge: 'RAG 检索知识库',
  list_knowledge_files: '查找知识库文件', read_knowledge_file: '读取知识库文件',
  search_web: '联网搜索', read_web_page: '读取网页', ask_user: '询问用户', capture_preview: '截取项目预览',
  inspect_preview_data: '查看项目预览数据', run_playwright: '验收候选网站', run_command: '在容器中执行命令',
  browser_operate: '操作浏览器',
  'mcp__playwright-mcp__browser_navigate': '打开预览页面',
  'mcp__playwright-mcp__browser_snapshot': '查看页面快照',
  'mcp__playwright-mcp__browser_click': '点击页面元素',
  'mcp__playwright-mcp__browser_type': '输入文本',
  'mcp__playwright-mcp__browser_take_screenshot': '截取项目预览',
  'mcp__playwright-mcp__browser_tabs': '管理预览标签页',
  'mcp__playwright-mcp__browser_resize': '调整预览视口',
  inspect_source: '搜索和读取源码', edit_source: '修改源码', workspace_files: '操作项目文件',
  open_uploaded_file: '打开上传原文件',
  glob: '查找项目文件', get_project_files: '查看项目文件结构', grep: '搜索项目源码', read: '读取项目文件', edit: '编辑项目文件',
  write: '写入项目文件', apply_patch: '应用项目补丁'
};

function commandLabel(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { return '建站工具'; }
  if (typeof input?.command === 'string' && input.command.trim()) return '执行 Shell 命令';
  if (input?.verification === 'backend') return '验收后端';
  if (input?.checks || input?.verification === 'browser') return '运行浏览器检查';
  return '建站工具';
}

// 所有工作区共用；完整工具记录与模型返回的思考内容写入 SQLite，UI 摘要另行限长。
export function createAgentTrace({ store, messageId, context, notify, onActivity, onProgress }) {
  store.run('INSERT INTO agent_run_context (message_id, context) VALUES (?, ?) ON CONFLICT(message_id) DO NOTHING', messageId, JSON.stringify(context));
  let reasoning = store.get('SELECT body FROM message_reasoning WHERE message_id = ?', messageId)?.body ?? '';
  let saved = reasoning;
  let lastWrite = 0;
  let webAgentUsage;
  const updates = new Map();
  function flush() {
    if (saved === reasoning) return;
    store.run(`INSERT INTO message_reasoning (message_id, body) SELECT id, ? FROM messages WHERE id = ?
      ON CONFLICT(message_id) DO UPDATE SET body = excluded.body`, reasoning, messageId);
    saved = reasoning;
    lastWrite = Date.now();
    notify();
  }
  return {
    flush,
    fail(error) {
      store.run("UPDATE agent_run_context SET context = json_set(context, '$.failure', json(?)) WHERE message_id = ?",
        JSON.stringify({ name: error.name, message: error.message, stack: error.stack, at: Date.now() }), messageId);
    },
    onWebAgentUsage(increments) {
      webAgentUsage ??= JSON.parse(store.get("SELECT json_extract(context, '$.webAgentUsage') AS usage FROM agent_run_context WHERE message_id = ?",
        messageId)?.usage ?? '{}');
      for (const [key, value] of Object.entries(increments)) webAgentUsage[key] = (webAgentUsage[key] ?? 0) + value;
      store.run("UPDATE agent_run_context SET context = json_set(context, '$.webAgentUsage', json(?)) WHERE message_id = ?",
        JSON.stringify(webAgentUsage), messageId);
    },
    onReasoning(chunk) {
      if (!chunk) return;
      reasoning += chunk;
      if (Date.now() - lastWrite >= 500) flush();
    },
    onToolEvent(event) {
      if (event.state === 'running') {
        store.run(`INSERT INTO agent_tool_calls (id, message_id, tool_name, arguments, state, started_at, agent)
          SELECT ?, id, ?, ?, 'running', ?, ? FROM messages WHERE id = ?`,
        event.id, event.name, event.arguments, event.startedAt, event.agent ?? null, messageId);
        if (!event.agent) {
          const command = event.name === 'run_command';
          const label = command ? commandLabel(event.arguments) : labels[event.name];
          onProgress?.('正在' + (label ?? '调用工具 ' + event.name) + '…');
          updates.set(event.id, onActivity?.(label ? `${label} · ${event.name}` : event.name,
            event.arguments.slice(0, 600), undefined, event.id));
        }
      } else {
        store.run('UPDATE agent_tool_calls SET state = ?, result = ?, error = ?, elapsed_ms = ? WHERE id = ? AND message_id = ?',
          event.state, event.result ?? null, event.error ?? null, event.elapsedMs, event.id, messageId);
        updates.get(event.id)?.(`工具：${event.name}\n状态：${event.state}\n耗时：${event.elapsedMs} ms\n输入：${event.arguments}\n${event.error ? '错误：' + event.error : '结果：' + (event.result ?? '')}`);
        updates.delete(event.id);
      }
      notify();
    },
    finish() {
      flush();
      store.run("UPDATE agent_tool_calls SET state = 'interrupted', error = coalesce(error, '调用中断'), elapsed_ms = max(0, ? - started_at) WHERE message_id = ? AND state = 'running'", Date.now(), messageId);
    }
  };
}
