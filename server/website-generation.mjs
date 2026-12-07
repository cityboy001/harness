import { join } from "node:path";
import { imageSize } from "image-size";
import { demoCompletion } from "./demo.mjs";
import { maxScreenshotBytes } from "./generation-browser.mjs";
import { buildWebsite } from "./generation.mjs";
import { isDeepSeek, PublicError, retryModelCompletion, supportsImageInput } from "./models.mjs";
import { inspectPreviewData } from "./preview-data.mjs";
import { loadProjectMemory } from "./project-memory.mjs";
import { isAgentMaterialPath, maxWorkspaceFileBytes, WorkspaceSizeError, workspaceSnapshotBytes } from "./project-files.mjs";
import { runWebAgent } from "./web-agent.mjs";
import { workspaceSourceDigest } from "./workspace-source.mjs";

export function createWebsiteGenerator({
  config, log, store, preview, completion, testBrowser, openPlaywright,
  openWebWorkspace, prefix, id, project, revision, activeDraft,
  openProjectPreview, closeProjectPreview, startDraft,
}) {
  return async function generateWebsite({
    item, chat, resume, checkpoint, continuingWebAgent, supplement, prompt,
    modelId, model, search, read, messageId, elapsed, notify, signal, askUser,
    setProgress, recordEvent, onActivity, trace, onReasoning, onToolEvent,
    generationPreview, flushReasoning, webPages, withWebReadErrors,
    attachments, turnCompletion, uploadedFiles, loadUploadedFile,
  }) {
    const prior = item.active_revision ? revision(item) : undefined;
    const baseline = prior ? store.readRevisionFiles(prior) : undefined;
    let previewDatabase;
    function sandboxContext(context) {
      if (!prior) return context;
      if (previewDatabase === undefined) {
        if (project(item.id, item.user_id).active_revision !== prior.id) {
          throw new PublicError(409, "项目版本已变化，请重新提交修改。");
        }
        previewDatabase = preview.snapshotDatabase(prior.id);
      }
      return { ...context, database: previewDatabase };
    }
    const previousAttempt = resume
      ? { state: resume.state, response: resume.response }
      : modelId === "demo"
        ? undefined
        : store.get(
            `
      SELECT state, substr(response, 1, 1200) AS response FROM messages
      WHERE project_id = ? AND chat_id IS ? AND prompt = ? AND state IN ('failed', 'stopped')
      ORDER BY created DESC LIMIT 1`,
            item.id,
            chat,
            prompt,
          );
    if (modelId !== "demo") setProgress("正在整理项目上下文…");
    const memory =
      modelId === "demo"
        ? undefined
        : await loadProjectMemory(
            store,
            item.id,
            model,
            completion,
            (error) => {
              log.warn(
                { project: item.id, name: error.name, code: error.code },
                "Could not update project memory",
              );
            },
            signal,
            chat,
          );
    signal.throwIfAborted();
    if (modelId !== "demo" && (!resume || continuingWebAgent)) {
      const materials = Object.keys(baseline ?? {}).some(isAgentMaterialPath)
        ? undefined : store.readAgentMaterials(item.id);
      let testDatabase;
      function startingDatabase() {
        if (!prior) return undefined;
        if (testDatabase === undefined) {
          if (project(item.id, item.user_id).active_revision !== prior.id) {
            throw new PublicError(409, "项目版本已变化，请重新提交修改。");
          }
          testDatabase = preview.snapshotDatabase(prior.id);
        }
        return testDatabase;
      }
      const artifactUrl = (artifactId) =>
        prefix +
        "/api/projects/" +
        item.id +
        "/messages/" +
        messageId +
        "/artifacts/" +
        artifactId;
      const vision = supportsImageInput(model.model, model.imageInput);
      const output = await runWebAgent({
        taskId: messageId,
        baseRevision: item.active_revision,
        prompt,
        supplement,
        files: baseline,
        checkpoint,
        materials,
        saveMaterials(changes) {
          store.transaction(() => {
            const current = new Map(store.readAgentMaterials(item.id).map(entry => [entry.path, entry]));
            for (const change of changes) {
              const fingerprint = current.get(change.path)?.fingerprint ?? null;
              if (fingerprint !== change.before && fingerprint !== change.fingerprint) {
                throw new PublicError(409, "资料 " + change.path + " 已被另一轮更新。请在新一轮读取最新文件后再修改。");
              }
              if (change.content === null) current.delete(change.path);
              else current.set(change.path, change);
            }
            const bytes = workspaceSnapshotBytes(Object.fromEntries([...current].map(([path, entry]) => [path, entry.content])));
            if (bytes > maxWorkspaceFileBytes) {
              throw new PublicError(422, new WorkspaceSizeError(bytes).message + "请清理 agent-materials 后再保存。");
            }
            for (const { path, content, fingerprint } of changes) {
              if (content === null) store.run("DELETE FROM project_agent_materials WHERE project_id = ? AND path = ?", item.id, path);
              else store.run(`INSERT INTO project_agent_materials VALUES (?, ?, ?, ?)
                ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, fingerprint = excluded.fingerprint`,
                item.id, path, content, fingerprint);
            }
          });
        },
        fullHistory: store.all(
          "SELECT messages FROM web_agent_history WHERE message_id = ? ORDER BY sequence",
          messageId,
        ).flatMap(({ messages }) => JSON.parse(messages)),
        appendHistory(messages) {
          store.run(
            "INSERT INTO web_agent_history SELECT ?, coalesce(max(sequence), 0) + 1, ? FROM web_agent_history WHERE message_id = ?",
            messageId,
            JSON.stringify(messages),
            messageId,
          );
        },
        signal,
        timeoutMs: config.generationTimeoutMs,
        maxTokens: isDeepSeek(model)
          ? (config.deepseekMaxTokens ?? 64000)
          : (config.maxTokens ?? 10000),
        complete(messages, maxTokens, options) {
          setProgress("正在等待建站模型…");
          return retryModelCompletion(
            turnCompletion,
            model,
            messages,
            maxTokens,
            { ...options, websiteHistory: true },
            (attempt, reason) =>
              onActivity("正在第 " + attempt + " 次重试模型请求…", reason),
          );
        },
        reviewProgress(messages, toolSignal) {
          setProgress("正在检查建站任务进展…");
          return retryModelCompletion(completion, model, messages, 800, {
            signal: toolSignal,
            thinking: false,
          });
        },
        reviewScreenshot: vision ? (messages, toolSignal) => {
          setProgress("正在读取浏览器截图…");
          return retryModelCompletion(completion, model, messages, 2048, {
            signal: toolSignal,
            stream: true,
          });
        } : undefined,
        openWorkspace:
          openWebWorkspace &&
          ((toolSignal, options) =>
            openWebWorkspace(
              messageId,
              materials?.length && !options.reopen
                ? { ...baseline, ...Object.fromEntries(materials.map(({ path, content }) => [path, content])) }
                : baseline,
              options.reopen ? undefined : startingDatabase(),
              toolSignal,
              options,
            )),
        verifyBrowser:
          testBrowser &&
          ((files, actions, toolSignal, context) => {
            const stage = "正在验收网站快照…";
            setProgress(stage);
            recordEvent({ kind: "progress", detail: stage });
            return testBrowser(files, actions, toolSignal, {
              ...context,
              database:
                context.database === undefined
                  ? startingDatabase()
                  : context.database,
            });
          }),
        async publish(files, summary, toolSignal) {
          await generationPreview.discard();
          toolSignal.throwIfAborted();
          const active = project(item.id, item.user_id);
          if (active.active_revision !== item.active_revision)
            throw new PublicError(409, "项目版本已变化，请重新提交修改。");
          const next = id();
          setProgress("正在启用验收后的版本…");
          await preview.activate(
            active,
            next,
            files,
            () =>
              store.transaction(() => {
                toolSignal.throwIfAborted();
                if (
                  project(item.id, item.user_id).active_revision !==
                  item.active_revision
                ) {
                  throw new PublicError(
                    409,
                    "项目版本已变化，请重新提交修改。",
                  );
                }
                store.insertRevision(next, item.id, (prior?.version ?? 0) + 1, files);
                store.run(
                  "UPDATE projects SET active_revision = ?, updated = ? WHERE id = ?",
                  next,
                  Date.now(),
                  item.id,
                );
                store.run(
                  "UPDATE messages SET state = 'complete', result_type = 'revision', response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
                  withWebReadErrors(summary),
                  elapsed(),
                  messageId,
                );
                store.run(
                  "DELETE FROM generation_runs WHERE message_id = ?",
                  messageId,
                );
              }),
            toolSignal,
            !generationPreview.manuallyClosed,
          );
          return next;
        },
        saveCheckpoint(value) {
          store.run(
            "UPDATE generation_runs SET checkpoint = ? WHERE message_id = ?",
            JSON.stringify(value),
            messageId,
          );
        },
        onUsage: trace.onWebAgentUsage,
        onPlan(mode, plan) {
          onActivity(plan.length ? "建站任务计划" : "直接执行", undefined, {
            mode,
            steps: plan.map((step) => step.task),
            completed: plan.filter((step) => step.status === "completed")
              .length,
            stepDetails: plan.map(({ id, condition, status, result }) => ({
              id,
              condition,
              status,
              result,
            })),
          });
        },
        async controlPreview(action, snapshot, toolSignal) {
          toolSignal.throwIfAborted();
          const current = project(item.id, item.user_id);
          if (action === "close") await closeProjectPreview(current);
          else if (!snapshot.changed) {
            if (!current.active_revision)
              throw new PublicError(409, "没有可查看的候选预览。");
            await openProjectPreview(current, false, toolSignal);
          } else {
            if (
              !snapshot.files["index.html"] ||
              !snapshot.files["server.js"]
            )
              throw new PublicError(
                422,
                "工作区尚未包含可预览的首页和后端。",
              );
            const draftId = id();
            const saved = { id: draftId, message_id: messageId,
              files: store.saveDraftFiles(messageId, draftId, snapshot.files) };
            if (current.active_revision) await preview.stop(current.id);
            generationPreview.draft = await startDraft(current, saved, toolSignal, {
              replaceOther: true,
            });
          }
          generationPreview.manuallyClosed = action === "close";
          notify();
          onActivity(action === "open" ? "已打开预览" : "已关闭预览");
          return {
            status: "passed",
            preview: action === "open" ? "running" : "stopped",
            version: snapshot?.changed
              ? "draft"
              : current.active_revision
                ? "published"
                : null,
          };
        },
        saveArtifacts(artifacts) {
          return store.transaction(() => {
            const budget = 8 * 1024 * 1024;
            let { total } = store.get(
              "SELECT coalesce(sum(size), 0) AS total FROM web_agent_artifacts WHERE message_id = ?",
              messageId,
            );
            return artifacts.map(({ path, data }) => {
              const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "base64");
              if (!/^screenshots\/browser-[a-f0-9-]+-\d+\.jpg$/i.test(path) || bytes.length > maxScreenshotBytes) {
                throw new PublicError(422, "浏览器截图格式或大小无效。");
              }
              total += bytes.length;
              if (total > budget) throw new PublicError(422, "任务截图达到 8 MiB 上限。");
              let info;
              try { info = imageSize(bytes); }
              catch { throw new PublicError(422, "无法解码浏览器截图。"); }
              if (info.type !== "jpg" || !info.width || !info.height) throw new PublicError(422, "浏览器截图格式无效。");
              const artifactId = id();
              const mime = "image/jpeg";
              store.run("INSERT INTO web_agent_artifacts VALUES (?, ?, ?, ?, ?, ?)",
                artifactId, messageId, path, mime, bytes, bytes.length);
              return { id: artifactId, path, mime, size: bytes.length, url: artifactUrl(artifactId), data };
            });
          });
        },
        onToolEvent,
        onReasoning,
        onCommentary: (detail) => recordEvent({ kind: "commentary", detail }),
        askUser,
        search,
        readWebPage: read,
        webPages,
        attachments,
        uploadedFiles,
        loadUploadedFile,
        memory,
        vision,
      });
      flushReasoning();
      if (output.revision) return;
      signal.throwIfAborted();
      store.transaction(() => {
        store.run(
          "UPDATE messages SET state = ?, result_type = ?, response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
          output.paused ? "stopped" : "complete",
          output.paused ? null : "answer",
          withWebReadErrors(output.summary),
          elapsed(),
          messageId,
        );
        if (!output.resumable)
          store.run(
            "DELETE FROM generation_runs WHERE message_id = ?",
            messageId,
          );
      });
      return;
    }
    const draftFiles = resume?.draft_files ? store.readDraftFiles(messageId, resume.draft_id, resume.draft_files) : undefined;
    const before = draftFiles ?? baseline;
    let candidateDigest = draftFiles ? workspaceSourceDigest(draftFiles) : undefined;
    const context = previousAttempt?.response
      ? "\n\n上次执行结果（供参考）：" +
        previousAttempt.response.slice(0, 1200)
      : "";
    const request =
      prompt +
      (draftFiles
        ? "\n\n当前文件是上次保存的未发布候选，已登记为本轮候选。继续完成原需求；若已完成修改，直接用 run_playwright 的 checks 重新验收，无需重复保存。验收通过后系统自动交付。"
        : "") +
      context;
    let modelTurns = 0;
    const provider =
      modelId === "demo"
        ? demoCompletion
        : (model, messages, maxTokens, options) => {
            const stage =
              ++modelTurns === 1
                ? "正在等待模型返回首个结果…"
                : "正在等待模型返回下一步结果…";
            setProgress(stage);
            if (modelTurns === 1)
              recordEvent({ kind: "progress", detail: stage });
            return retryModelCompletion(
              turnCompletion,
              model,
              messages,
              maxTokens,
              options,
              (attempt, reason) => {
                const detail = `正在第 ${attempt} 次重试模型请求…`;
                setProgress(detail);
                onActivity(detail, reason);
              },
            );
          };
    const output = await buildWebsite(
      model,
      request,
      before,
      provider,
      {
        autoRoute: config.autoRoute ?? true,
        memory,
        attachments,
        signal,
        timeoutMs: config.generationTimeoutMs,
        react: true,
        search,
        readWebPage: read,
        webPages,
        askUser,
        testBrowser:
          testBrowser &&
          ((files, actions, toolSignal, context) =>
            testBrowser(
              files,
              actions,
              toolSignal,
              sandboxContext(context),
            )),
        openPlaywright:
          openPlaywright &&
          ((files, context, toolSignal) =>
            openPlaywright(files, sandboxContext(context), toolSignal)),
        requireBrowser: Boolean(testBrowser) && modelId !== "demo",
        checkpoint: resume?.checkpoint
          ? JSON.parse(resume.checkpoint)
          : undefined,
        onCheckpoint(value) {
          signal.throwIfAborted();
          store.run(
            "UPDATE generation_runs SET checkpoint = ? WHERE message_id = ?",
            JSON.stringify(value),
            messageId,
          );
        },
        resumeDraft: Boolean(draftFiles),
        comparisonFiles: baseline ?? null,
        async readPreviewData(args, toolSignal) {
          await generationPreview.startPromise;
          toolSignal.throwIfAborted();
          const current = project(item.id, item.user_id);
          const draft = activeDraft(current);
          const data = inspectPreviewData(
            join(config.data, "previews"),
            draft?.id ?? current.active_revision,
            args,
          );
          return { ...data, version: draft ? "draft" : "published" };
        },
        async controlPreview(action, useDraft, toolSignal) {
          await generationPreview.startPromise;
          toolSignal.throwIfAborted();
          const current = project(item.id, item.user_id);
          const view =
            action === "open"
              ? await openProjectPreview(current, useDraft, toolSignal)
              : await closeProjectPreview(current);
          generationPreview.manuallyClosed = action === "close";
          return {
            status: view.draftRevision ? "running" : view.preview,
            version: view.draftRevision
              ? "draft"
              : view.revision
                ? "published"
                : null,
          };
        },
        onCandidate(files) {
          if (generationPreview.signal.aborted) return;
          const digest = workspaceSourceDigest(files);
          if (digest !== candidateDigest) {
            store.saveDraftFiles(messageId, id(), files);
            candidateDigest = digest;
          }
          notify();
          if (
            generationPreview.manuallyClosed ||
            item.active_revision ||
            generationPreview.startPromise ||
            activeDraft(item)
          )
            return;
          const saved = store.get(
            "SELECT message_id, draft_id AS id, draft_files AS files FROM generation_runs WHERE message_id = ?",
            messageId,
          );
          generationPreview.startPromise = startDraft(item, saved, generationPreview.signal)
            .then((value) => {
              generationPreview.draft = value;
            })
            .catch((error) => {
              if (!(error instanceof PublicError) && !generationPreview.signal.aborted)
                log.warn(
                  { name: error.name },
                  "Could not start draft preview",
                );
            })
            .finally(() => {
              if (!generationPreview.draft) generationPreview.startPromise = undefined;
            });
        },
        maxTokens: isDeepSeek(model)
          ? (config.deepseekMaxTokens ?? 64000)
          : (config.maxTokens ?? 10000),
        onProgress(stage) {
          if (signal.aborted) return;
          setProgress(stage);
          if (stage)
            return recordEvent({ kind: "progress", detail: stage });
        },
        onActivity({ detail, decision, execution }) {
          return onActivity(detail, decision, execution);
        },
        onReasoning,
        onToolEvent,
      },
    );
    signal.throwIfAborted();
    flushReasoning();
    await generationPreview.discard();
    signal.throwIfAborted();
    if (!output.files) {
      const saved = store.get(
        "SELECT draft_id FROM generation_runs WHERE message_id = ?",
        messageId,
      );
      if (saved?.draft_id)
        throw new PublicError(
          422,
          "本轮未提交已验证的版本，已保留候选。\n\n" + output.summary,
        );
      store.transaction(() => {
        store.run(
          "UPDATE messages SET state = 'complete', result_type = 'answer', response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
          withWebReadErrors(output.summary),
          elapsed(),
          messageId,
        );
        store.run(
          "DELETE FROM generation_runs WHERE message_id = ?",
          messageId,
        );
      });
      return;
    }
    const active = project(item.id, item.user_id);
    if (active.active_revision !== item.active_revision)
      throw new PublicError(409, "项目版本已变化，请重新提交修改。");
    const next = id();
    if (modelId !== "demo") setProgress("正在启用验收后的版本…");
    await preview.activate(
      active,
      next,
      output.files,
      () =>
        store.transaction(() => {
          signal.throwIfAborted();
          if (
            project(item.id, item.user_id).active_revision !==
            item.active_revision
          ) {
            throw new PublicError(409, "项目版本已变化，请重新提交修改。");
          }
          store.insertRevision(next, item.id, (prior?.version ?? 0) + 1, output.files);
          store.run(
            "UPDATE projects SET active_revision = ?, updated = ? WHERE id = ?",
            next,
            Date.now(),
            item.id,
          );
          store.run(
            "UPDATE messages SET state = 'complete', result_type = 'revision', response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
            withWebReadErrors(output.summary),
            elapsed(),
            messageId,
          );
          store.run(
            "DELETE FROM generation_runs WHERE message_id = ?",
            messageId,
          );
        }),
      signal,
      !generationPreview.manuallyClosed,
    );
  };
}
