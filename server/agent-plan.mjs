import { ModelOutputLimitError } from './models.mjs';

const text = { type: 'string', minLength: 1, maxLength: 120 };
const tool = (name, description, properties, required) => ({ type: 'function', function: {
  name, description, parameters: { type: 'object', properties, required, additionalProperties: false }
} });
export const planTools = [
  tool('update_plan', '首次提交 2～5 个有可验证结果的步骤。重规划只提交未完成部分，附 reason 和 evidence（范围误判需引用业务调用 ID）。', {
    steps: { type: 'array', minItems: 1, maxItems: 5, items: { anyOf: [text,
      { type: 'object', properties: { step: text }, required: ['step'], additionalProperties: false }] } },
    reason: { enum: ['tool_failure', 'scope_mismatch', 'stalled'], type: 'string' }, evidence: text
  }, ['steps']),
  tool('complete_plan_step', '完成当前步骤。给出具体结果，依赖工具时传入本步骤成功的业务调用 ID。', {
    stepIndex: { type: 'integer', minimum: 1 }, evidence: { type: 'string', minLength: 1, maxLength: 400 },
    callIds: { type: 'array', items: { type: 'string' } }
  }, ['stepIndex', 'evidence'])
];

export async function chooseMode({ completion, signal, budget, prompt, context, definitions, activity }) {
  signal.throwIfAborted();
  if (budget.remaining < 128) throw new ModelOutputLimitError();
  const limit = Math.min(512, budget.remaining);
  let response;
  try {
    response = await completion([{ role: 'system', content: '判断本轮执行模式。用户要求分批完成或预计需要多个执行步骤选 hybrid，简单回答、单一操作或不确定选 direct。只输出 JSON {"mode":"direct 或 hybrid","reason":"简短理由"}。' },
      { role: 'user', content: JSON.stringify({ request: prompt, context, tools: definitions.map(t => t.function.name) }) }],
      limit, { thinking: false, signal, stream: false });
  } catch (error) {
    if (!(error instanceof ModelOutputLimitError)) throw error;
    budget.remaining -= Math.min(limit, error.completionTokens ?? limit);
    signal.throwIfAborted();
    activity?.('Direct', '判断输出超限', { mode: 'direct', steps: [], completed: 0 });
    return false;
  }
  signal.throwIfAborted();
  const message = response?.message ?? response;
  const raw = typeof message === 'string' ? message : message?.content;
  budget.remaining -= response?.usage?.completion_tokens ?? Math.min(limit, Math.ceil(Buffer.byteLength(JSON.stringify(message ?? '')) / 3));
  let choice;
  try { choice = JSON.parse(raw); } catch { /* Invalid choices use Direct. */ }
  const valid = !message?.tool_calls?.length && ['direct','hybrid'].includes(choice?.mode) && typeof choice.reason === 'string' && choice.reason.trim();
  const hybrid = Boolean(valid && choice.mode === 'hybrid');
  activity?.(hybrid ? 'Hybrid' : 'Direct', valid ? choice.reason.slice(0, 200) : '未取得有效分流判断', { mode: hybrid ? 'hybrid' : 'direct', steps: [], completed: 0 });
  return hybrid;
}

export function createPlan(activity, saved, onCheckpoint) {
  let steps = saved?.steps ?? [], index = saved?.index ?? 0, updates = saved?.updates ?? 0;
  let failure = saved?.failure ?? false, attempted = saved?.attempted ?? false;
  const completed = [...(saved?.completed ?? [])];
  const checkpoint = () => onCheckpoint?.({ steps: [...steps], index, updates, attempted, failure, completed: [...completed] });
  checkpoint();
  const display = () => ({ mode: 'hybrid', steps: [...steps], completed: index });
  if (saved) activity?.('恢复计划', undefined, display());
  const successes = new Set();
  function resetEvidence() { successes.clear(); attempted = false; failure = false; }
  return {
    get ready() { return updates > 0; },
    get done() { return updates > 0 && index === steps.length; },
    get canRevise() { return updates < 3 && index < steps.length; },
    context(stalled) {
      if (!updates) return 'Hybrid：先用 update_plan 写出覆盖全部需求的 2～5 个可验证步骤。大型任务按可独立完成的功能或交付物分组，每组列明完成条件。';
      if (this.done) return '计划已完成，请按业务协议交付。';
      return '当前步骤 ' + (index + 1) + '/' + steps.length + '：' + steps[index] +
        '。依此执行并用 complete_plan_step 提交证据。剩余改计划次数 ' + (3 - updates) +
        '。触发原因：' + (failure ? '工具失败' : stalled >= 2 ? '连续无进展' : '无') + '。';
    },
    reopen() { index--; completed.pop(); resetEvidence(); failure = true; checkpoint(); activity?.('重新验收', undefined, display()); },
    observe(id, failed) {
      const changed = !attempted || (failed && !failure);
      attempted = true;
      if (failed) failure = true;
      else successes.add(id);
      if (changed) checkpoint();
    },
    update({ steps: input, reason, evidence }, stalled) {
      const suffix = input?.map(s => (typeof s === 'string' ? s : s.step).trim());
      const next = [...steps.slice(0, index), ...(suffix ?? [])];
      if (!suffix?.length || suffix.some(s => !s) || next.length < 2 || next.length > 5) return { error: '完整计划须有 2～5 个非空步骤。' };
      if (JSON.stringify(next) === JSON.stringify(steps)) return { status: 'unchanged' };
      if (updates && (!this.canRevise || !evidence?.trim() || !(reason === 'tool_failure' && failure ||
        reason === 'stalled' && stalled >= 2 || reason === 'scope_mismatch' && [...successes].some(id => evidence.split(/\s+/).includes(id))))) return { error: '没有可用的重规划依据或额度。' };
      steps = next; updates++;
      resetEvidence(); checkpoint();
      activity?.(updates === 1 ? '计划' : '调整计划', [reason, evidence, steps.join(' → ')].filter(Boolean).join(' · '), display());
      return { status: 'ok', current: index + 1 };
    },
    complete({ stepIndex, evidence, callIds = [] }) {
      if (!this.ready || this.done || stepIndex !== index + 1 || !evidence.trim() ||
          attempted && !callIds.length || callIds.some(id => !successes.has(id))) return { error: '请提交当前步骤的实际结果及有效的成功调用 ID。' };
      const finished = steps[index];
      completed.push(evidence.trim());
      index++; resetEvidence(); checkpoint();
      activity?.('步骤完成', finished + ' · ' + evidence, display());
      return { status: 'ok', next: this.done ? null : index + 1,
        ...(this.done ? {} : { nextStep: steps[index], instruction: '继续执行下一步。' }) };
    }
  };
}
