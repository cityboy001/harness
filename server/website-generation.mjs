import { imageSize } from "image-size";
import { demoCompletion } from "./demo.mjs";
import { maxScreenshotBytes } from "./generation-browser.mjs";
import { buildWebsite } from "./generation.mjs";
import { isDeepSeek, PublicError, retryModelCompletion, supportsImageInput } from "./models.mjs";
import { loadProjectMemory } from "./project-memory.mjs";
import { runWebAgent } from "./web-agent.mjs";

export function createWebsiteGenerator({
  config, log, store, preview, completion,
  openWebWorkspace, prefix, id, project, revision,
  openProjectPreview, closeProjectPreview, startDraft,
}) {
  return async function generateWebsite({
    item, chat, resume, checkpoint, continuingWebAgent, supplement, prompt,
    modelId, model, search, read, messageId, elapsed, notify, signal, askUser,
    setProgress, recordEvent, onActivity, trace, onReasoning, onToolEvent,
    generationPreview, flushReasoning, webPages, withWebReadErrors,
    attachments, turnCompletion,
  }) {
    const prior = item.active_revision ? revision(item) : undefined;
    const baseline = prior ? store.readRevisionFiles(prior) : undefined;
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
    if (modelId !== "demo") {
      const savedDraft = resume?.draft_files && !checkpoint?.workspaceOpened
        ? store.readDraftFiles(messageId, resume.draft_id, resume.draft_files) : undefined;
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
        initialFiles: savedDraft ?? baseline,
        checkpoint: continuingWebAgent ? checkpoint : undefined,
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
            options,
            (attempt, reason) =>
              onActivity("正在第 " + attempt + " 次重试模型请求…", reason),
          );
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
              savedDraft ?? baseline,
              options.reopen ? undefined : startingDatabase(),
              toolSignal,
              options,
            )),
        async publish(files, summary, toolSignal) {
          await generationPreview.discard();
          toolSignal.throwIfAborted();
          const active = project(item.id, item.user_id);
          if (active.active_revision !== item.active_revision)
            throw new PublicError(409, "项目版本已变化，请重新提交修改。");
          const next = id();
          setProgress("正在启用网站版本…");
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
        memory,
        vision,
      });
      flushReasoning();
      if (output.revision) return;
      signal.throwIfAborted();
      store.transaction(() => {
        store.run(
          "UPDATE messages SET state = 'complete', result_type = 'answer', response = ?, agent_progress = NULL, agent_elapsed_ms = ? WHERE id = ?",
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
    const output = await buildWebsite(model, prompt, baseline, demoCompletion, {
      signal,
      timeoutMs: config.generationTimeoutMs,
      maxTokens: config.maxTokens ?? 10000,
      onProgress(stage) {
        if (signal.aborted) return;
        setProgress(stage);
        if (stage) recordEvent({ kind: "progress", detail: stage });
      },
    });
    signal.throwIfAborted();
    flushReasoning();
    await generationPreview.discard();
    signal.throwIfAborted();
    if (!output.files) {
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
