import { randomUUID } from 'node:crypto';
import { PublicError } from './models.mjs';

const waitMs = 10 * 60 * 1000;

export function createAgentQuestionSession({ messageId, pending, signal, notify, onWaiting }) {
  let queue = Promise.resolve();

  function waitForAnswer(question, toolSignal = signal) {
    toolSignal.throwIfAborted();
    const view = { ...question, id: randomUUID() };
    return new Promise((resolve, reject) => {
      function finish() {
        clearTimeout(timer);
        toolSignal.removeEventListener('abort', abort);
        pending.delete(messageId);
        onWaiting?.(false);
        notify();
      }
      const abort = () => { finish(); reject(toolSignal.reason); };
      const timer = setTimeout(() => {
        finish();
        resolve({ status: 'expired' });
      }, waitMs);
      timer.unref();
      toolSignal.addEventListener('abort', abort, { once: true });
      pending.set(messageId, {
        view,
        answer(payload) {
          const answer = validateAnswer(view, payload);
          finish();
          resolve(answer);
        }
      });
      onWaiting?.(true);
      notify();
    });
  }

  return (question, toolSignal) => {
    const result = queue.then(() => waitForAnswer(question, toolSignal));
    queue = result.catch(() => {});
    return result;
  };
}

function validateAnswer(question, payload) {
  const selected = payload?.selected;
  const other = typeof payload?.other === 'string' ? payload.other.trim() : '';
  if (!Array.isArray(selected) || selected.length > question.options.length
      || new Set(selected).size !== selected.length
      || selected.some(id => !question.options.some(option => option.id === id))
      || (payload?.other !== undefined && typeof payload.other !== 'string')
      || (other && (!question.allowOther || other.length > 2000))) {
    throw new PublicError(400, '答案无效，请重新选择或填写。');
  }
  const count = selected.length + Number(Boolean(other));
  if (!count || (question.mode === 'single' && count !== 1)) {
    throw new PublicError(400, question.mode === 'single' ? '请选择一项或填写其他答案。' : '请选择至少一项或填写其他答案。');
  }
  return { status: 'answered', selected: question.options.filter(option => selected.includes(option.id)).map(option => option.id),
    ...(other ? { other } : {}) };
}

export const askUserDefinition = {
  type: 'function', function: {
    name: 'ask_user',
    description: '在继续任务前向用户提出一个需要实际选择的问题，并等待其答案。仅在用户偏好或缺失的信息会影响结果时调用。多个选项可设为多选。',
    parameters: { type: 'object', additionalProperties: false, required: ['question', 'options'], properties: {
      question: { type: 'string', description: '需要用户回答的问题（最多 400 字）。' },
      mode: { type: 'string', enum: ['single', 'multiple'], description: 'single 单选（默认），multiple 多选。' },
      allow_other: { type: 'boolean', description: '是否允许填写其他答案，默认允许。' },
      options: { type: 'array', minItems: 2, maxItems: 8, items: {
        type: 'object', additionalProperties: false, required: ['label'], properties: {
          label: { type: 'string', description: '简短的选项名称。' },
          description: { type: 'string', description: '可选的补充说明。' }
        }
      } }
    } }
  }
};

export const askUserInstructions = '需要用户选择方向或补充关键偏好时，可用 ask_user 并等待用户的真实答案，再继续完成任务。';

export function makeAskUserHandler(askUser, signal) {
  return async (args) => {
    const question = typeof args?.question === 'string' ? args.question.trim() : '';
    const mode = args?.mode ?? 'single';
    const options = Array.isArray(args?.options) ? args.options.map((option, index) => ({
      id: String(index + 1),
      label: typeof option?.label === 'string' ? option.label.trim() : '',
      ...(typeof option?.description === 'string' && option.description.trim() ? { description: option.description.trim() } : {})
    })) : [];
    if (!question || question.length > 400 || !['single', 'multiple'].includes(mode) || options.length < 2 || options.length > 8
        || options.some(option => !option.label || option.label.length > 80 || (option.description?.length ?? 0) > 200)
        || new Set(options.map(option => option.label)).size !== options.length) {
      return JSON.stringify({ error: '请提供清楚的问题和 2–8 个不同的简短选项。' });
    }
    const answer = await askUser({ kind: 'choice', question, mode, options, allowOther: args?.allow_other !== false }, signal);
    if (answer.status !== 'answered') return JSON.stringify({ ...answer, error: answer.error ?? '用户未在等待时间内回答。' });
    return JSON.stringify({ status: 'answered', selected: options.filter(option => answer.selected.includes(option.id)).map(option => option.label),
      ...(answer.other ? { other: answer.other } : {}) });
  };
}
