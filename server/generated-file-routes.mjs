import { knowledgeHtmlText } from "./knowledge.mjs";
import { PublicError } from "./models.mjs";
import { normalizeDeck } from "./ppt-deck.mjs";
import { exportDeckToPdf, exportDeckToPptx } from "./ppt-export.mjs";
import { showReportCharts } from "./report-charts.mjs";
import { readTextField } from "./request-fields.mjs";
import { cleanReport, reportDocument } from "./research.mjs";
import { normalizeWordDoc } from "./word-doc.mjs";
import { exportWordToDocx, exportWordToPdf } from "./word-export.mjs";

function encodeDownloadName(name) {
  return encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => "%" + character.charCodeAt(0).toString(16),
  );
}

export function registerGeneratedFileRoutes(app, {
  apiRoot, route, store, ownedProject, project, limit, saveKnowledgeFile,
}) {
  function ownedReport(request) {
    const item = ownedProject(request);
    const report = store.get(
      `SELECT reports.html, reports.version FROM reports JOIN messages ON messages.id = reports.message_id
      WHERE messages.id = ? AND messages.project_id = ?`,
      request.params.messageId,
      item.id,
    );
    if (!report) throw new PublicError(404, "找不到该报告。");
    return { item, report };
  }
  const visibleReport = (report) => ({
    ...report,
    html: showReportCharts(report.html),
  });
  route("GET", "/projects/:id/reports/:messageId", async (request) =>
    visibleReport(ownedReport(request).report),
  );
  app.route({
    method: "PATCH",
    url: apiRoot + "/projects/:id/reports/:messageId",
    bodyLimit: 500000,
    async handler(request) {
      const { item, report } = ownedReport(request);
      if (request.body?.version !== report.version)
        throw new PublicError(409, "报告已有更新，请刷新后重新编辑。");
      const html = cleanReport(request.body?.html);
      if (html === report.html) return visibleReport(report);
      store.transaction(() => {
        store.run(
          "UPDATE reports SET html = ?, version = version + 1 WHERE message_id = ?",
          html,
          request.params.messageId,
        );
        store.run(
          "UPDATE projects SET updated = ? WHERE id = ?",
          Date.now(),
          item.id,
        );
      });
      return visibleReport({ html, version: report.version + 1 });
    },
  });
  route(
    "GET",
    "/projects/:id/reports/:messageId/download",
    async (request, reply) => {
      const { item, report } = ownedReport(request);
      const fileName = encodeDownloadName(item.name);
      return reply
        .type("text/html; charset=utf-8")
        .header(
          "Content-Disposition",
          "attachment; filename=report.html; filename*=UTF-8''" +
            fileName +
            ".html",
        )
        .send(reportDocument(report.html));
    },
  );
  function ownedPptDeck(request) {
    const item = ownedProject(request);
    const row = store.get(
      `SELECT ppt_decks.deck, ppt_decks.version FROM ppt_decks JOIN messages ON messages.id = ppt_decks.message_id
      WHERE messages.id = ? AND messages.project_id = ?`,
      request.params.messageId,
      item.id,
    );
    if (!row) throw new PublicError(404, "找不到该 PPT 演示文稿。");
    return { item, deck: JSON.parse(row.deck), version: row.version };
  }
  route("GET", "/projects/:id/ppt/:messageId", async (request) => {
    const { deck, version } = ownedPptDeck(request);
    return { deck, version };
  });
  app.route({
    method: "PATCH",
    url: apiRoot + "/projects/:id/ppt/:messageId",
    bodyLimit: 700000,
    async handler(request) {
      const { item, deck, version } = ownedPptDeck(request);
      if (request.body?.version !== version)
        throw new PublicError(409, "PPT 已有更新，请刷新后重新编辑。");
      const normalized = normalizeDeck(request.body?.deck);
      const serialized = JSON.stringify(normalized);
      if (serialized === JSON.stringify(deck)) return { deck, version };
      store.transaction(() => {
        store.run(
          "UPDATE ppt_decks SET deck = ?, version = version + 1 WHERE message_id = ?",
          serialized,
          request.params.messageId,
        );
        store.run(
          "UPDATE projects SET updated = ? WHERE id = ?",
          Date.now(),
          item.id,
        );
      });
      return { deck: normalized, version: version + 1 };
    },
  });
  route(
    "GET",
    "/projects/:id/ppt/:messageId/export",
    async (request, reply) => {
      const { item, deck } = ownedPptDeck(request);
      const format = request.query?.format === "pdf" ? "pdf" : "pptx";
      const baseName = (deck.title || item.name || "presentation")
        .trim()
        .slice(0, 80);
      const fileName = encodeDownloadName(baseName);
      if (format === "pdf") {
        const pdf = await exportDeckToPdf(deck);
        return reply
          .type("application/pdf")
          .header(
            "Content-Disposition",
            "attachment; filename=slides.pdf; filename*=UTF-8''" +
              fileName +
              ".pdf",
          )
          .send(pdf);
      }
      const pptx = await exportDeckToPptx(deck);
      return reply
        .type(
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        )
        .header(
          "Content-Disposition",
          "attachment; filename=slides.pptx; filename*=UTF-8''" +
            fileName +
            ".pptx",
        )
        .send(pptx);
    },
  );
  function ownedWordDoc(request) {
    const item = ownedProject(request);
    const row = store.get(
      `SELECT word_docs.doc, word_docs.version FROM word_docs JOIN messages ON messages.id = word_docs.message_id
      WHERE messages.id = ? AND messages.project_id = ?`,
      request.params.messageId,
      item.id,
    );
    if (!row) throw new PublicError(404, "找不到该 Word 文档。");
    return { item, doc: JSON.parse(row.doc), version: row.version };
  }
  route("GET", "/projects/:id/word/:messageId", async (request) => {
    const { doc, version } = ownedWordDoc(request);
    return { doc, version };
  });
  app.route({
    method: "PATCH",
    url: apiRoot + "/projects/:id/word/:messageId",
    bodyLimit: 800000,
    async handler(request) {
      const { item, doc, version } = ownedWordDoc(request);
      if (request.body?.version !== version)
        throw new PublicError(409, "Word 文档已有更新，请刷新后重新编辑。");
      const normalized = normalizeWordDoc(request.body?.doc);
      const serialized = JSON.stringify(normalized);
      if (serialized === JSON.stringify(doc)) return { doc, version };
      store.transaction(() => {
        store.run(
          "UPDATE word_docs SET doc = ?, version = version + 1 WHERE message_id = ?",
          serialized,
          request.params.messageId,
        );
        store.run(
          "UPDATE projects SET updated = ? WHERE id = ?",
          Date.now(),
          item.id,
        );
      });
      return { doc: normalized, version: version + 1 };
    },
  });
  route(
    "GET",
    "/projects/:id/word/:messageId/export",
    async (request, reply) => {
      const { item, doc } = ownedWordDoc(request);
      const format = request.query?.format === "pdf" ? "pdf" : "docx";
      const baseName = (doc.title || item.name || "document")
        .trim()
        .slice(0, 80);
      const fileName = encodeDownloadName(baseName);
      if (format === "pdf") {
        const pdf = await exportWordToPdf(doc);
        return reply
          .type("application/pdf")
          .header(
            "Content-Disposition",
            "attachment; filename=document.pdf; filename*=UTF-8''" +
              fileName +
              ".pdf",
          )
          .send(pdf);
      }
      const docx = await exportWordToDocx(doc);
      return reply
        .type(
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )
        .header(
          "Content-Disposition",
          "attachment; filename=document.docx; filename*=UTF-8''" +
            fileName +
            ".docx",
        )
        .send(docx);
    },
  );
  route(
    "POST",
    "/projects/:id/generated-files/:messageId/copy",
    async (request, reply) => {
      const source = ownedProject(request);
      const target = project(
        readTextField(request.body?.knowledgeId, "知识库", 64),
        source.user_id,
      );
      if (target.kind !== "knowledge")
        throw new PublicError(404, "知识库不存在。");
      limit("knowledge-upload:" + source.user_id, 60, 3600000);
      let title;
      let ext;
      let bytes;
      let extractedText;
      if (source.kind === "research") {
        const { report } = ownedReport(request);
        title = source.name;
        ext = ".html";
        bytes = Buffer.from(reportDocument(report.html));
        extractedText = knowledgeHtmlText(report.html);
      } else if (source.kind === "ppt") {
        const { deck } = ownedPptDeck(request);
        title = deck.title || source.name;
        ext = ".pptx";
        bytes = await exportDeckToPptx(deck);
      } else if (source.kind === "word") {
        const { doc } = ownedWordDoc(request);
        title = doc.title || source.name;
        ext = ".docx";
        bytes = await exportWordToDocx(doc);
      } else {
        throw new PublicError(404, "找不到可复制的生成文件。");
      }
      const baseName =
        title
          .replace(/[/\\\u0000-\u001f\u007f]/gu, "_")
          .trim()
          .slice(0, 150) || "生成文件";
      const node = await saveKnowledgeFile(target, {
        name: baseName + ext,
        ext,
        bytes,
        extractedText,
        parentId: request.body?.parentId,
        keepOnParseFailure: true,
      });
      return reply.code(201).send(node);
    },
  );
}
