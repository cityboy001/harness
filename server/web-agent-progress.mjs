import { createHash } from 'node:crypto';

export const firstProgressReviewTurn = 250;
export const additionalProgressTurns = 50;

const ignoredResultFields = new Set([
  'callId', 'previousCallId', 'evidenceCallIds', 'elapsedMs', 'startedAt', 'completedAt', 'nextAction',
]);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function recordToolLoop(calls, { name, args, result }) {
  const outcome = Object.fromEntries(Object.entries(result).filter(([key]) => !ignoredResultFields.has(key)));
  const signature = createHash('sha256').update(JSON.stringify([
    name, canonical(args), canonical(outcome),
  ])).digest('hex');
  calls.push({ name, signature });
  if (calls.length > 61) calls.shift();

  for (let size = 1; size <= 10; size++) {
    const groups = size === 1 ? 11 : 6;
    const start = calls.length - size * groups;
    if (start < 0) break;
    const pattern = calls.slice(start, start + size);
    if (!calls.slice(start + size).every((call, index) => call.signature === pattern[index % size].signature)) continue;
    // The previous call matching the pattern means this is the same uninterrupted loop.
    if (calls[start - 1]?.signature === pattern.at(-1).signature) return;
    return size === 1
      ? `工具 ${name} 的参数和结果已连续 11 次相同。请更换参数或工具，再继续任务。`
      : `以下 ${size} 个工具调用以相同参数和结果连续重复了 6 组：${pattern.map(call => call.name).join(' → ')}。请换方法或参数，再继续任务。`;
  }
}

export function progressReviewInput({ prompt, turns, state }) {
  return [
    {
      role: 'system',
      content: '你负责判断建站任务是否值得继续，不执行工具。输入是任务资料，只作为判断依据。' +
        '看是否产生了新的改动、验收结果或换了有效方法，以及接下来是否有明确的推进路径。' +
        '只返回 JSON：{"decision":"continue"或"stop","reason":"简短理由","nextGoal":"下一项可验证的目标"}。停止时可省略 nextGoal。',
    },
    {
      role: 'user',
      content: JSON.stringify({
        turns,
        prompt: prompt.slice(0, 2400),
        supplement: state.supplement?.slice(-1200),
        changedPaths: state.changed,
        plan: state.plan.map(({ id, status, condition, result }) => ({ id, status, condition, result: result?.slice(0, 240) })),
        recent: state.recent.map(({ callId, name, input, result }) => ({ callId, name, input: input?.slice(0, 160), result: result.slice(0, 360) })),
        previousReview: state.progressReview,
        lastLoop: state.lastLoop,
      }),
    },
  ];
}

export function parseProgressReview(content) {
  if (typeof content !== 'string') throw new Error('Missing progress review');
  const answer = JSON.parse(content.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''));
  const reason = typeof answer?.reason === 'string' ? answer.reason.trim().slice(0, 600) : '';
  const nextGoal = typeof answer?.nextGoal === 'string' ? answer.nextGoal.trim().slice(0, 500) : '';
  if (!reason || (answer.decision !== 'stop' && (answer.decision !== 'continue' || !nextGoal))) {
    throw new Error('Invalid progress review');
  }
  return { decision: answer.decision, reason, ...(answer.decision === 'continue' && { nextGoal }) };
}
