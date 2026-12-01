import { chooseMode, createPlan, planTools } from './agent-plan.mjs';
import { createAgent, createMiddleware, ToolInvocationError } from 'langchain';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { DynamicStructuredTool, ToolInputParsingException } from '@langchain/core/tools';
import { traceAgentTool } from './agent-trace.mjs';
import { askUserDefinition, askUserInstructions, makeAskUserHandler } from './agent-questions.mjs';

import { ModelOutputLimitError, PublicError, toolArgumentLimit } from './models.mjs';

export class AgentSegmentLimit extends PublicError {}

const bytes = value => Buffer.byteLength(value, 'utf8');

function toProviderMessage(message, toolImages) {
  const content = message.text;
  switch (message.getType()) {
    case 'system': return { role: 'system', content };
    case 'human': return { role: 'user', content };
    case 'tool': {
      const images = toolImages.get(message.tool_call_id);
      if (!images?.length) return { role: 'tool', content, tool_call_id: message.tool_call_id };
      return { role: 'tool', content: [{ type: 'text', text: content }, ...images.map(({ mimeType, data }) => ({
        type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}`, detail: 'high' }
      }))], tool_call_id: message.tool_call_id };
    }
    case 'ai': return { role: 'assistant', content, ...message.additional_kwargs };
    default: throw new Error('Unexpected LangChain message type: ' + message.getType());
  }
}

function takeToolImages(message) {
  if (message?.getType?.() !== 'tool' || typeof message.content !== 'string') return [];
  let value;
  try { value = JSON.parse(message.content); } catch { return []; }
  if (!Array.isArray(value?._modelImages)) return [];
  const images = value._modelImages.filter((image) => image &&
    ['image/jpeg', 'image/png', 'image/webp'].includes(image.mimeType) &&
    typeof image.data === 'string' && image.data.length <= 2_800_000 && /^[a-z\d+/]+={0,2}$/i.test(image.data));
  delete value._modelImages;
  if (images.length !== value.screenshots?.length) value.visualEvidenceError = '部分截图无法附加到模型输入。';
  message.content = JSON.stringify(value);
  return images;
}

class BuilderChatModel extends BaseChatModel {
  constructor(complete, toolImages) {
    super({ maxRetries: 0 });
    this.complete = complete;
    this.toolImages = toolImages;
  }

  _llmType() { return 'website-builder-deepseek'; }

  // The existing provider adapter sends the original tool schemas with each request.
  bindTools() { return this; }

  async _generate(messages) {
    const message = await this.complete(messages.map((item) => toProviderMessage(item, this.toolImages)));
    return { generations: [{ text: message.text, message }] };
  }
}

export async function runReAct({ messages, definitions, handlers, completion, signal, maxTokens, maxToolTurns,
  savedPlan, recheckCandidate = false, onPlanCheckpoint, autoRoute = false, routingPrompt, activity, thinking = true, askUser, onReasoning, onToolEvent, progress, finishInstructions, finalize, correction, recoverVerifiedDraft, finishAfterTools,
  budget = { remaining: maxTokens }, readReserve = Math.min(8000, Math.floor(maxTokens / 4)) }) {
  let questionCalls = 0;
  if (askUser) {
    definitions = [...definitions, askUserDefinition];
    const ask = makeAskUserHandler(askUser, signal);
    handlers = new Map([...handlers, ['ask_user', async args => {
      const answer = await ask(args);
      questionCalls++;
      return answer;
    }]]);
  }
  const hybrid = Boolean(savedPlan) || autoRoute && await chooseMode({ completion, signal, budget, prompt: routingPrompt, context: messages.slice(1).map(({ content }) => content.slice(0, 1600)).slice(-4), definitions, activity });
  const plan = hybrid ? createPlan(activity, savedPlan, onPlanCheckpoint) : null;
  if (plan?.done && recheckCandidate) plan.reopen();
  if (plan) {
    definitions = [...definitions, ...planTools];
    handlers = new Map([...handlers,
      ['update_plan', args => JSON.stringify(plan.update(args, stalled))],
      ['complete_plan_step', args => JSON.stringify(plan.complete(args))]
    ]);
  }
  const isControl = name => planTools.some(tool => tool.function.name === name);
  let stallGrace = false;
  let hybridProgress = 0;
  const totalProgress = () => plan ? hybridProgress : progress() + questionCalls;
  let turns = 0;
  let stalled = 0;
  let toolProgress;
  let finishReason;
  let finishOnly = false;
  let forceFinish = false;
  let result;
  const corrected = new Set();
  const toolErrors = new Map();
  const toolArguments = new Map();
  const seenCallIds = new Set();
  const schemas = new Map(definitions.map(({ function: tool }) => [tool.name, tool.parameters]));
  let toolQueue = Promise.resolve();
  const toolImages = new Map();

  const model = new BuilderChatModel(async history => {
    signal.throwIfAborted();
    if (budget.remaining < 128) throw new ModelOutputLimitError();
    if (toolProgress !== undefined) stalled = totalProgress() === toolProgress ? stalled + 1 : 0;
    finishReason = forceFinish ? '需要更正最终回复' : budget.remaining <= readReserve ? '仅剩收尾预算'
      : (stalled >= 2 && !(plan && (stallGrace ? stalled < 4 : plan.canRevise))) ? '连续工具调用没有进展'
      : turns >= maxToolTurns + Number(corrected.has('browser')) ? '工具轮次已用完' : undefined;
    finishOnly = Boolean(finishReason);
    if (finishOnly && definitions.length) history.push({ role: 'system', content: finishInstructions });
    if (plan) {
      if (stalled >= 2) stallGrace = true;
      if (!stalled) stallGrace = false;
      history[0] = { ...history[0], content: history[0].content + '\n' + plan.context(stalled) };
      if (finishOnly && !plan.done) {
        if (!forceFinish && (budget.remaining <= readReserve || turns >= maxToolTurns + Number(corrected.has('browser')))) {
          throw new AgentSegmentLimit(422, finishReason);
        }
        throw new PublicError(422, finishReason + '，计划未完成。');
      }
    }
    const laterTurn = turns++ > 0;
    let streamingReasoning = false;
    const reportReasoning = chunk => {
      if (!chunk) return;
      onReasoning?.((laterTurn && !streamingReasoning ? '\n\n' : '') + chunk);
      streamingReasoning = true;
    };
    let response;
    try {
      response = await completion(history, budget.remaining, {
        tools: definitions.length ? definitions : undefined,
        toolChoice: finishOnly && definitions.length ? 'none' : undefined,
        thinking, stream: true, signal, onReasoning: reportReasoning
      });
    } catch (error) {
      if (error instanceof ModelOutputLimitError) {
        budget.remaining = Math.max(0, budget.remaining - (error.completionTokens ?? budget.remaining));
      }
      throw error;
    }
    signal.throwIfAborted();
    const message = typeof response === 'string' ? { content: response } : response?.message;
    if (!message) throw new PublicError(422, '模型没有返回有效的修改结果。');
    if (!streamingReasoning && typeof message.reasoning_content === 'string') reportReasoning(message.reasoning_content);
    const used = response.usage?.completion_tokens;
    const cost = Number.isSafeInteger(used) && used > 0 ? used : Math.ceil(bytes(JSON.stringify(message)) / 3);
    budget.remaining = Math.max(0, budget.remaining - cost);

    const calls = message.tool_calls ?? [];
    if (!Array.isArray(calls) ||
        new Set(calls.map(call => call?.id)).size !== calls.length ||
        calls.some(call => typeof call?.id !== 'string' || !call.id || !schemas.has(call.function?.name))) {
      throw new PublicError(422, '模型请求了无效的工具操作。');
    }
    if (finishOnly && calls.length) throw new PublicError(422, '模型在结束读文件和测试后仍未提交有效修改，请重试。');
    toolErrors.clear();
    toolProgress = calls.some(call => !isControl(call.function.name)) ? totalProgress() : undefined;
    const additional = { ...(message.reasoning_content !== undefined && { reasoning_content: message.reasoning_content }) };
    const parsed = [];
    if (calls.length) {
      additional.tool_calls = calls.map(call => {
        // 有些兼容服务跨轮复用 call_0；保持首个 ID，后续调用分配唯一 ID，避免消息被合并。
        let id = call.id;
        let suffix = 0;
        while (seenCallIds.has(id)) id = `${call.id}__${turns}_${++suffix}`;
        seenCallIds.add(id);
        if (id !== call.id) call = { ...call, id };
        const { name, arguments: raw } = call.function;
        toolArguments.set(call.id, typeof raw === 'string' ? raw : JSON.stringify(raw));
        let payload = raw;
        let args;
        if (call.argumentOverflow || (typeof raw === 'string' && bytes(raw) > toolArgumentLimit(name))) {
          toolErrors.set(call.id, '工具参数超过大小上限，本次调用未执行。请缩小参数后再提交。' +
            (name === 'submit_patch' ? '请用局部 edits 减小补丁大小。'
              : '修改文件时使用局部 edits，或分批调用 stage_changes 并传入上次保存的候选 ID。'));
        } else {
          try { args = JSON.parse(payload); } catch {
            // Recover only an extra closing brace after a complete stage_changes object.
            if (name === 'stage_changes' && typeof raw === 'string' && raw.trimEnd().endsWith('}')) {
              const trimmed = raw.trimEnd().slice(0, -1);
              try {
                args = JSON.parse(trimmed);
                payload = trimmed;
              } catch { /* Return the normal argument error. */ }
            }
          }
          if (!args || typeof args !== 'object' || Array.isArray(args)) toolErrors.set(call.id, name === 'stage_changes'
            ? 'stage_changes 参数必须是一个完整的 JSON 对象。请检查引号、换行转义和括号。'
            : '工具参数必须是有效的 JSON 对象。');
          else {
            const schema = schemas.get(name);
            for (const [key, field] of Object.entries(schema?.properties ?? {})) {
              if (Array.isArray(args[key]) && Number.isInteger(field.maxItems) && args[key].length > field.maxItems) {
                toolErrors.set(call.id, `${name}.${key} 本次有 ${args[key].length} 条，单次最多 ${field.maxItems} 条；本次调用未执行。请减少条目后重试。`);
              }
            }
            if (schema?.additionalProperties === false && schema.properties && !schema.patternProperties) {
              const unknown = Object.keys(args).filter(key => !Object.hasOwn(schema.properties, key));
              if (unknown.length) toolErrors.set(call.id,
                `${name} 不支持参数 ${unknown.join('、').slice(0, 180)}。可用参数：${Object.keys(schema.properties).join('、')}。请修正后重试。`);
            }
          }
        }
        parsed.push({ id: call.id, name, args: toolErrors.has(call.id) ? {} : args, type: 'tool_call' });
        return { id: call.id, type: 'function', function: { name, arguments: toolErrors.has(call.id) ? '{}' : payload } };
      });
    }
    return new AIMessage({ content: typeof message.content === 'string' ? message.content : '',
      additional_kwargs: additional, tool_calls: parsed });
  }, toolImages);

  const middleware = createMiddleware({
    name: 'BuilderDelivery',
    ...(finishAfterTools && { beforeModel: {
      canJumpTo: ['end'],
      async hook() {
        signal.throwIfAborted();
        if (plan && !plan.done) return;
        const delivery = await finishAfterTools();
        if (!delivery) return;
        result = delivery;
        return { jumpTo: 'end' };
      }
    } }),
    wrapToolCall(request, handler) {
      // Candidate and preview tools share mutable project state. Execute a batch in model order.
      const pending = toolQueue.then(() => traceAgentTool({ name: request.toolCall.name,
        arguments: toolArguments.get(request.toolCall.id) ?? JSON.stringify(request.toolCall.args), signal, onToolEvent }, async () => {
          const { name, id } = request.toolCall;
          const business = plan && !isControl(name);
          const error = business && (!plan.ready || plan.done) ? plan.context(stalled) : toolErrors.get(id);
          if (business && error && plan.ready && !plan.done) plan.observe(id, true);
          if (error) return new ToolMessage({ tool_call_id: request.toolCall.id,
            name: request.toolCall.name, status: 'error', content: JSON.stringify({ error }) });
          const before = business && progress();
          let result;
          try {
            result = await handler(request);
          } catch (error) {
            signal.throwIfAborted();
            const parsing = ToolInvocationError.isInstance(error) ? error.toolError : error;
            if (!(parsing instanceof ToolInputParsingException)) throw error;
            if (business) plan.observe(id, true);
            // Return schema details without echoing the entire patch or framework stack.
            return new ToolMessage({ tool_call_id: request.toolCall.id, name: request.toolCall.name, status: 'error',
              content: JSON.stringify({ error: `${request.toolCall.name} 参数不符合工具 schema，本次未执行。请按字段说明修正后重试。\n${parsing.message.slice(0, 1800)}` }) });
          }
          if (business) {
            let value;
            try { value = JSON.parse(result.content); } catch { /* Plain text is a successful result. */ }
            const failed = result.status === 'error' || value?.error || value?.ok === false ||
              ['failed','invalid','error','unverified','unavailable','invalid_query','exhausted'].includes(value?.status) ||
              ((name === 'run_code' || name === 'run_command') && Boolean(value?.exitCode)) || value?.files?.some?.(file => file?.error) ||
              value?.results?.some?.(child => ['failed','partial'].includes(child?.status));
            plan.observe(id, failed);
            if (!failed && value?.status !== 'unchanged' && (progress() !== before || name === 'ask_user')) hybridProgress++;
          }
          const images = ['test_preview', 'capture_preview', 'run_playwright', 'run_command'].includes(request.toolCall.name) ? takeToolImages(result) : [];
          if (images.length) toolImages.set(result.tool_call_id ?? request.toolCall.id, images);
          return result;
      }));
      toolQueue = pending.catch(() => {});
      return pending;
    },
    afterModel: {
      canJumpTo: ['model'],
      async hook(state) {
        const message = state.messages.at(-1);
        if (message.tool_calls?.length) return;
        if (plan && !plan.done) {
          if (budget.remaining < 128) throw new ModelOutputLimitError();
          if (finishOnly) throw new PublicError(422, '计划尚未完成。');
          return { messages: [new HumanMessage(plan.context(stalled))], jumpTo: 'model' };
        }
        try {
          result = await finalize(message.text, finishReason);
        } catch (error) {
          const next = correction?.(error);
          if (!next || corrected.has(next.kind) || budget.remaining < 128 || (next.kind === 'browser' && finishOnly)) throw error;
          if (plan?.done && (next.allowTools || next.kind === 'browser')) plan.reopen();
          corrected.add(next.kind);
          forceFinish = !next.allowTools && next.kind !== 'browser';
          return { messages: [new HumanMessage(next.message)], jumpTo: 'model' };
        }
      }
    }
  });
  const tools = definitions.map(({ function: definition }) => new DynamicStructuredTool({
    name: definition.name, description: definition.description, schema: definition.parameters,
    func: handlers.get(definition.name), verboseParsingErrors: true
  }));
  const systemPrompt = messages[0].content + (askUser ? '\n' + askUserInstructions : '');
  const agent = createAgent({ model, tools, systemPrompt, middleware: [middleware], version: 'v1' });
  try {
    await agent.invoke({ messages: messages.slice(1).map(({ role, content }) =>
      role === 'assistant' ? new AIMessage(content) : new HumanMessage(content)) }, {
      signal, recursionLimit: (maxToolTurns + 5) * 4
    });
  } catch (error) {
    if (!(error instanceof ModelOutputLimitError)) throw error;
    const verified = (!plan || plan.done) && recoverVerifiedDraft?.();
    if (verified) return verified;
    throw error;
  } finally {
    await toolQueue;
  }
  signal.throwIfAborted();
  if (!result) throw new PublicError(422, '模型在结束读文件和测试后仍未提交有效修改，请重试。');
  return result;
}
