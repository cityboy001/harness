import { createAgentQuestionSession } from "./agent-questions.mjs";
import { createAgentTrace } from "./agent-trace.mjs";
import { readArtifactSelection } from "./artifact-selection.mjs";
import { addUserContext, resolveChatAttachments } from "./attachments.mjs";
import { runDocumentGeneration } from "./document-generation.mjs";
import { GenerationTimeoutError } from "./generation.mjs";
import { runKnowledgeAgent } from "./knowledge-agent.mjs";
import { isDeepSeek, PublicError, retryModelCompletion, supportsImageInput, UnsupportedImageInputError } from "./models.mjs";
import { quickPptReply } from "./ppt.mjs";
import { readTextField } from "./request-fields.mjs";
import { quickResearchReply } from "./research.mjs";
import { deepSeekWebTools, readUserWebLinks } from "./web-research.mjs";
import { createWebsiteGenerator } from "./website-generation.mjs";
import { quickWordReply } from "./word.mjs";

function createGenerationPreview({ signal, preview, draftPreviews, item, messageId }) {
  const controller = new AbortController();
  const generationPreview = {
    signal: AbortSignal.any([signal, controller.signal]),
    draft: undefined,
    startPromise: undefined,
    manuallyClosed: false,
    async discard() {
      controller.abort();
      await generationPreview.startPromise;
      const active = draftPreviews.get(item.id);
      if (active?.key === "draft:" + messageId) {
        draftPreviews.delete(item.id);
        generationPreview.draft = active;
      }
      const draft = generationPreview.draft;
      if (draft) {
        await preview.delete(draft.key, () => [{ id: draft.id }]);
        generationPreview.draft = undefined;
      }
    },
  };
  return generationPreview;
}

export function registerGenerationRoutes({
  route, workspaceEvents, tasks, agentQuestions, isClosing, draftPreviews,
  attachmentParser, modelConfig, completeText, knowledgeBlobRoot, loadKnowledgeImage,
  knowledgeVectorStore, knowledgeEmbedder, knowledgeReranker, quota, ownedProject,
  projectChat, documentExists, savedDraft,
  config, log, store, preview, completion, testBrowser, openPlaywright,
  openWebWorkspace, prefix, id, project, revision, activeDraft,
  openProjectPreview, closeProjectPreview, startDraft,
}) {
  const generateWebsite = createWebsiteGenerator({
    config, log, store, preview, completion, testBrowser, openPlaywright,
    openWebWorkspace, prefix, id, project, revision, activeDraft,
    openProjectPreview, closeProjectPreview, startDraft,
  });
  route("POST", "/projects/:id/generate", async (request, reply) => {
    const item = ownedProject(request);
    const research = item.kind === "research";
    const ppt = item.kind === "ppt";
    const word = item.kind === "word";
    const knowledge = item.kind === "knowledge";
    const knowledgeDocumentId =
      knowledge && request.body?.documentId != null
        ? readTextField(request.body.documentId, "编辑文档", 64)
        : null;
    const knowledgeDocument =
      knowledgeDocumentId && documentExists(item.id, knowledgeDocumentId);
    if (knowledgeDocumentId && !knowledgeDocument) {
      throw new PublicError(404, "找不到可编辑的当前文档。");
    }
    const chat =
      knowledgeDocumentId ?? projectChat(item.id, request.body?.chatId);
    if (
      knowledge &&
      chat &&
      !knowledgeDocumentId &&
      documentExists(item.id, chat)
    ) {
      throw new PublicError(400, "文档对话需要指定当前文档。");
    }
    const resumeId =
      request.body?.resumeMessageId == null
        ? null
        : readTextField(request.body.resumeMessageId, "生成记录", 64);
    const resume =
      resumeId &&
      store.get(
        `SELECT m.*, r.base_revision, r.draft_id, r.draft_files, r.checkpoint FROM messages m JOIN generation_runs r ON r.message_id = m.id
      WHERE m.id = ? AND m.project_id = ? AND m.chat_id IS ?`,
        resumeId,
        item.id,
        chat,
      );
    if (resume?.state === "running")
      return reply.code(202).send({ id: resumeId });
    const checkpoint = resume?.checkpoint
      ? JSON.parse(resume.checkpoint)
      : undefined;
    const continuingWebAgent = Boolean(
      resumeId && checkpoint?.taskId === resumeId,
    );
    const resumableAnswer =
      continuingWebAgent &&
      resume.state === "complete" &&
      resume.result_type === "answer";
    if (
      resume &&
      !resumableAnswer &&
      (!["failed", "stopped"].includes(resume.state) ||
        (!continuingWebAgent && resume.draft_files == null))
    ) {
      throw new PublicError(409, "当前生成记录无法继续。");
    }
    const supplement =
      continuingWebAgent &&
      request.body?.prompt != null &&
      request.body.prompt !== resume.prompt
        ? readTextField(request.body.prompt, "补充需求", 6000)
        : undefined;
    if (
      resumeId &&
      (!resume || resume.base_revision !== item.active_revision)
    ) {
      throw new PublicError(409, "当前版本没有可继续的候选。");
    }
    const prompt = resume
      ? resume.prompt
      : readTextField(request.body?.prompt, "需求", 6000);
    const suppliedSelection = request.body?.artifactSelection;
    let artifactTarget;
    if (resume) {
      const saved = store.get(
        "SELECT json_extract(context, '$.artifactSelection') AS selection FROM agent_run_context WHERE message_id = ?",
        resumeId,
      );
      if (saved?.selection)
        artifactTarget = { reference: JSON.parse(saved.selection) };
    } else if (
      item.kind === "website" &&
      suppliedSelection?.kind === "website"
    ) {
      const artifactId = readTextField(suppliedSelection.artifactId, "引用版本", 64);
      const page = readTextField(suppliedSelection.page, "引用页面", 180);
      const text = readTextField(suppliedSelection.text, "网页选区", 12000);
      const candidate = savedDraft(item);
      const source =
        artifactId === item.active_revision
          ? revision(item)
          : candidate?.id === artifactId
            ? store.get(
                "SELECT draft_files AS files FROM generation_runs WHERE message_id = ?",
                candidate.message_id,
              )
            : undefined;
      if (
        !source ||
        !page.endsWith(".html") ||
        !store.listProjectFiles(source.files).includes(page)
      ) {
        throw new PublicError(409, "引用的网页版本已更新，请重新选择。");
      }
      artifactTarget = {
        reference: {
          kind: "website",
          artifactId,
          page,
          text,
          label: "网页 · " + page,
        },
      };
    } else {
      artifactTarget = readArtifactSelection(
        store,
        item,
        chat,
        suppliedSelection,
      );
    }
    const artifactSelection = artifactTarget?.reference;
    const hasDraftAttachments = Boolean(
      store.get(
        "SELECT id FROM chat_attachments WHERE project_id = ? AND chat_id IS ? AND message_id IS NULL AND state = 'ready' LIMIT 1",
        item.id,
        chat,
      ),
    );
    const quickReply =
      artifactSelection || hasDraftAttachments
        ? undefined
        : research
          ? quickResearchReply(prompt)
          : ppt
            ? quickPptReply(prompt)
            : word
              ? quickWordReply(prompt)
              : undefined;
    const modelId = resume
      ? resume.model_id
      : readTextField(request.body?.modelId ?? "platform", "模型", 64);
    if (item.kind !== "website" && modelId === "demo")
      throw new PublicError(
        400,
        research ? "请选择支持联网调研的模型。" : "请选择支持对话生成的模型。",
      );
    if (
      modelId === "demo" &&
      store.get(
        "SELECT id FROM chat_attachments WHERE project_id = ? AND chat_id IS ? AND message_id IS NULL AND image_mime IS NOT NULL LIMIT 1",
        item.id,
        chat,
      )
    )
      throw new PublicError(400, "请选择对话模型来处理这张图片。");
    const knowledgeFolderId =
      knowledge &&
      typeof request.body?.folderId === "string" &&
      request.body.folderId.trim()
        ? readTextField(request.body.folderId, "搜索目录", 64)
        : null;
    let knowledgeSelection = null;
    if (knowledge && request.body?.selection != null) {
      const value = request.body.selection;
      if (
        !knowledgeDocumentId ||
        !value ||
        typeof value.text !== "string" ||
        !value.text.trim() ||
        value.text.length > 12000 ||
        !["from", "to", "startBlock", "endBlock"].every(
          (key) => Number.isSafeInteger(value[key]) && value[key] >= 0,
        ) ||
        value.to <= value.from ||
        value.endBlock < value.startBlock
      ) {
        throw new PublicError(400, "选区引用无效，请重新选择文字。");
      }
      knowledgeSelection = {
        text: value.text,
        from: value.from,
        to: value.to,
        startBlock: value.startBlock,
        endBlock: value.endBlock,
      };
    }
    if (
      !resume &&
      store.get(
        "SELECT id FROM chat_attachments WHERE project_id = ? AND chat_id IS ? AND message_id IS NULL AND state IN ('uploading', 'parsing') LIMIT 1",
        item.id,
        chat,
      )
    ) {
      throw new PublicError(
        409,
        "当前对话有文件正在解析中，请等待解析完成后再发送。",
      );
    }
    const model = modelConfig(modelId, item.user_id);
    const { thinking = true, reasoningEffort } = request.body ?? {};
    if (typeof thinking !== "boolean")
      throw new PublicError(422, "思考模式必须为开启或关闭。");
    if (reasoningEffort !== undefined && !["low", "high", "max"].includes(reasoningEffort))
      throw new PublicError(422, "思考强度须为低、高或最高。");
    const websiteThinking = item.kind === "website" && isDeepSeek(model)
      ? { thinking, ...(thinking && { reasoningEffort: reasoningEffort ?? "low" }) }
      : undefined;
    const webKey = isDeepSeek(model) ? model.key : config.deepseekKey;
    const web = webKey ? deepSeekWebTools(webKey) : undefined;
    const search = config.searchWeb === undefined ? web?.search : config.searchWeb;
    const read = config.readResearchPage ?? web?.read;
    const messageId = resumeId ?? id();
    const startedAt = Date.now();
    const started = performance.now();
    const elapsed = () => Math.floor(performance.now() - started);
    store.transaction(() => {
      if (
        store.get(
          "SELECT id FROM messages WHERE project_id = ? AND state = 'running'",
          item.id,
        )
      )
        throw new PublicError(409, "这个项目正在生成，请等待当前请求完成。");
      if (tasks.size >= (config.generationConcurrency ?? 4))
        throw new PublicError(503, "生成任务较多，请稍后重试。");
      if (resume) {
        store.run(
          "UPDATE messages SET state = 'running', response = NULL, agent_events = NULL, agent_progress = ?, agent_started_at = ?, agent_elapsed_ms = NULL WHERE id = ?",
          continuingWebAgent ? "正在恢复建站任务…" : "正在继续修改候选…",
          startedAt,
          messageId,
        );
        store.run("UPDATE agent_run_context SET context = json_remove(context, '$.failure') WHERE message_id = ?", messageId);
        store.run(
          "UPDATE projects SET updated = ? WHERE id = ?",
          Date.now(),
          item.id,
        );
        return;
      }
      if (!quickReply && modelId === "platform") {
        quota(item.user_id + ":platform", config.dailyUser ?? 5);
        quota("platform:all", config.dailyGlobal ?? 100);
      } else if (!quickReply) {
        quota(
          item.user_id + ":" + (modelId === "demo" ? "demo" : "custom"),
          config.dailyCustom ?? 30,
        );
      }
      if (knowledgeDocumentId) {
        store.run(
          `INSERT INTO project_chats (id, project_id, title, created, document_id) VALUES (?, ?, '文档对话', ?, ?)
          ON CONFLICT(id) DO NOTHING`,
          chat,
          item.id,
          startedAt,
          knowledgeDocumentId,
        );
      }
      store.run(
        "INSERT INTO messages (id, project_id, chat_id, prompt, model_id, model_name, state, created, agent_started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        messageId,
        item.id,
        chat,
        prompt,
        modelId,
        model.name,
        "running",
        startedAt,
        startedAt,
      );
      if (!knowledge || knowledgeDocumentId) {
        // 将本轮待发送的已就绪附件绑定到该条用户消息，发送后从输入框清空
        store.run(
          "UPDATE chat_attachments SET message_id = ? WHERE project_id = ? AND chat_id IS ? AND message_id IS NULL AND state = 'ready'",
          messageId,
          item.id,
          chat,
        );
      }
      if (item.kind === "website") {
        store.run(
          "INSERT INTO generation_runs (message_id, base_revision, checkpoint) VALUES (?, ?, ?)",
          messageId,
          item.active_revision,
          modelId === "demo" ? null : JSON.stringify({ taskId: messageId }),
        );
      }
      if (chat)
        store.run(
          "UPDATE project_chats SET title = ? WHERE id = ? AND title IS NULL",
          [...prompt.replace(/\s+/gu, " ")].slice(0, 32).join(""),
          chat,
        );
      store.run(
        "UPDATE projects SET updated = ? WHERE id = ?",
        startedAt,
        item.id,
      );
    });
    const notify = () => workspaceEvents.notify(item.id, messageId, chat);
    notify();
    const attachedFiles =
      (knowledge && !knowledgeDocumentId) || modelId === "demo"
        ? []
        : store
            .all(
              "SELECT id, message_id, name, size, text, image_mime, batch, (image_bytes IS NOT NULL OR original_bytes IS NOT NULL) AS has_original FROM chat_attachments WHERE project_id = ? AND chat_id IS ? AND state = 'ready' ORDER BY created ASC, rowid ASC",
              item.id,
              chat,
            )
            .map((row) => ({
              ...row,
              currentTurn: row.message_id === messageId,
            }));
    const controller = new AbortController();
    const { signal } = controller;
    const askUser =
      modelId === "demo"
        ? undefined
        : createAgentQuestionSession({
            messageId,
            pending: agentQuestions,
            signal,
            notify,
            onWaiting: (waiting) =>
              setProgress(waiting ? "等待你的确认…" : "正在继续处理…"),
          });
    function setProgress(stage) {
      if (signal.aborted) return;
      store.run(
        "UPDATE messages SET agent_progress = ? WHERE id = ? AND state = 'running'",
        stage || null,
        messageId,
      );
      notify();
    }
    const task = (async () => {
      const events = [];
      function recordEvent(event) {
        if (signal.aborted) return;
        if (event.execution) {
          for (const previous of events) delete previous.execution;
          if (events.length >= 100) events.pop();
        }
        if (events.length >= 100) return;
        const index = events.push({ ...event, elapsedMs: elapsed() }) - 1;
        store.run(
          "UPDATE messages SET agent_events = ? WHERE id = ?",
          JSON.stringify(events),
          messageId,
        );
        notify();
        return (details) => {
          if (signal.aborted || !details) return;
          events[index].details = details.slice(0, 6000);
          store.run(
            "UPDATE messages SET agent_events = ? WHERE id = ?",
            JSON.stringify(events),
            messageId,
          );
          notify();
        };
      }
      const onActivity = (detail, decision, execution, toolCallId) =>
        recordEvent({
          kind: "activity",
          detail,
          decision: decision?.slice(0, 600),
          ...(execution && { execution }),
          ...(toolCallId && { toolCallId }),
        });
      const trace = createAgentTrace({
        store,
        messageId,
        notify,
        onActivity,
        onProgress: setProgress,
        context: {
          projectId: item.id,
          projectKind: item.kind,
          chatId: chat,
          modelId,
          prompt,
          documentId: knowledgeDocumentId,
          folderId: knowledgeFolderId,
          selection: knowledgeSelection,
          artifactSelection,
          webSearchAvailable: Boolean(search),
        },
      });
      const onReasoning = trace.onReasoning;
      const onToolEvent = trace.onToolEvent;
      const generationPreview = createGenerationPreview({
        signal, preview, draftPreviews, item, messageId,
      });
      const flushReasoning = trace.flush;
      let webPages = [];
      function withWebReadErrors(value) {
        const errors = webPages.filter(
          (page) =>
            page.error &&
            !(
              value?.includes(page.error) &&
              (!page.requestedUrl || value.includes(page.requestedUrl))
            ),
        );
        if (!errors.length) return value;
        const notes = errors.map(
          (page) =>
            "• " +
            (page.requestedUrl ? page.requestedUrl + "：" : "") +
            page.error,
        );
        return [value, "网页读取结果\n" + notes.join("\n")]
          .filter(Boolean)
          .join("\n\n");
      }
      try {
        const attachmentOptions = {
          store,
          parser: attachmentParser,
          signal,
          onOcr: () => setProgress("正在用 MinerU 识别图片…"),
          allowImageWithoutOcr: item.kind === "website",
        };
        const { attachments, images } = await resolveChatAttachments(
          attachedFiles,
          {
            ...attachmentOptions,
            nativeImages: supportsImageInput(model.model, model.imageInput),
          },
        );
        const userContext = {
          images,
          prompt,
          websiteSelection:
            artifactSelection?.kind === "website"
              ? artifactSelection
              : undefined,
          attachments: knowledgeDocumentId ? attachments : [],
        };
        let ocrFallback;
        async function completeWithUsage(selected, messages, maxTokens, options) {
          const { websiteHistory, ...requestOptions } = options ?? {};
          const result = await completion(selected, addUserContext(messages, userContext, { firstUser: websiteHistory }), maxTokens, {
            ...requestOptions,
            ...(websiteHistory && { contextDate: resume?.created ?? startedAt }),
          });
          const usage = result?.usage;
          const inputTokens = usage?.prompt_tokens;
          if (!signal.aborted && Number.isSafeInteger(inputTokens) && inputTokens >= 0) {
            const cacheHitTokens = usage.prompt_cache_hit_tokens;
            const cacheMissTokens = usage.prompt_cache_miss_tokens;
            const hasCacheUsage = isDeepSeek(selected) && Number.isSafeInteger(cacheHitTokens) && cacheHitTokens >= 0 &&
              Number.isSafeInteger(cacheMissTokens) && cacheMissTokens >= 0 && cacheHitTokens + cacheMissTokens === inputTokens;
            store.run("UPDATE messages SET context_usage = ? WHERE id = ? AND state = 'running'",
              JSON.stringify({ model: selected.model, inputTokens, ...(hasCacheUsage && { cacheHitTokens, cacheMissTokens }) }), messageId);
            notify();
          }
          return result;
        }
        const turnCompletion = async (
          selected,
          messages,
          maxTokens,
          options,
        ) => {
          if (websiteThinking) options = { ...options, ...websiteThinking };
          if (ocrFallback) await ocrFallback;
          try {
            return await completeWithUsage(selected, messages, maxTokens, options);
          } catch (error) {
            if (
              !(error instanceof UnsupportedImageInputError) ||
              !images.length ||
              model.imageInput === "native"
            )
              throw error;
            ocrFallback ??= resolveChatAttachments(
              attachedFiles.filter((file) => file.image_mime),
              {
                ...attachmentOptions,
                nativeImages: false,
              },
            ).then((result) => {
              userContext.images = [];
              userContext.attachments = [
                ...userContext.attachments,
                ...result.attachments,
              ];
            });
            await ocrFallback;
            return completeWithUsage(selected, messages, maxTokens, options);
          }
        };
        if (!quickReply && modelId !== "demo") {
          const linksInput = [prompt, checkpoint?.supplement, supplement]
            .filter(Boolean)
            .join("\n");
          webPages = await readUserWebLinks(linksInput, {
            read,
            askUser,
            signal,
            onToolEvent,
            onActivity(detail, host) {
              setProgress(detail + "…");
              return onActivity(detail, host);
            },
          });
        }
        if (knowledge) {
          setProgress("正在理解你的请求…");
          const recent = store
            .all(
              `SELECT substr(prompt, 1, 700) AS request, substr(response, 1, 900) AS answer FROM messages
            WHERE project_id = ? AND chat_id IS ? AND state = 'complete' ORDER BY created DESC, rowid DESC LIMIT 3`,
              item.id,
              chat,
            )
            .reverse();
          const answer = await runKnowledgeAgent({
            autoRoute: config.autoRoute ?? true,
            store,
            vectorStore: knowledgeVectorStore,
            embedder: knowledgeEmbedder,
            reranker: knowledgeReranker,
            loadImage: loadKnowledgeImage,
            projectId: item.id,
            folderId: knowledgeFolderId,
            documentId: knowledgeDocumentId,
            htmlDocument: Boolean(knowledgeDocument?.ext),
            blobRoot: knowledgeBlobRoot,
            selection: knowledgeSelection,
            newId: id,
            prompt,
            recent,
            signal,
            complete: completeText(model),
            completion: (messages, maxTokens, options) =>
              retryModelCompletion(
                turnCompletion,
                model,
                messages,
                maxTokens,
                options,
                (attempt, reason) => {
                  setProgress(`正在第 ${attempt} 次重试模型请求…`);
                  onActivity("重试模型请求", reason);
                },
              ),
            search,
            read,
            webPages,
            askUser,
            onReasoning,
            onToolEvent,
            onActivity,
            onProgress: (stage) => {
              setProgress(stage);
              recordEvent({ kind: "progress", detail: stage });
            },
          });
          signal.throwIfAborted();
          store.transaction(() => {
            store.run(
              "UPDATE messages SET state = 'complete', result_type = 'answer', response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
              withWebReadErrors(answer),
              elapsed(),
              messageId,
            );
            store.run(
              "UPDATE projects SET updated = ? WHERE id = ?",
              Date.now(),
              item.id,
            );
          });
          return;
        }
        if (research || ppt || word) {
          await runDocumentGeneration({
            item, store, chat, messageId, quickReply,
            referencedContent: artifactTarget?.content,
            fetchCodePage: config.fetchResearchCodePage,
            flushReasoning, withWebReadErrors, elapsed,
            options: {
              autoRoute: config.autoRoute ?? true,
              prompt, artifactSelection, attachments, search, read, webPages, askUser, signal,
              onProgress: setProgress, onActivity, onReasoning, onToolEvent,
              maxTokens: isDeepSeek(model)
                ? (config.deepseekMaxTokens ?? 64000)
                : (config.maxTokens ?? 10000),
              completion: (messages, maxTokens, options) =>
                retryModelCompletion(turnCompletion, model, messages, maxTokens, options),
            },
          });
          return;
        }
        await generateWebsite({
          item, chat, resume, checkpoint, continuingWebAgent, supplement, prompt,
          modelId, model, search, read, messageId, elapsed, notify, signal, askUser,
          setProgress, recordEvent, onActivity, trace, onReasoning, onToolEvent,
          generationPreview, flushReasoning, webPages, withWebReadErrors,
          attachments, turnCompletion,
          uploadedFiles: attachedFiles.filter(file => file.message_id && file.has_original),
          loadUploadedFile(attachmentId) {
            const source = store.get(
              "SELECT coalesce(image_bytes, original_bytes) AS bytes FROM chat_attachments WHERE id = ? AND project_id = ? AND chat_id IS ? AND state = 'ready' AND message_id IS NOT NULL",
              attachmentId, item.id, chat,
            )?.bytes;
            return source ? Buffer.from(source) : null;
          },
        });
      } catch (error) {
        flushReasoning();
        trace.fail(error);
        if (signal.aborted) {
          const closing = isClosing();
          store.run(
            "UPDATE messages SET state = ?, agent_progress = NULL, response = ?, agent_elapsed_ms = ? WHERE id = ?",
            closing ? "failed" : "stopped",
            closing
              ? knowledge
                ? "平台重启中断了回答，请重试。"
                : research
                  ? "平台重启中断了调研，请重试。"
                  : item.kind === "website"
                    ? "平台重启中断了生成。可继续原任务。"
                    : "平台重启中断了生成，请重试。"
              : "已停止生成。",
            elapsed(),
            messageId,
          );
          return;
        }
        const timedOut = error instanceof GenerationTimeoutError;
        const unexpected = !(error instanceof PublicError);
        let response = unexpected
          ? "生成遇到平台内部错误，请稍后重试。"
          : error.message;
        if (timedOut || unexpected) {
          const stage = store.get(
            "SELECT agent_progress FROM messages WHERE id = ?",
            messageId,
          )?.agent_progress;
          const candidate =
            item.kind === "website" &&
            Boolean(
              store.get(
                "SELECT draft_id FROM generation_runs WHERE message_id = ? AND draft_files IS NOT NULL",
                messageId,
              )?.draft_id,
            );
          if (stage) response += "\n中断时，" + stage;
          if (item.kind === "website" && modelId !== "demo")
            response += candidate
              ? "\n已保存未发布的候选预览。"
              : "\n可继续原建站任务。";
          const context = {
            project: item.id,
            messageId,
            stage,
            candidate,
            code: error.code,
            name: error.name,
          };
          if (timedOut) log.warn(context, "Generation timed out");
          else log.error(context, "Generation failed");
        }
        store.run(
          "UPDATE messages SET state = 'failed', response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
          withWebReadErrors(response),
          elapsed(),
          messageId,
        );
      } finally {
        trace.finish();
        notify();
        await generationPreview.discard();
      }
    })();
    tasks.set(messageId, { task, controller });
    task
      .finally(() => tasks.delete(messageId))
      .catch((error) =>
        log.error({ code: error.code }, "Could not finish task"),
      );
    return reply.code(202).send({ id: messageId });
  });
  route(
    "POST",
    "/projects/:id/messages/:messageId/questions/:questionId",
    async (request) => {
      const item = ownedProject(request);
      const row = store.get(
        "SELECT id, state FROM messages WHERE id = ? AND project_id = ?",
        request.params.messageId,
        item.id,
      );
      if (!row) throw new PublicError(404, "找不到该对话。");
      const pending = agentQuestions.get(row.id);
      if (
        row.state !== "running" ||
        pending?.view.id !== request.params.questionId
      ) {
        throw new PublicError(409, "这个问题已回答或不再等待回答。");
      }
      pending.answer(request.body);
      return { ok: true };
    },
  );
  route(
    "POST",
    "/projects/:id/messages/:messageId/stop",
    async (request, reply) => {
      const item = ownedProject(request);
      const row = store.get(
        "SELECT id, state, chat_id FROM messages WHERE project_id = ? AND id = ?",
        item.id,
        request.params.messageId,
      );
      if (!row) throw new PublicError(404, "找不到该条对话。");
      if (row.state !== "running") return { state: row.state };
      const job = tasks.get(row.id);
      if (!job) throw new PublicError(409, "这轮生成已结束，请刷新对话。");
      store.run(
        "UPDATE messages SET agent_progress = ? WHERE id = ?",
        "正在停止生成…",
        row.id,
      );
      workspaceEvents.notify(item.id, row.id, row.chat_id);
      job.controller.abort();
      return reply.code(202).send({ state: "running" });
    },
  );
}
