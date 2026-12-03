import { runPptTurn } from "./ppt.mjs";
import { quickResearchReply, runResearchTurn } from "./research.mjs";
import { runWordTurn } from "./word.mjs";

const progressByKind = {
  research: "正在理解请求…",
  ppt: "正在规划 PPT 结构与视觉主题…",
  word: "正在规划 Word 文档结构与样式…",
};

function recentConversation(store, projectId, chat) {
  return store.all(
    `SELECT substr(prompt, 1, 1500) AS request, substr(response, 1, 2000) AS answer,
      result_type AS result FROM messages WHERE project_id = ? AND chat_id IS ? AND state = 'complete'
      ORDER BY created DESC, rowid DESC LIMIT 6`,
    projectId,
    chat,
  ).reverse();
}

function generateResearch(store, projectId, chat, referencedReport, options) {
  const previous = store.all(
    `SELECT messages.prompt, reports.html FROM reports JOIN messages ON messages.id = reports.message_id
      WHERE project_id = ? AND chat_id IS ? ORDER BY messages.created DESC, messages.rowid DESC LIMIT 6`,
    projectId,
    chat,
  ).find((report) => !quickResearchReply(report.prompt));
  return runResearchTurn({
    ...options,
    previous: referencedReport ?? previous?.html.slice(0, 24000),
  });
}

function generatePresentation(store, projectId, chat, referencedDeck, options) {
  const previous = store.get(
    `SELECT ppt_decks.deck FROM ppt_decks JOIN messages ON messages.id = ppt_decks.message_id
      WHERE project_id = ? AND chat_id IS ? ORDER BY messages.created DESC, messages.rowid DESC LIMIT 1`,
    projectId,
    chat,
  );
  return runPptTurn({
    ...options,
    previousDeck: referencedDeck ?? (previous ? JSON.parse(previous.deck) : undefined),
  });
}

function generateWordDocument(store, projectId, chat, referencedDoc, options) {
  const previous = store.get(
    `SELECT word_docs.doc FROM word_docs JOIN messages ON messages.id = word_docs.message_id
      WHERE project_id = ? AND chat_id IS ? ORDER BY messages.created DESC, messages.rowid DESC LIMIT 1`,
    projectId,
    chat,
  );
  return runWordTurn({
    ...options,
    previousDoc: referencedDoc ?? (previous ? JSON.parse(previous.doc) : undefined),
  });
}

function generateDocument(kind, store, projectId, chat, referencedContent, options, fetchCodePage) {
  switch (kind) {
    case "research":
      return generateResearch(store, projectId, chat, referencedContent, { ...options, fetchCodePage });
    case "ppt":
      return generatePresentation(store, projectId, chat, referencedContent, options);
    case "word":
      return generateWordDocument(store, projectId, chat, referencedContent, options);
    default:
      throw new Error(`Unsupported document project kind: ${kind}`);
  }
}

export async function runDocumentGeneration({
  item, store, chat, messageId, quickReply, referencedContent, options,
  fetchCodePage, flushReasoning, withWebReadErrors, elapsed,
}) {
  const { kind, id: projectId } = item;
  const recent = quickReply ? [] : recentConversation(store, projectId, chat);
  options.onProgress(progressByKind[kind]);
  const result = quickReply
    ? { type: "answer", text: quickReply }
    : await generateDocument(
        kind, store, projectId, chat, referencedContent,
        { ...options, recent }, fetchCodePage,
      );

  if (kind === "ppt" || kind === "word") flushReasoning();
  options.signal.throwIfAborted();
  store.transaction(() => {
    let response = result.text;
    switch (result.type) {
      case "report":
        store.run(
          "INSERT INTO reports (message_id, html) VALUES (?, ?)",
          messageId,
          result.html,
        );
        break;
      case "ppt":
        store.run(
          "INSERT INTO ppt_decks (message_id, deck) VALUES (?, ?)",
          messageId,
          JSON.stringify(result.deck),
        );
        response = result.summary;
        break;
      case "word":
        store.run(
          "INSERT INTO word_docs (message_id, doc) VALUES (?, ?)",
          messageId,
          JSON.stringify(result.doc),
        );
        response = result.summary;
        break;
    }
    store.run(
      "UPDATE messages SET state = 'complete', result_type = ?, response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
      result.type,
      withWebReadErrors(response) ?? null,
      elapsed(),
      messageId,
    );
    store.run("UPDATE projects SET updated = ? WHERE id = ?", Date.now(), projectId);
  });
}
